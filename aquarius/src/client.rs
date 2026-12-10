use crate::connection::Connection;
use crate::error::AquariusErr;
use crate::event::AquariusEvent;
use crate::messages::Bib;
use crate::messages::EventHeatChanged;
use crate::messages::Heat;
use crate::messages::RequestListOpenHeats;
use crate::messages::RequestSetTime;
use crate::messages::RequestStartList;
use crate::messages::ResponseListOpenHeats;
use crate::messages::ResponseStartList;
use crate::utils;
use ::db::timekeeper::Timestamp;
use ::std::io;
use ::std::io::Result as IoResult;
use ::std::net::{Shutdown, SocketAddr, TcpStream, ToSocketAddrs};
use ::std::sync::Arc;
use ::std::sync::Mutex;
use ::std::sync::atomic::AtomicBool;
use ::std::sync::atomic::Ordering::Relaxed;
use ::std::sync::mpsc::Sender;
use ::std::thread::{self, JoinHandle};
use ::std::time::{Duration, Instant};
use ::tracing::{debug, error, info, trace, warn};

// Bound command responses without treating a quiet push connection as disconnected.
const COMMAND_IO_TIMEOUT: Duration = Duration::from_secs(5);

/// A client to connect to the Aquarius application. It manages the connection, handles events, and provides methods to interact with the application.
/// This client provides methods to read open heats and send time stamps to the Aquarius application.
/// It also handles reconnection logic and ensures that commands are sent and received reliably.
/// It abstracts the low-level connection details and provides a high-level API for interacting with the Aquarius application.
pub struct AquariusClient {
    /// The connection to the Aquarius application.
    connection: Arc<Mutex<Option<Connection>>>,

    /// Independent handles for interrupting both sockets, even during a locked command read.
    sockets: Arc<Mutex<Option<[TcpStream; 2]>>>,

    /// Owns the connection/event worker so shutdown can join it.
    watchdog: Mutex<Option<JoinHandle<()>>>,

    /// A flag to indicate if the Aquarius client should shut down.
    shutdown: Arc<AtomicBool>,
}

impl AquariusClient {
    /// Creates a new `AquariusClient` and connects asynchronously, retrying DNS and TCP failures.
    /// # Arguments
    /// * `host` - The host to connect to.
    /// * `port` - The port to connect to.
    /// * `timeout` - The timeout in milliseconds to connect to Aquarius.
    /// * `sender` - The sender to send events to the application.
    /// # Returns
    /// A client to communicate with Aquarius application.
    /// # Errors
    /// If the reconnect watchdog thread could not be started.
    pub fn new(host: &str, port: u16, timeout: u16, sender: Sender<AquariusEvent>) -> Result<Self, AquariusErr> {
        let client = AquariusClient {
            connection: Arc::new(Mutex::new(None)),
            sockets: Arc::new(Mutex::new(None)),
            watchdog: Mutex::new(None),
            shutdown: Arc::new(AtomicBool::new(false)),
        };
        let watchdog = client.start_watch_dog(host.to_owned(), port, timeout, sender)?;
        *client.watchdog.lock().unwrap() = Some(watchdog);
        Ok(client)
    }

    /// Reads the open heats from Aquarius.
    /// # Returns
    /// A vector of open heats or an error if the heats could not be read. The heats contain the boats that are in the heats.
    /// # Errors
    /// If the open heats could not be read from Aquarius.
    pub fn read_open_heats(&self) -> Result<Vec<Heat>, AquariusErr> {
        self.with_connection(|connection| {
            connection.write(&RequestListOpenHeats::default().to_string())?;
            let response = connection.receive_all()?;
            let mut heats = response.parse::<ResponseListOpenHeats>()?;
            for heat in heats.heats.iter_mut() {
                AquariusClient::read_start_list(connection, heat)?;
            }
            Ok(heats.heats)
        })
    }

    /// Sends a time stamp to Aquarius.
    /// # Arguments
    /// * `timestamp` - The time stamp to send to Aquarius.
    /// * `bib` - The bib number of the boat to send the time stamp to.
    pub fn send_time(&self, timestamp: &Timestamp, bib: Option<Bib>) -> Result<(), AquariusErr> {
        self.with_connection(|connection| {
            let request = RequestSetTime {
                time: timestamp.time.into(),
                split: timestamp.split().clone(),
                heat_nr: timestamp.heat_nr().unwrap_or_default(),
                bib,
            };
            connection.write(&request.to_string())?;
            Ok(())
        })
    }

    /// Starts the worker that connects to Aquarius and receives its events.
    /// # Arguments
    /// * `host` - The host of the Aquarius server.
    /// * `port` - The port of the Aquarius server.
    /// * `timeout` - The timeout for connecting to Aquarius.
    /// * `sender` - The channel sender to send Aquarius events to.
    /// # Returns
    /// A handle to the connection/event worker.
    fn start_watch_dog(
        &self,
        host: String,
        port: u16,
        timeout: u16,
        sender: Sender<AquariusEvent>,
    ) -> IoResult<JoinHandle<()>> {
        let connection_mutex = self.connection.clone();
        let shutdown_sockets = self.sockets.clone();
        let shutdown = self.shutdown.clone();

        thread::Builder::new().spawn(move || {
            // The interval to retry connecting to Aquarius in case of a failure
            let repeat_interval = Duration::from_millis(timeout as u64);

            // Loop until the client is shut down
            while !shutdown.load(Relaxed) {
                let start = Instant::now();
                // Resolve again on retries and try all addresses, not just a stale or unreachable first result.
                match (host.as_str(), port)
                    .to_socket_addrs()
                    .and_then(|addresses| connect_pair(addresses, timeout))
                {
                    Ok((event_connection, command_connection, sockets)) => {
                        {
                            let mut handles = shutdown_sockets.lock().unwrap();
                            // Shutdown may have been requested while DNS/TCP setup was in progress.
                            if shutdown.load(Relaxed) {
                                break;
                            }
                            *handles = Some(sockets);
                        }
                        *connection_mutex.lock().unwrap() = Some(command_connection);
                        send_connection_status(&sender, true);
                        let result = receive_events(&shutdown, event_connection, &connection_mutex, &sender);
                        close_sockets(&shutdown_sockets);
                        drop(connection_mutex.lock().unwrap().take());
                        send_connection_status(&sender, false);
                        info!("Disconnected from Aquarius");
                        match result {
                            // A dropped consumer cannot receive events from another connection either.
                            Err(AquariusErr::SendError(_)) => break,
                            Err(err) if !shutdown.load(Relaxed) => warn!(%err, "Aquarius event reader stopped"),
                            _ => {}
                        }
                    }
                    Err(err) => trace!(%err, "Error connecting to Aquarius:"),
                }

                let elapsed = start.elapsed();
                if elapsed < repeat_interval {
                    thread::park_timeout(repeat_interval - elapsed);
                }
            } // end while
            debug!("Stopped watch dog thread.");
        })
    }

    /// Interrupts both sockets and waits for the connection/event worker to stop.
    pub fn shutdown(&self) {
        self.shutdown.store(true, Relaxed);
        close_sockets(&self.sockets);
        let watchdog = self.watchdog.lock().unwrap().take();
        if let Some(watchdog) = watchdog {
            watchdog.thread().unpark();
            let _ = watchdog.join();
        }
    }

    fn read_start_list(comm: &mut Connection, heat: &mut Heat) -> Result<(), AquariusErr> {
        comm.write(&RequestStartList::new(heat.id).to_string())?;
        let response = comm.receive_all()?;
        let start_list = response.parse::<ResponseStartList>()?;
        heat.boats = Some(start_list.boats);
        Ok(())
    }

    /// Helper method to execute a function with the connection to Aquarius. If the connection is not available, an error is returned.
    fn with_connection<F, T>(&self, func: F) -> Result<T, AquariusErr>
    where
        F: Fn(&mut Connection) -> Result<T, AquariusErr>,
    {
        match self.connection.lock() {
            Ok(mut guard) => match guard.as_mut() {
                Some(connection) => func(connection),
                None => Err(AquariusErr::NotConnectedError()),
            },
            Err(_) => Err(AquariusErr::MutexPoisonError()),
        }
    }
}

fn close_sockets(sockets: &Mutex<Option<[TcpStream; 2]>>) {
    let sockets = sockets.lock().unwrap().take();
    if let Some(sockets) = sockets {
        for socket in sockets {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
}

fn connect_pair(
    addresses: impl IntoIterator<Item = SocketAddr>,
    timeout: u16,
) -> IoResult<(Connection, Connection, [TcpStream; 2])> {
    let mut last_error = io::Error::new(io::ErrorKind::AddrNotAvailable, "Aquarius host has no socket addresses");
    for address in addresses {
        let result = connect(&address, timeout, None).and_then(|event_connection| {
            connect(&address, timeout, Some(COMMAND_IO_TIMEOUT)).and_then(|command_connection| {
                let sockets = [
                    event_connection.shutdown_handle()?,
                    command_connection.shutdown_handle()?,
                ];
                Ok((event_connection, command_connection, sockets))
            })
        });
        match result {
            Ok(connections) => return Ok(connections),
            Err(err) => {
                trace!(%address, %err, "Failed to connect to Aquarius address");
                last_error = err;
            }
        }
    }
    Err(last_error)
}

/// Connects to the specified Aquarius address with a given timeout and optional I/O timeout.
/// Returns a `Connection` if successful, or an `IoResult` error if the connection fails.   
///
/// # Arguments
/// * `addr` - The socket address of the Aquarius server to connect to.
/// * `timeout` - The connection timeout in milliseconds.
/// * `io_timeout` - Optional I/O timeout for read and write operations.
///
/// # Returns
/// * `Ok(Connection)` - If the connection is successfully established.
/// * `Err(IoResult)` - If the connection fails.
fn connect(addr: &SocketAddr, timeout: u16, io_timeout: Option<Duration>) -> IoResult<Connection> {
    trace!(%addr, timeout, "Connecting to:");
    let stream = TcpStream::connect_timeout(addr, Duration::from_millis(timeout as u64))?;
    stream.set_nodelay(true)?;
    stream.set_read_timeout(io_timeout)?;
    stream.set_write_timeout(io_timeout)?;
    trace!(%addr, "Connected to:");
    Connection::new(stream)
}

fn send_connection_status(sender: &Sender<AquariusEvent>, status: bool) {
    // Send a message to the application that the client is connected
    if let Err(err) = sender.send(AquariusEvent::Client(status)) {
        error!(%err, "Error sending message to application:");
    }
}

fn receive_events(
    shutdown: &AtomicBool,
    mut connection: Connection,
    commands: &Mutex<Option<Connection>>,
    sender: &Sender<AquariusEvent>,
) -> Result<(), AquariusErr> {
    debug!("Receiving Aquarius events");
    while !shutdown.load(Relaxed) {
        let received = connection.receive_line()?;
        if received.starts_with("!OPEN") {
            match received.parse::<EventHeatChanged>() {
                Ok(mut event) => {
                    if event.opened {
                        // Keep the push socket event-only and serialize queries with callers' commands.
                        let mut command = commands.lock().map_err(|_| AquariusErr::MutexPoisonError())?;
                        let command = command.as_mut().ok_or(AquariusErr::NotConnectedError())?;
                        AquariusClient::read_start_list(command, &mut event.heat)?;
                    }
                    sender.send(AquariusEvent::HeatListChanged(event))?;
                }
                Err(err) => warn!(%err),
            }
        } else {
            debug!(line = utils::print_whitespaces(&received), "Ignoring:");
        }
    }
    Ok(())
}

impl Drop for AquariusClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests;

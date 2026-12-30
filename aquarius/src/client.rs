use crate::connection::Connection;
use crate::error::AquariusErr;
use crate::error::HeatSendError;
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
use ::db::timekeeper::Split;
use ::db::timekeeper::Timestamp;
use ::std::io::Error as IoError;
use ::std::io::ErrorKind as IoErrorKind;
use ::std::io::Result as IoResult;
use ::std::net::Shutdown;
use ::std::net::SocketAddr;
use ::std::net::TcpStream;
use ::std::net::ToSocketAddrs;
use ::std::sync::Arc;
use ::std::sync::Mutex;
use ::std::sync::atomic::AtomicBool;
use ::std::sync::atomic::Ordering::Relaxed;
use ::std::sync::mpsc::Sender;
use ::std::thread;
use ::std::thread::JoinHandle;
use ::std::time::Duration;
use ::std::time::Instant;
use ::tracing::debug;
use ::tracing::error;
use ::tracing::info;
use ::tracing::trace;
use ::tracing::warn;

// Bound command responses without treating a quiet push connection as disconnected.
const COMMAND_IO_TIMEOUT: Duration = Duration::from_secs(5);

/// Shared command and cancellation state. Separate locks allow shutdown to interrupt command I/O.
#[derive(Default)]
struct ConnectionState {
    /// The command connection used to send requests to Aquarius.
    command: Mutex<Option<Connection>>,
    /// The socket pair used for communication with Aquarius.
    sockets: Mutex<Option<[TcpStream; 2]>>,
    /// The flag indicating whether the client is shutting down.
    shutdown: AtomicBool,
}

/// A client to connect to the Aquarius application. It manages the connection, handles events, and provides methods to interact with the application.
/// This client provides methods to read open heats and send time stamps to the Aquarius application.
/// It also handles reconnection logic and ensures that commands are sent and received reliably.
/// It abstracts the low-level connection details and provides a high-level API for interacting with the Aquarius application.
pub struct AquariusClient {
    /// Shared command connection, socket shutdown handles, and stop flag.
    state: Arc<ConnectionState>,

    /// Owns the connection/event worker so shutdown can join it.
    watchdog: Mutex<Option<JoinHandle<()>>>,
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
            state: Arc::new(ConnectionState::default()),
            watchdog: Mutex::new(None),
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
                read_start_list(connection, heat)?;
            }
            Ok(heats.heats)
        })
    }

    /// Sends a time stamp to Aquarius.
    /// # Arguments
    /// * `timestamp` - The time stamp to send to Aquarius.
    /// * `bib` - The bib number of the boat (0–32767), or `None` to omit it.
    /// # Errors
    /// Negative bibs are rejected before any command is sent.
    pub fn send_time(&self, timestamp: &Timestamp, bib: Option<Bib>) -> Result<(), AquariusErr> {
        if bib.is_some_and(|bib| bib < 0) {
            return Err(AquariusErr::InvalidMessage("Bib must be non-negative".to_owned()));
        }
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

    /// Send a heat's timestamps oldest first, omitting start bibs and using each finish's saved bib.
    /// # Arguments
    /// * `timestamps` - Heat-assigned timestamps; the caller validates saved-data completeness and consistency.
    /// # Returns
    /// The number of completed writes, not an Aquarius receipt acknowledgement.
    /// # Errors
    /// Stops on the first send failure, returning its source and partial write count; never retries.
    pub fn send_heat(&self, timestamps: &[Timestamp]) -> Result<usize, HeatSendError> {
        send_heat_timestamps(timestamps, |timestamp, bib| self.send_time(timestamp, bib))
    }

    /// Starts the worker that connects to Aquarius and receives its events.
    /// # Arguments
    /// * `host` - The host of the Aquarius server.
    /// * `port` - The port of the Aquarius server.
    /// * `connection_timeout` - The timeout for connecting to Aquarius.
    /// * `sender` - The channel sender to send Aquarius events to.
    /// # Returns
    /// A handle to the connection/event worker.
    fn start_watch_dog(
        &self,
        host: String,
        port: u16,
        connection_timeout: u16,
        sender: Sender<AquariusEvent>,
    ) -> IoResult<JoinHandle<()>> {
        let state = self.state.clone();

        thread::Builder::new().spawn(move || {
            // The interval to retry connecting to Aquarius in case of a failure
            let repeat_interval = Duration::from_millis(connection_timeout as u64);

            // Loop until the client is shut down
            while !state.shutdown.load(Relaxed) {
                let start = Instant::now();
                // Resolve again on retries and try all addresses, not just a stale or unreachable first result.
                match (host.as_str(), port)
                    .to_socket_addrs()
                    .and_then(|addresses| connect_pair(addresses, connection_timeout))
                {
                    Ok((event_connection, command_connection, sockets)) => {
                        {
                            let mut handles = state.sockets.lock().unwrap();
                            // Shutdown may have been requested while DNS/TCP setup was in progress.
                            if state.shutdown.load(Relaxed) {
                                break;
                            }
                            *handles = Some(sockets);
                        }
                        *state.command.lock().unwrap() = Some(command_connection);
                        send_connection_status(&sender, true);
                        let result = receive_events(event_connection, &state, &sender);
                        state.close_sockets();
                        drop(state.command.lock().unwrap().take());
                        send_connection_status(&sender, false);
                        info!("Disconnected from Aquarius");
                        match result {
                            // A dropped consumer cannot receive events from another connection either.
                            Err(AquariusErr::SendError(_)) => break,
                            Err(err) if !state.shutdown.load(Relaxed) => warn!(%err, "Aquarius event reader stopped"),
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
        self.state.shutdown.store(true, Relaxed);
        self.state.close_sockets();
        let watchdog = self.watchdog.lock().unwrap().take();
        if let Some(watchdog) = watchdog {
            watchdog.thread().unpark();
            let _ = watchdog.join();
        }
    }

    /// Runs one command using this client's connection and socket handles.
    fn with_connection<F, T>(&self, func: F) -> Result<T, AquariusErr>
    where
        F: FnOnce(&mut Connection) -> Result<T, AquariusErr>,
    {
        self.state.execute_command(func)
    }
}

/// Order and send a validated batch while retaining its completed write count on failure.
/// # Arguments
/// * `timestamps` - The batch to send without changing the original timestamp values.
/// * `send` - Writes one timestamp command with its split-specific bib.
/// # Returns
/// Completed writes, or the first error and its partial count; no commands are replayed.
fn send_heat_timestamps(
    timestamps: &[Timestamp],
    mut send: impl FnMut(&Timestamp, Option<Bib>) -> Result<(), AquariusErr>,
) -> Result<usize, HeatSendError> {
    let mut ordered: Vec<_> = timestamps.iter().collect();
    ordered.sort_by_key(|timestamp| timestamp.time);
    for (timestamps_sent, timestamp) in ordered.iter().enumerate() {
        let bib = match timestamp.split() {
            Split::Start => None,
            Split::Finish => timestamp.bib(),
        };
        if let Err(source) = send(timestamp, bib) {
            warn!(?source, heat_nr = ?timestamp.heat_nr(), timestamps_sent, "Heat submission to Aquarius failed");
            return Err(HeatSendError {
                timestamps_sent,
                source,
            });
        }
    }
    Ok(ordered.len())
}

impl ConnectionState {
    /// Runs one serialized command, retiring the socket pair on a transport failure.
    fn execute_command<F, T>(&self, func: F) -> Result<T, AquariusErr>
    where
        F: FnOnce(&mut Connection) -> Result<T, AquariusErr>,
    {
        let mut guard = self.command.lock().map_err(|_| AquariusErr::MutexPoisonError())?;
        let result = match guard.as_mut() {
            Some(connection) => func(connection),
            None => Err(AquariusErr::NotConnectedError()),
        };
        if matches!(&result, Err(AquariusErr::IoError(_))) {
            // Retire while holding the command mutex so queued callers cannot use the old stream.
            self.close_sockets();
            drop(guard.take());
        }
        result
    }

    fn close_sockets(&self) {
        let sockets = self.sockets.lock().unwrap().take();
        if let Some(sockets) = sockets {
            for socket in sockets {
                let _ = socket.shutdown(Shutdown::Both);
            }
        }
    }
}

/// Connects to a pair of sockets for event and command communication with Aquarius.
/// # Arguments
/// * `addresses` - An iterator over socket addresses to try connecting to.
/// * `timeout` - The connection timeout in milliseconds.
/// # Returns
/// * `Ok((Connection, Connection, [TcpStream; 2]))` - If the connections are successfully established.
/// * `Err(IoResult)` - If all connection attempts fail.
fn connect_pair(
    addresses: impl IntoIterator<Item = SocketAddr>,
    timeout: u16,
) -> IoResult<(Connection, Connection, [TcpStream; 2])> {
    let mut last_error = IoError::new(IoErrorKind::AddrNotAvailable, "Aquarius host has no socket addresses");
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
/// # Arguments
/// * `addr` - The socket address of the Aquarius server to connect to.
/// * `timeout` - The connection timeout in milliseconds.
/// * `io_timeout` - Optional I/O timeout for read and write operations.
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

/// Sends the connection status to the application via the provided sender.
///
/// # Arguments
/// * `sender` - The channel sender to communicate with the application.
/// * `status` - The connection status to send. `true` indicates connected, `false` indicates disconnected.
fn send_connection_status(sender: &Sender<AquariusEvent>, status: bool) {
    // Send a message to the application that the client is connected
    if let Err(err) = sender.send(AquariusEvent::Client(status)) {
        error!(%err, "Error sending message to application:");
    }
}

/// Receives events from the Aquarius server and processes them.
/// This function runs in a loop until the shutdown flag is set in the connection state.
/// # Arguments
/// * `event_connection` - The connection to receive events from.
/// * `state` - The connection state containing the shutdown flag and command executor.
/// * `sender` - The channel sender to communicate events to the application.
/// # Returns
/// * `Ok(())` - If the event loop exits without errors.
/// * `Err(AquariusErr)` - If an error occurs while receiving or processing events.
fn receive_events(
    mut event_connection: Connection,
    state: &ConnectionState,
    sender: &Sender<AquariusEvent>,
) -> Result<(), AquariusErr> {
    debug!("Receiving Aquarius events");
    while !state.shutdown.load(Relaxed) {
        let received = event_connection.receive_line()?;
        if received.starts_with("!OPEN") {
            match received.parse::<EventHeatChanged>() {
                Ok(mut event) => {
                    if event.opened {
                        // Keep the push socket event-only and serialize queries with callers' commands.
                        state.execute_command(|command| read_start_list(command, &mut event.heat))?;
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

/// Reads the start list for a given heat from the Aquarius server.
/// # Arguments
/// * `comm` - The connection to communicate with the Aquarius server.
/// * `heat` - The heat for which to read the start list.
/// # Returns
/// * `Ok(())` - If the start list is successfully read and updated.
/// * `Err(AquariusErr)` - If an error occurs while reading the start list.
fn read_start_list(comm: &mut Connection, heat: &mut Heat) -> Result<(), AquariusErr> {
    comm.write(&RequestStartList::new(heat.id).to_string())?;
    let response = comm.receive_all()?;
    let start_list = response.parse::<ResponseStartList>()?;
    heat.boats = Some(start_list.boats);
    Ok(())
}

impl Drop for AquariusClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests;

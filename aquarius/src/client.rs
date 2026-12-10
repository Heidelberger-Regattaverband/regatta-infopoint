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
use ::std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use ::std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering::Relaxed},
    mpsc::Sender,
};
use ::std::thread::{self, JoinHandle};
use ::std::time::{Duration, Instant};
use ::tracing::{debug, error, info, trace, warn};

// Bound command responses without treating a quiet push connection as disconnected.
const COMMAND_IO_TIMEOUT: Duration = Duration::from_secs(5);

/// A client to connect to the Aquarius application.
pub struct AquariusClient {
    /// The connection to the Aquarius application.
    connection: Arc<Mutex<Option<Connection>>>,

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
            shutdown: Arc::new(AtomicBool::new(false)),
        };
        client.start_watch_dog(host.to_owned(), port, timeout, sender)?;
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

    /// Starts a thread to watch the thread that receives events from Aquarius.
    /// # Returns
    /// A handle to the thread that watches the thread that receives events from Aquarius.
    fn start_watch_dog(
        &self,
        host: String,
        port: u16,
        timeout: u16,
        sender: Sender<AquariusEvent>,
    ) -> io::Result<JoinHandle<()>> {
        let connection_mutex = self.connection.clone();
        let shutdown = self.shutdown.clone();

        // Spawn a thread to watch the thread that receives events from Aquarius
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
                    Ok((event_connection, command_connection)) => {
                        *connection_mutex.lock().unwrap() = Some(command_connection);
                        send_connection_status(&sender, true);
                        // Start receiving only after both sockets are established; failed attempts own no threads.
                        let event_thread_handle =
                            spawn_event_thread(shutdown.clone(), event_connection, sender.clone());
                        let _ = event_thread_handle.join();
                    }
                    Err(err) => trace!(%err, "Error connecting to Aquarius:"),
                }
                let previous_connection = connection_mutex.lock().unwrap().take();
                if previous_connection.is_some() {
                    drop(previous_connection);
                    send_connection_status(&sender, false);
                    info!("Disconnected from Aquarius");
                }

                let elapsed = start.elapsed();
                if elapsed < repeat_interval {
                    thread::sleep(repeat_interval - elapsed);
                }
            } // end while
            debug!("Stopped watch dog thread.");
        })
    }

    /// Closes the connection to Aquarius and stops the watch dog thread.
    pub fn shutdown(&self) {
        self.shutdown.store(true, Relaxed);
        self.with_connection(|connection| {
            connection.disconnect();
            Ok(())
        })
        .ok();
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

fn connect_pair(addresses: impl IntoIterator<Item = SocketAddr>, timeout: u16) -> io::Result<(Connection, Connection)> {
    let mut last_error = io::Error::new(io::ErrorKind::AddrNotAvailable, "Aquarius host has no socket addresses");
    for address in addresses {
        let result = connect(&address, timeout, None).and_then(|event_connection| {
            connect(&address, timeout, Some(COMMAND_IO_TIMEOUT))
                .map(|command_connection| (event_connection, command_connection))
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

fn connect(addr: &SocketAddr, timeout: u16, io_timeout: Option<Duration>) -> io::Result<Connection> {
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

fn spawn_event_thread(
    stop_watch_dog: Arc<AtomicBool>,
    mut connection: Connection,
    sender: Sender<AquariusEvent>,
) -> JoinHandle<()> {
    debug!("Starting thread to receive Aquarius events");
    thread::spawn(move || {
        while !stop_watch_dog.load(Relaxed) {
            // Read a line from the server and blocks until a line is received.
            match connection.receive_line() {
                // successfully received a line
                Ok(received) => {
                    if !received.is_empty() && received.starts_with("!OPEN") {
                        // Parse the received line and handle the event
                        match received.parse::<EventHeatChanged>() {
                            Ok(mut event) => {
                                if event.opened {
                                    AquariusClient::read_start_list(&mut connection, &mut event.heat).unwrap();
                                }
                                sender.send(AquariusEvent::HeatListChanged(event)).unwrap();
                            }
                            Err(err) => warn!(%err),
                        }
                    } else {
                        debug!(line = utils::print_whitespaces(&received), "Ignoring:");
                    }
                }
                // an error occurred while receiving a line
                Err(err) => {
                    warn!(%err);
                    break;
                }
            }
        }
        debug!("Stopped thread to receive Aquarius events");
    })
}

impl Drop for AquariusClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        net::{SocketAddr, TcpListener},
        sync::mpsc::{self, Receiver},
        thread,
    };
    use tracing::Level;
    const TEST_MESSAGE: &str = "Hello World!";
    const EXIT_COMMAND: &str = "exit";
    const MESSAGE_END: &str = "\r\n";

    #[test]
    fn connect_pair_tries_remaining_addresses_after_an_unreachable_address() {
        let reserved = TcpListener::bind("127.0.0.1:0").unwrap();
        let unreachable = reserved.local_addr().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let reachable = listener.local_addr().unwrap();
        drop(reserved);

        let (event_connection, command_connection) = connect_pair([unreachable, reachable], 100).unwrap();
        let (_event_socket, _) = listener.accept().unwrap();
        let (_command_socket, _) = listener.accept().unwrap();
        drop(event_connection);
        drop(command_connection);
    }

    #[test]
    fn watchdog_retries_after_an_initial_connection_failure() {
        let reserved = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = reserved.local_addr().unwrap();
        drop(reserved);

        let client = AquariusClient {
            connection: Arc::new(Mutex::new(None)),
            shutdown: Arc::new(AtomicBool::new(false)),
        };
        let (sender, receiver) = mpsc::channel();
        let watchdog = client
            .start_watch_dog("localhost".to_owned(), address.port(), 100, sender)
            .unwrap();
        assert!(matches!(
            receiver.recv_timeout(Duration::from_millis(200)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        let listener = TcpListener::bind(address).unwrap();
        let event = receiver.recv_timeout(Duration::from_secs(5));
        if matches!(event, Ok(AquariusEvent::Client(true))) {
            let (event_socket, _) = listener.accept().unwrap();
            let (command_socket, _) = listener.accept().unwrap();
            drop(event_socket);
            drop(command_socket);
        }
        drop(listener);
        client.shutdown();
        watchdog.join().unwrap();
        assert!(matches!(event.unwrap(), AquariusEvent::Client(true)));
    }

    #[test]
    fn dns_failure_does_not_prevent_client_creation_or_stop_the_watchdog() {
        let (sender, receiver) = mpsc::channel();
        let client = AquariusClient::new("invalid host", 2048, 100, sender).unwrap();
        assert!(matches!(
            receiver.recv_timeout(Duration::from_millis(200)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        client.shutdown();
        assert!(matches!(
            receiver.recv_timeout(Duration::from_secs(5)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ));
    }

    fn init_client() -> (AquariusClient, Receiver<AquariusEvent>) {
        let _ = tracing_subscriber::fmt()
            .with_max_level(Level::TRACE)
            .with_test_writer()
            .try_init();
        let (sender, receiver) = mpsc::channel();
        let addr = start_test_server();
        let client = AquariusClient::new(&addr.ip().to_string(), addr.port(), 1, sender).unwrap();
        (client, receiver)
    }

    fn start_test_server() -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        thread::spawn(move || {
            for incoming in listener.incoming() {
                let mut stream = incoming.unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut buffer = String::new();
                while reader.read_line(&mut buffer).unwrap() > 0 {
                    if buffer.trim() == EXIT_COMMAND {
                        break;
                    }
                    stream.write_all(buffer.as_bytes()).unwrap();
                    buffer.clear();
                }
            }
            info!("Exiting test server.");
        });
        addr
    }

    #[test]
    fn test_client_connection() {
        let (client, receiver) = init_client();
        receiver.recv().unwrap(); // wait until connected
        assert!(client.connection.lock().unwrap().is_some());
    }

    #[test]
    fn test_client_write() {
        let (client, receiver) = init_client();
        receiver.recv().unwrap(); // wait until connected
        let mut binding = client.connection.lock().unwrap();
        let connection = binding.as_mut().unwrap();
        let result = connection.write(TEST_MESSAGE);
        assert!(result.is_ok());
        assert_eq!(result.unwrap(), TEST_MESSAGE.len());
    }

    #[test]
    #[ignore]
    fn test_client_receive_line() {
        let (client, receiver) = init_client();
        receiver.recv().unwrap(); // wait until connected
        let mut binding = client.connection.lock().unwrap();
        let connection = binding.as_mut().unwrap();
        connection.write(TEST_MESSAGE).unwrap();
        connection.write(MESSAGE_END).unwrap();
        let response = connection.receive_line();
        assert!(response.is_ok());
        assert_eq!(response.unwrap(), TEST_MESSAGE);

        connection.write(EXIT_COMMAND).unwrap();
    }

    #[test]
    #[ignore]
    fn test_client_receive_all() {
        let (client, receiver) = init_client();
        receiver.recv().unwrap(); // wait until connected
        let mut binding = client.connection.lock().unwrap();
        let comm = binding.as_mut().unwrap();
        comm.write("Hello World!\n").unwrap();
        comm.write("This is a test.\n").unwrap();
        comm.write(MESSAGE_END).unwrap();
        let response = comm.receive_all();
        assert!(response.is_ok());
        assert_eq!(response.unwrap(), "Hello World!\nThis is a test.");

        comm.write(EXIT_COMMAND).unwrap();
    }
}

use super::*;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpListener},
    sync::mpsc::{self, Receiver},
    thread,
};
use tracing::Level;
const TEST_MESSAGE: &str = "Hello World!";
const EXIT_COMMAND: &str = "exit";
const MESSAGE_END: &str = "\r\n";

const SHUTDOWN_TEST_TIMEOUT: Duration = Duration::from_secs(2);

struct ConnectedClient {
    client: Arc<AquariusClient>,
    receiver: Receiver<AquariusEvent>,
    _listener: TcpListener,
    events: BufReader<TcpStream>,
    commands: BufReader<TcpStream>,
}

impl ConnectedClient {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let (sender, receiver) = mpsc::channel();
        let client =
            Arc::new(AquariusClient::new("127.0.0.1", listener.local_addr().unwrap().port(), 100, sender).unwrap());
        let (mut events, _) = listener.accept().unwrap();
        let (commands, _) = listener.accept().unwrap();
        events.set_read_timeout(Some(SHUTDOWN_TEST_TIMEOUT)).unwrap();
        commands.set_read_timeout(Some(SHUTDOWN_TEST_TIMEOUT)).unwrap();
        assert!(matches!(
            receiver.recv_timeout(SHUTDOWN_TEST_TIMEOUT).unwrap(),
            AquariusEvent::Client(true)
        ));
        // Ensure the push reader has started and returned to its idle read before testing shutdown.
        events.write_all(b"!OPEN- 10 100 4\r\n").unwrap();
        assert!(matches!(
            receiver.recv_timeout(SHUTDOWN_TEST_TIMEOUT).unwrap(),
            AquariusEvent::HeatListChanged(_)
        ));
        assert!(matches!(
            receiver.recv_timeout(Duration::from_millis(100)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        Self {
            client,
            receiver,
            _listener: listener,
            events: BufReader::new(events),
            commands: BufReader::new(commands),
        }
    }

    fn assert_stopped(mut self) {
        let mut byte = [0];
        let command_read = self.commands.read(&mut byte);
        let event_read = self.events.read(&mut byte);
        let closed = channel_closed(&self.receiver);
        // Close the fixture before reporting a failure, so broken readers can still finish.
        drop(self);
        assert_eq!(command_read.unwrap(), 0, "command socket must close");
        assert_eq!(event_read.unwrap(), 0, "push socket must close");
        assert!(closed, "all event senders must be released");
    }
}

fn channel_closed(receiver: &Receiver<AquariusEvent>) -> bool {
    let deadline = Instant::now() + SHUTDOWN_TEST_TIMEOUT;
    loop {
        match receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(_) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => return true,
            Err(mpsc::RecvTimeoutError::Timeout) => return false,
        }
    }
}

#[test]
fn shutdown_closes_idle_sockets_and_terminates_the_event_channel() {
    let fixture = ConnectedClient::new();
    fixture.client.shutdown();
    fixture.client.shutdown(); // Repeated shutdown must be harmless.
    fixture.assert_stopped();
}

#[test]
fn shutdown_interrupts_an_unanswered_command_read() {
    let mut fixture = ConnectedClient::new();
    let client = fixture.client.clone();
    let query = thread::spawn(move || client.read_open_heats());
    let mut request = String::new();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?OPEN");
    let start = Instant::now();
    fixture.client.shutdown();
    let elapsed = start.elapsed();
    let result = query.join().unwrap();
    fixture.assert_stopped();
    assert!(result.is_err());
    assert!(
        elapsed < SHUTDOWN_TEST_TIMEOUT,
        "shutdown must not wait for the five-second command timeout"
    );
}

#[test]
fn shutdown_interrupts_an_unanswered_event_start_list_command_read() {
    let mut fixture = ConnectedClient::new();
    fixture.events.get_mut().write_all(b"!OPEN+ 10 100 4\r\n").unwrap();
    let mut request = String::new();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?STARTLIST id=100");
    fixture.client.shutdown();
    fixture.assert_stopped();
}

#[test]
fn start_list_queries_use_the_command_socket_and_preserve_interleaved_events() {
    let mut fixture = ConnectedClient::new();
    fixture.events.get_mut().write_all(b"!OPEN+ 10 100 4\r\n").unwrap();
    let mut request = String::new();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?STARTLIST id=100");

    // Queue further push events while the start-list reply is incomplete.
    fixture.commands.get_mut().write_all(b"1 7 0 'First Club'\r\n").unwrap();
    fixture
        .events
        .get_mut()
        .write_all(b"!OPEN- 20 200 4\r\n!OPEN+ 30 300 4\r\n!OPEN- 10 100 4\r\n")
        .unwrap();
    fixture.commands.get_mut().write_all(b"\r\n").unwrap();

    for (id, opened) in [(100, true), (200, false)] {
        let event = fixture.receiver.recv_timeout(SHUTDOWN_TEST_TIMEOUT).unwrap();
        let AquariusEvent::HeatListChanged(event) = event else {
            panic!("Unexpected event: {event:?}")
        };
        assert_eq!(event.heat.id, id);
        assert_eq!(event.opened, opened);
        if opened {
            let boats = event.heat.boats.unwrap();
            assert_eq!(boats.len(), 1);
            assert_eq!(boats[0].bib, 7);
            assert_eq!(boats[0].club, "First Club");
        }
    }

    request.clear();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?STARTLIST id=300");
    fixture
        .commands
        .get_mut()
        .write_all(b"2 8 0 'Second Club'\r\n\r\n")
        .unwrap();
    for (id, opened) in [(300, true), (100, false)] {
        let event = fixture.receiver.recv_timeout(SHUTDOWN_TEST_TIMEOUT).unwrap();
        let AquariusEvent::HeatListChanged(event) = event else {
            panic!("Unexpected event: {event:?}")
        };
        assert_eq!(event.heat.id, id);
        assert_eq!(event.opened, opened);
        if opened {
            let boats = event.heat.boats.unwrap();
            assert_eq!(boats.len(), 1);
            assert_eq!(boats[0].bib, 8);
        }
    }
    fixture
        .events
        .get_ref()
        .set_read_timeout(Some(Duration::from_millis(100)))
        .unwrap();
    let push_read = fixture.events.read(&mut [0]);
    fixture.client.shutdown();
    fixture.assert_stopped();
    assert!(
        matches!(push_read, Err(err) if matches!(err.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock)),
        "the push socket must receive no queries"
    );
}

#[test]
fn event_start_list_queries_are_serialized_with_other_commands() {
    let mut fixture = ConnectedClient::new();
    let client = fixture.client.clone();
    let query = thread::spawn(move || client.read_open_heats());
    let mut request = String::new();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?OPEN");
    fixture
        .events
        .get_mut()
        .write_all(b"!OPEN+ 10 100 4\r\n!OPEN- 10 100 4\r\n")
        .unwrap();
    fixture
        .commands
        .get_ref()
        .set_read_timeout(Some(Duration::from_millis(100)))
        .unwrap();
    request.clear();
    let overlapping_request = fixture.commands.read_line(&mut request);
    fixture
        .commands
        .get_ref()
        .set_read_timeout(Some(SHUTDOWN_TEST_TIMEOUT))
        .unwrap();
    fixture.commands.get_mut().write_all(b"\r\n").unwrap();
    assert!(query.join().unwrap().unwrap().is_empty());
    request.clear();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?STARTLIST id=100");
    fixture.commands.get_mut().write_all(b"\r\n").unwrap();
    for opened in [true, false] {
        let event = fixture.receiver.recv_timeout(SHUTDOWN_TEST_TIMEOUT).unwrap();
        let AquariusEvent::HeatListChanged(event) = event else {
            panic!("Unexpected event: {event:?}")
        };
        assert_eq!(event.heat.id, 100);
        assert_eq!(event.opened, opened);
    }
    fixture.client.shutdown();
    fixture.assert_stopped();
    assert!(
        matches!(overlapping_request, Err(err) if matches!(err.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock))
    );
}

#[test]
fn event_start_list_failures_report_disconnection_without_panicking() {
    for malformed in [false, true] {
        let mut fixture = ConnectedClient::new();
        fixture.events.get_mut().write_all(b"!OPEN+ 10 100 4\r\n").unwrap();
        let mut request = String::new();
        fixture.commands.read_line(&mut request).unwrap();
        assert_eq!(request.trim(), "?STARTLIST id=100");
        if malformed {
            fixture.commands.get_mut().write_all(b"invalid boat\r\n\r\n").unwrap();
        } else {
            fixture.commands.get_ref().shutdown(Shutdown::Both).unwrap();
        }
        assert!(matches!(
            fixture.receiver.recv_timeout(SHUTDOWN_TEST_TIMEOUT).unwrap(),
            AquariusEvent::Client(false)
        ));
        fixture.client.shutdown();
        fixture.assert_stopped();
    }
}

#[test]
fn shutdown_wakes_the_retry_backoff_and_joins_the_watchdog() {
    let reserved = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = reserved.local_addr().unwrap();
    drop(reserved);
    let (sender, receiver) = mpsc::channel();
    let client = AquariusClient::new("127.0.0.1", address.port(), 10_000, sender).unwrap();
    assert!(matches!(
        receiver.recv_timeout(Duration::from_millis(100)),
        Err(mpsc::RecvTimeoutError::Timeout)
    ));
    let start = Instant::now();
    client.shutdown();
    let elapsed = start.elapsed();
    assert!(channel_closed(&receiver));
    assert!(
        elapsed < SHUTDOWN_TEST_TIMEOUT,
        "shutdown must not wait for the ten-second retry interval"
    );
}

#[test]
fn dropping_the_client_closes_both_sockets_and_the_event_channel() {
    let fixture = ConnectedClient::new();
    let ConnectedClient {
        client,
        receiver,
        _listener,
        mut events,
        mut commands,
    } = fixture;
    drop(client);
    let mut byte = [0];
    assert_eq!(commands.read(&mut byte).unwrap(), 0);
    assert_eq!(events.read(&mut byte).unwrap(), 0);
    assert!(channel_closed(&receiver));
}

#[test]
fn shutdown_during_connection_setup_leaves_no_live_sockets() {
    for _ in 0..10 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let (sender, receiver) = mpsc::channel();
        let client = AquariusClient::new("127.0.0.1", listener.local_addr().unwrap().port(), 100, sender).unwrap();
        client.shutdown();
        assert!(channel_closed(&receiver));
        listener.set_nonblocking(true).unwrap();
        loop {
            match listener.accept() {
                Ok((mut socket, _)) => {
                    socket.set_read_timeout(Some(SHUTDOWN_TEST_TIMEOUT)).unwrap();
                    assert_eq!(socket.read(&mut [0]).unwrap(), 0);
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => break,
                Err(err) => panic!("Failed to accept loopback socket: {err}"),
            }
        }
    }
}

#[test]
fn closed_event_consumer_stops_the_worker_without_panicking() {
    let ConnectedClient {
        client,
        receiver,
        _listener,
        mut events,
        mut commands,
    } = ConnectedClient::new();
    drop(receiver);
    events.get_mut().write_all(b"!OPEN- 20 200 4\r\n").unwrap();
    let mut byte = [0];
    let command_read = commands.read(&mut byte);
    let event_read = events.read(&mut byte);
    let watchdog = client.watchdog.lock().unwrap().take().unwrap();
    // Preserve cleanup even if the worker did not close the sockets as expected.
    client.shutdown();
    let joined = watchdog.join();
    assert_eq!(command_read.unwrap(), 0);
    assert_eq!(event_read.unwrap(), 0);
    assert!(joined.is_ok());
}

#[test]
fn connect_pair_tries_remaining_addresses_after_an_unreachable_address() {
    let reserved = TcpListener::bind("127.0.0.1:0").unwrap();
    let unreachable = reserved.local_addr().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let reachable = listener.local_addr().unwrap();
    drop(reserved);

    let (event_connection, command_connection, _sockets) = connect_pair([unreachable, reachable], 100).unwrap();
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

    let (sender, receiver) = mpsc::channel();
    let client = AquariusClient::new("localhost", address.port(), 100, sender).unwrap();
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

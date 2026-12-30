use super::*;
use ::chrono::DateTime;
use ::chrono::Local;
use ::db::tiberius_client::ColumnType;
use ::db::tiberius_client::IntoSql;
use ::db::tiberius_client::Row;
use ::db::timekeeper::Split;
use ::std::io;
use ::std::io::BufRead;
use ::std::io::BufReader;
use ::std::io::Read;
use ::std::io::Write;
use ::std::net::SocketAddr;
use ::std::net::TcpListener;
use ::std::sync::mpsc;
use ::std::sync::mpsc::Receiver;
use ::std::thread;
use ::tracing::Level;

const TEST_MESSAGE: &str = "Hello World!";
const EXIT_COMMAND: &str = "exit";
const MESSAGE_END: &str = "\r\n";

const SHUTDOWN_TEST_TIMEOUT: Duration = Duration::from_secs(2);

struct ConnectedClient {
    client: Arc<AquariusClient>,
    receiver: Receiver<AquariusEvent>,
    listener: TcpListener,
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
            listener,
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

    fn command_timeout(&self, timeout: Duration) {
        self.client.state.sockets.lock().unwrap().as_ref().unwrap()[1]
            .set_read_timeout(Some(timeout))
            .unwrap();
    }

    fn accept_reconnection(&self) -> (BufReader<TcpStream>, BufReader<TcpStream>) {
        assert!(matches!(
            self.receiver.recv_timeout(SHUTDOWN_TEST_TIMEOUT).unwrap(),
            AquariusEvent::Client(false)
        ));
        assert!(matches!(
            self.receiver.recv_timeout(SHUTDOWN_TEST_TIMEOUT).unwrap(),
            AquariusEvent::Client(true)
        ));
        let (events, _) = self.listener.accept().unwrap();
        let (commands, _) = self.listener.accept().unwrap();
        events.set_read_timeout(Some(SHUTDOWN_TEST_TIMEOUT)).unwrap();
        commands.set_read_timeout(Some(SHUTDOWN_TEST_TIMEOUT)).unwrap();
        (BufReader::new(events), BufReader::new(commands))
    }
}

fn assert_no_replayed_command(commands: &mut BufReader<TcpStream>) {
    commands
        .get_ref()
        .set_read_timeout(Some(Duration::from_millis(100)))
        .unwrap();
    let mut request = String::new();
    let result = commands.read_line(&mut request);
    commands
        .get_ref()
        .set_read_timeout(Some(SHUTDOWN_TEST_TIMEOUT))
        .unwrap();
    assert!(request.is_empty(), "no command may be replayed on reconnect");
    assert!(matches!(result, Err(err) if matches!(err.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock)));
}

#[test]
fn command_timeout_retires_complete_and_partial_late_replies_before_the_next_query() {
    for partial in [false, true] {
        let mut fixture = ConnectedClient::new();
        fixture.command_timeout(Duration::from_millis(100));
        let client = fixture.client.clone();
        let first = thread::spawn(move || client.read_open_heats());
        let mut request = String::new();
        fixture.commands.read_line(&mut request).unwrap();
        assert_eq!(request.trim(), "?OPEN");
        if partial {
            fixture.commands.get_mut().write_all(b"10 100 4\r\n").unwrap();
        }
        assert!(matches!(first.join().unwrap(), Err(AquariusErr::IoError(_))));
        let (mut events, mut commands) = fixture.accept_reconnection();

        assert_eq!(fixture.commands.read(&mut [0]).unwrap(), 0);
        assert_eq!(fixture.events.read(&mut [0]).unwrap(), 0);
        // A peer may still attempt to finish the old response, but it must never satisfy another query.
        let _ = fixture.commands.get_mut().write_all(b"\r\n");
        assert_no_replayed_command(&mut commands);

        let client = fixture.client.clone();
        let second = thread::spawn(move || client.read_open_heats());
        request.clear();
        commands.read_line(&mut request).unwrap();
        assert_eq!(request.trim(), "?OPEN");
        commands.get_mut().write_all(b"20 200 4\r\n\r\n").unwrap();
        request.clear();
        commands.read_line(&mut request).unwrap();
        assert_eq!(request.trim(), "?STARTLIST id=200");
        commands.get_mut().write_all(b"1 7 0 'Current Club'\r\n\r\n").unwrap();
        let heats = second.join().unwrap().unwrap();
        assert_eq!(heats.len(), 1);
        assert_eq!(heats[0].id, 200);
        assert_eq!(heats[0].boats.as_ref().unwrap()[0].bib, 7);
        fixture.client.shutdown();
        assert_eq!(events.read(&mut [0]).unwrap(), 0);
        assert_eq!(commands.read(&mut [0]).unwrap(), 0);
        // The late write can reset the retired socket; its closure was already verified above.
        let closed = channel_closed(&fixture.receiver);
        drop(fixture);
        assert!(closed);
    }
}

#[test]
fn command_only_eof_reconnects_while_the_push_socket_is_idle() {
    let mut fixture = ConnectedClient::new();
    fixture.commands.get_ref().shutdown(Shutdown::Both).unwrap();
    assert!(matches!(fixture.client.read_open_heats(), Err(AquariusErr::IoError(_))));
    let (mut events, mut commands) = fixture.accept_reconnection();
    assert_eq!(fixture.events.read(&mut [0]).unwrap(), 0);
    assert_no_replayed_command(&mut commands);
    let client = fixture.client.clone();
    let query = thread::spawn(move || client.read_open_heats());
    let mut request = String::new();
    commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?OPEN");
    commands.get_mut().write_all(b"\r\n").unwrap();
    assert!(query.join().unwrap().unwrap().is_empty());
    fixture.client.shutdown();
    assert_eq!(events.read(&mut [0]).unwrap(), 0);
    assert_eq!(commands.read(&mut [0]).unwrap(), 0);
    // The deliberately shut-down old command socket can report ConnectionReset on Linux.
    // Its failure was verified above; do not read it again as though it closed gracefully.
    let closed = channel_closed(&fixture.receiver);
    drop(fixture);
    assert!(closed);
}

#[test]
fn a_queued_caller_cannot_send_on_the_connection_after_a_transport_failure() {
    let fixture = ConnectedClient::new();
    fixture.command_timeout(Duration::from_millis(300));
    let ConnectedClient {
        client,
        receiver,
        listener,
        mut events,
        mut commands,
    } = fixture;
    let first_client = client.clone();
    let first = thread::spawn(move || first_client.read_open_heats());
    let mut request = String::new();
    commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?OPEN");
    // Prevent a new connection from being published before the queued caller acquires the mutex.
    drop(listener);
    let queued_client = client.clone();
    let queued = thread::spawn(move || queued_client.read_open_heats());
    assert_no_replayed_command(&mut commands);
    let first_result = first.join().unwrap();
    let queued_result = queued.join().unwrap();
    let command_read = commands.read(&mut [0]);
    let event_read = events.read(&mut [0]);
    client.shutdown();
    assert!(matches!(first_result, Err(AquariusErr::IoError(_))));
    assert!(matches!(queued_result, Err(AquariusErr::NotConnectedError())));
    assert_eq!(command_read.unwrap(), 0);
    assert_eq!(event_read.unwrap(), 0);
    assert!(channel_closed(&receiver));
}

#[test]
fn an_accepted_write_with_an_io_failure_is_not_replayed_on_reconnect() {
    use ::std::sync::atomic::AtomicUsize;

    let mut fixture = ConnectedClient::new();
    let calls = AtomicUsize::new(0);
    let result: Result<(), AquariusErr> = fixture.client.with_connection(|connection| {
        calls.fetch_add(1, Relaxed);
        connection.write("TIME time=10:00:00.000 comp=10 split=0\n")?;
        // Simulate uncertain transport failure after the peer has accepted a timestamp command.
        Err(io::Error::new(io::ErrorKind::TimedOut, "uncertain write outcome").into())
    });
    assert!(matches!(result, Err(AquariusErr::IoError(_))));
    let mut request = String::new();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "TIME time=10:00:00.000 comp=10 split=0");
    let (mut events, mut commands) = fixture.accept_reconnection();
    assert_no_replayed_command(&mut commands);
    assert_eq!(calls.load(Relaxed), 1);
    fixture.client.shutdown();
    assert_eq!(events.read(&mut [0]).unwrap(), 0);
    assert_eq!(commands.read(&mut [0]).unwrap(), 0);
    fixture.assert_stopped();
}

#[test]
fn a_parse_error_after_a_complete_reply_keeps_the_command_stream_usable() {
    let mut fixture = ConnectedClient::new();
    let client = fixture.client.clone();
    let first = thread::spawn(move || client.read_open_heats());
    let mut request = String::new();
    fixture.commands.read_line(&mut request).unwrap();
    fixture.commands.get_mut().write_all(b"invalid heat\r\n\r\n").unwrap();
    assert!(matches!(first.join().unwrap(), Err(AquariusErr::InvalidMessage(_))));
    assert!(matches!(
        fixture.receiver.recv_timeout(Duration::from_millis(100)),
        Err(mpsc::RecvTimeoutError::Timeout)
    ));
    let client = fixture.client.clone();
    let second = thread::spawn(move || client.read_open_heats());
    request.clear();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?OPEN");
    fixture.commands.get_mut().write_all(b"\r\n").unwrap();
    assert!(second.join().unwrap().unwrap().is_empty());
    fixture.client.shutdown();
    fixture.assert_stopped();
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
    fixture
        .commands
        .get_mut()
        .write_all(b"1 256 0 'First Club'\r\n")
        .unwrap();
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
            assert_eq!(boats[0].bib, 256);
            assert_eq!(boats[0].club, "First Club");
        }
    }

    request.clear();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?STARTLIST id=300");
    fixture
        .commands
        .get_mut()
        .write_all(b"2 32767 0 'Second Club'\r\n\r\n")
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
            assert_eq!(boats[0].bib, i16::MAX);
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
fn open_heat_snapshots_preserve_all_boats_with_large_bibs() {
    let mut fixture = ConnectedClient::new();
    let client = fixture.client.clone();
    let query = thread::spawn(move || client.read_open_heats());
    let mut request = String::new();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?OPEN");
    fixture.commands.get_mut().write_all(b"10 100 4\r\n\r\n").unwrap();
    request.clear();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request.trim(), "?STARTLIST id=100");
    fixture
        .commands
        .get_mut()
        .write_all(b"1 255 0 'First'\r\n2 256 0 'Second'\r\n3 32767 0 'Third'\r\n\r\n")
        .unwrap();
    let heats = query.join().unwrap().unwrap();
    assert_eq!(heats.len(), 1);
    let boats = heats[0].boats.as_ref().unwrap();
    let bibs: Vec<i16> = boats.iter().map(|boat| boat.bib).collect();
    assert_eq!(bibs, [255, 256, i16::MAX]);
    fixture.client.shutdown();
    fixture.assert_stopped();
}

#[test]
fn timestamp_commands_send_large_bibs_and_reject_negative_values_before_io() {
    let mut fixture = ConnectedClient::new();
    let time = DateTime::from_timestamp(0, 0).unwrap();
    let row = Row::builder()
        .column("timestamp", ColumnType::Datetime2, time.naive_utc().into_sql())
        .column("splitNr", ColumnType::Int1, 0_u8.into_sql())
        .column("heatNr", ColumnType::Int2, 10_i16.into_sql())
        .column("bib", ColumnType::Int2, 256_i16.into_sql())
        .build();
    let timestamp = Timestamp::from(&row);
    assert_eq!(timestamp.bib(), Some(256));
    let time = timestamp.time.with_timezone(&Local).format("%H:%M:%S%.3f").to_string();
    let mut request = String::new();
    for bib in [0, 255, 256, i16::MAX] {
        fixture.client.send_time(&timestamp, Some(bib)).unwrap();
        request.clear();
        fixture.commands.read_line(&mut request).unwrap();
        assert_eq!(request, format!("TIME time={time} comp=10 split=0 bib={bib}\r\n"));
    }
    fixture.client.send_time(&timestamp, None).unwrap();
    request.clear();
    fixture.commands.read_line(&mut request).unwrap();
    assert_eq!(request, format!("TIME time={time} comp=10 split=0\r\n"));
    for bib in [-1, i16::MIN] {
        assert!(matches!(
            fixture.client.send_time(&timestamp, Some(bib)),
            Err(AquariusErr::InvalidMessage(_))
        ));
    }
    assert_no_replayed_command(&mut fixture.commands);
    fixture.client.shutdown();
    assert!(matches!(
        fixture.client.send_time(&timestamp, Some(-1)),
        Err(AquariusErr::InvalidMessage(_))
    ));
    fixture.assert_stopped();
}

#[test]
fn consecutive_start_and_finish_commands_have_independent_crlf_frames() {
    let mut fixture = ConnectedClient::new();
    let mut timestamps = Vec::new();
    for (seconds, split, bib) in [
        (0, Split::Start, Some(999)),
        (1, Split::Finish, Some(1)),
        (2, Split::Finish, Some(2)),
    ] {
        timestamps.push(heat_timestamp(seconds, split, bib));
    }
    timestamps.reverse();
    assert_eq!(fixture.client.send_heat(&timestamps).unwrap(), 3);
    for (seconds, suffix) in [(0, "split=0"), (1, "split=64 bib=1"), (2, "split=64 bib=2")] {
        let time = DateTime::from_timestamp(seconds, 123_456_700).unwrap();
        let time = time.with_timezone(&Local).format("%H:%M:%S%.3f");
        let mut command = String::new();
        fixture.commands.read_line(&mut command).unwrap();
        assert_eq!(command, format!("TIME time={time} comp=10 {suffix}\r\n"));
    }
    fixture.client.shutdown();
    let failure = fixture.client.send_heat(&timestamps).unwrap_err();
    assert_eq!(failure.timestamps_sent, 0);
    assert!(matches!(failure.source, AquariusErr::NotConnectedError()));
    fixture.assert_stopped();
}

/// Build a saved timestamp for batch-send tests without a database connection.
/// # Arguments
/// * `seconds` - The captured UTC second, retaining a precise fractional timestamp.
/// * `split` - Start or finish.
/// * `bib` - The saved bib, including values above 255.
/// # Returns
/// A complete timestamp assigned to heat 10.
fn heat_timestamp(seconds: i64, split: Split, bib: Option<i16>) -> Timestamp {
    let time = DateTime::from_timestamp(seconds, 123_456_700).unwrap();
    let row = Row::builder()
        .column("timestamp", ColumnType::Datetime2, time.naive_utc().into_sql())
        .column("splitNr", ColumnType::Int1, u8::from(&split).into_sql())
        .column("heatNr", ColumnType::Int2, 10_i16.into_sql())
        .column("bib", ColumnType::Int2, bib.into_sql())
        .build();
    Timestamp::from(&row)
}

/// A complete heat with a stored start bib that must not be included in its TIME command.
fn heat_timestamps() -> Vec<Timestamp> {
    vec![
        heat_timestamp(100, Split::Start, Some(999)),
        heat_timestamp(110, Split::Finish, Some(256)),
        heat_timestamp(120, Split::Finish, Some(i16::MAX)),
    ]
}

#[test]
fn batch_sends_the_start_first_and_each_finish_with_its_saved_bib() {
    let mut timestamps = heat_timestamps();
    timestamps.reverse();
    let mut sent = Vec::new();
    let result = send_heat_timestamps(&timestamps, |timestamp, bib| {
        sent.push((timestamp.time, timestamp.split().clone(), bib));
        Ok(())
    });
    assert_eq!(result.unwrap(), 3);
    assert_eq!(sent[0].1, Split::Start);
    assert_eq!(sent[0].2, None);
    assert_eq!(sent[1].2, Some(256));
    assert_eq!(sent[2].2, Some(i16::MAX));
    assert_eq!(sent[0].0.timestamp_subsec_nanos(), 123_456_700);
}

#[test]
fn batch_sends_all_rows_and_zero_bibs_without_page_limits() {
    let mut timestamps = vec![heat_timestamps()[0].clone()];
    timestamps.extend((0..60).map(|bib| heat_timestamp(110 + i64::from(bib), Split::Finish, Some(bib))));
    let mut sent = Vec::new();
    let result = send_heat_timestamps(&timestamps, |_, bib| {
        sent.push(bib);
        Ok(())
    });
    assert_eq!(result.unwrap(), 61);
    assert_eq!(sent[1], Some(0));
    assert_eq!(sent[60], Some(59));
}

#[test]
fn batch_stops_on_the_first_failure_and_reports_partial_writes_without_retrying() {
    for fail_after in 0..3 {
        let mut attempts = 0;
        let failure = send_heat_timestamps(&heat_timestamps(), |_, _| {
            attempts += 1;
            if attempts > fail_after {
                Err(AquariusErr::NotConnectedError())
            } else {
                Ok(())
            }
        })
        .unwrap_err();
        assert_eq!(attempts, fail_after + 1);
        assert_eq!(failure.timestamps_sent, fail_after);
        assert!(matches!(failure.source, AquariusErr::NotConnectedError()));
    }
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
        listener: _listener,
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
                    socket.set_nonblocking(false).unwrap();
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
        listener: _listener,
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
    assert!(client.state.command.lock().unwrap().is_some());
}

#[test]
fn test_client_write() {
    let (client, receiver) = init_client();
    receiver.recv().unwrap(); // wait until connected
    let mut binding = client.state.command.lock().unwrap();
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
    let mut binding = client.state.command.lock().unwrap();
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
    let mut binding = client.state.command.lock().unwrap();
    let comm = binding.as_mut().unwrap();
    comm.write("Hello World!\n").unwrap();
    comm.write("This is a test.\n").unwrap();
    comm.write(MESSAGE_END).unwrap();
    let response = comm.receive_all();
    assert!(response.is_ok());
    assert_eq!(response.unwrap(), "Hello World!\nThis is a test.");

    comm.write(EXIT_COMMAND).unwrap();
}

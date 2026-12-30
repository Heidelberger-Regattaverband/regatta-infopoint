use super::ServerEvent;
use super::TimekeepingCommand;
use super::heat_transfer::HeatSendErrorCode;
use super::heat_transfer::submit_heat;
use crate::config::CONFIG;
use crate::http::ws::WS_CLIENT_TIMEOUT;
use crate::http::ws::WS_HEARTBEAT_INTERVAL;
use ::actix::Actor;
use ::actix::ActorContext;
use ::actix::ActorFutureExt;
use ::actix::AsyncContext;
use ::actix::Handler;
use ::actix::Recipient;
use ::actix::StreamHandler;
use ::actix_web::web::Data;
use ::actix_web_actors::ws::Message;
use ::actix_web_actors::ws::ProtocolError;
use ::actix_web_actors::ws::WebsocketContext;
use ::aquarius::client::AquariusClient;
use ::aquarius::event::AquariusEvent;
use ::aquarius::messages::Heat as AquariusHeat;
use ::chrono::DateTime;
use ::chrono::Utc;
use ::db::aquarius::Aquarius;
use ::db::aquarius::model::Heat as DbHeat;
use ::db::error::DbError;
use ::db::tiberius::TiberiusPool;
use ::db::timekeeper::Split;
use ::db::timekeeper::TimeStrip;
use ::db::timekeeper::TimeStripPage;
use ::db::timekeeper::Timestamp;
use ::std::future::Future;
use ::std::sync::Arc;
use ::std::sync::RwLock;
use ::std::sync::mpsc;
use ::std::sync::mpsc::Receiver;
use ::std::thread;
use ::std::time::Duration;
use ::std::time::Instant;
use ::tokio::time::timeout;
use ::tracing::debug;
use ::tracing::error;
use ::tracing::trace;
use ::tracing::warn;

const PAGE_READ_TIMEOUT: Duration = Duration::from_secs(10);

impl ServerEvent {
    fn send(self, ctx: &mut WebsocketContext<TimekeepingActor>) {
        match serde_json::to_string(&self) {
            Ok(json) => ctx.text(json),
            Err(err) => error!(?err, "Failed to serialize WebSocket event"),
        }
    }
}

/// A page read's cursor and response correlation, retained while another read is active.
struct PageRequest {
    /// The timestamp before which to load the timestrip page. If None, the latest page will be loaded.
    before: Option<DateTime<Utc>>,
    /// The unique identifier for the request, used to correlate the response.
    request_id: u32,
}

/// One active page read and at most one replaceable newest request.
#[derive(Default)]
struct PageReads {
    /// Indicates whether a page read is currently active.
    active: bool,
    /// The next page request to process once the active read finishes.
    pending: Option<PageRequest>,
}

impl PageReads {
    fn start_or_queue(&mut self, request: PageRequest) -> Option<PageRequest> {
        if self.active {
            self.pending = Some(request);
            None
        } else {
            self.active = true;
            Some(request)
        }
    }

    fn finish(&mut self) -> Option<PageRequest> {
        self.active = false;
        self.pending.take()
    }
}

/// An actor responsible for handling timekeeping-related messages and events.
pub(super) struct TimekeepingActor {
    heart_beat: Instant,
    aquarius_client: Option<Arc<AquariusClient>>,
    aquarius_db: Data<Aquarius>,
    heats: Arc<RwLock<Vec<AquariusHeat>>>,
    event_receiver: Option<Receiver<AquariusEvent>>,
    time_strip: Arc<TimeStrip>,
    page_reads: PageReads,
    /// At most one operator-requested heat submission is active in this connection.
    sending_heat: bool,
}

impl TimekeepingActor {
    /// Create a timekeeping actor for an authenticated WebSocket connection.
    /// # Arguments
    /// * `pool` - The authenticated user's database pool for timestamp reads and writes.
    /// * `aquarius_db` - The shared Aquarius database interface for the active regatta and heat lists.
    /// # Returns
    /// An actor with its own Aquarius client, event receiver, heartbeat, and paging state.
    pub(super) fn new(pool: Arc<TiberiusPool>, aquarius_db: Data<Aquarius>) -> Self {
        let (event_sender, event_receiver) = mpsc::channel();
        let client = AquariusClient::new(
            &CONFIG.aquarius_host,
            CONFIG.aquarius_port,
            CONFIG.aquarius_timeout,
            event_sender,
        );
        let aquarius_client = match client {
            Ok(aquarius) => Some(Arc::new(aquarius)),
            Err(_) => None,
        };

        Self {
            heart_beat: Instant::now(),
            aquarius_client,
            heats: Arc::new(RwLock::new(Vec::new())),
            event_receiver: Some(event_receiver),
            time_strip: Arc::new(TimeStrip::new(aquarius_db.active_regatta_id(), pool)),
            page_reads: PageReads::default(),
            sending_heat: false,
            aquarius_db,
        }
    }

    fn start_heart_beat(&self, ctx: &mut <Self as Actor>::Context) {
        ctx.run_interval(WS_HEARTBEAT_INTERVAL, move |act, ctx| {
            if Instant::now().duration_since(act.heart_beat) > WS_CLIENT_TIMEOUT {
                warn!("Timekeeping websocket heartbeat failed, disconnecting!");
                ctx.stop();
            } else {
                ctx.ping(b"");
            }
        });
    }
}

/// WebSocket handler for timekeeping commands from the client.
/// Direction: Client -> Server
impl StreamHandler<Result<Message, ProtocolError>> for TimekeepingActor {
    fn handle(&mut self, msg: Result<Message, ProtocolError>, ctx: &mut Self::Context) {
        trace!(?msg, "Received timekeeping websocket message");
        match msg {
            Ok(Message::Ping(msg)) => {
                self.heart_beat = Instant::now();
                ctx.pong(&msg);
            }
            Ok(Message::Pong(_)) => {
                self.heart_beat = Instant::now();
            }
            Ok(Message::Text(text)) => match serde_json::from_str::<TimekeepingCommand>(&text) {
                Ok(cmd_msg) => match cmd_msg {
                    TimekeepingCommand::AddTimestamp { time, split } => self.add_timestamp(time, split, ctx),
                    TimekeepingCommand::RetryTimestamp { time, split } => self.retry_timestamp(time, split, ctx),
                    TimekeepingCommand::GetTimestripPage { before, request_id } => {
                        self.load_timestrip_page(PageRequest { before, request_id }, ctx)
                    }
                    TimekeepingCommand::DeleteTimestamp { time } => self.delete_timestamp(time, ctx),
                    TimekeepingCommand::UpdateTimestamp { time, heat_nr, bib } => {
                        self.update_timestamp(time, heat_nr, bib, ctx)
                    }
                    TimekeepingCommand::GetHeatsReadyToStart => self.load_heats_ready_to_start(ctx),
                    TimekeepingCommand::GetHeatsStarted => self.load_started_heats(ctx),
                    TimekeepingCommand::SendHeat { heat_nr } => self.send_heat(heat_nr, ctx),
                },
                Err(err) => {
                    ServerEvent::Error {
                        error: format!("Failed to parse command: {err}"),
                    }
                    .send(ctx);
                }
            },
            Ok(Message::Close(reason)) => {
                ctx.close(reason);
                ctx.stop();
            }
            _ => {}
        }
    }
}

impl Handler<ServerEvent> for TimekeepingActor {
    type Result = ();

    fn handle(&mut self, event: ServerEvent, ctx: &mut Self::Context) -> Self::Result {
        event.send(ctx);
    }
}

impl TimekeepingActor {
    /// Load a heat's saved timestamps and submit them off the actor thread without replaying failed writes.
    /// # Arguments
    /// * `heat_nr` - The heat number explicitly selected for submission.
    /// * `ctx` - The WebSocket context receiving the correlated submission outcome.
    fn send_heat(&mut self, heat_nr: i16, ctx: &mut WebsocketContext<Self>) {
        if self.sending_heat {
            ServerEvent::HeatSendError {
                heat_nr,
                timestamps_sent: Some(0),
                error: HeatSendErrorCode::InProgress,
            }
            .send(ctx);
            return;
        }
        self.sending_heat = true;
        let time_strip = self.time_strip.clone();
        let send = self
            .aquarius_client
            .clone()
            .map(|client| move |timestamps: &[Timestamp]| client.send_heat(timestamps));
        ctx.spawn(
            actix::fut::wrap_future(submit_heat(
                heat_nr,
                async move { time_strip.heat_timestamps(heat_nr).await },
                send,
                PAGE_READ_TIMEOUT,
            ))
            .map(|event, actor: &mut Self, ctx| {
                actor.sending_heat = false;
                event.send(ctx);
            }),
        );
    }

    fn add_timestamp(&mut self, time: Option<DateTime<Utc>>, split: Split, ctx: &mut WebsocketContext<Self>) {
        let time_strip = self.time_strip.clone();

        ctx.wait(
            actix::fut::wrap_future(async move { time_strip.persist_timestamp(split, time).await }).map(
                |result: Result<Timestamp, DbError>, _actor, ctx: &mut WebsocketContext<TimekeepingActor>| {
                    let event = match result {
                        Ok(timestamp) => ServerEvent::Timestamp { timestamp },
                        Err(err) => {
                            error!(?err, "Failed to add timestamp");
                            ServerEvent::Error {
                                error: "Failed to add timestamp".to_owned(),
                            }
                        }
                    };
                    event.send(ctx);
                },
            ),
        );
    }

    fn retry_timestamp(&mut self, time: DateTime<Utc>, split: Split, ctx: &mut WebsocketContext<Self>) {
        let time_strip = self.time_strip.clone();
        ctx.wait(
            actix::fut::wrap_future(async move { time_strip.retry_persist(time, split).await }).map(
                |result: Result<Timestamp, DbError>, _actor, ctx: &mut WebsocketContext<TimekeepingActor>| {
                    let event = match result {
                        Ok(timestamp) => ServerEvent::Timestamp { timestamp },
                        Err(err) => {
                            error!(?err, "Failed to retry timestamp persistence");
                            ServerEvent::Error {
                                error: "Failed to retry timestamp persistence".to_owned(),
                            }
                        }
                    };
                    event.send(ctx);
                },
            ),
        );
    }

    fn delete_timestamp(&mut self, time: DateTime<Utc>, ctx: &mut WebsocketContext<Self>) {
        let time_strip = self.time_strip.clone();

        ctx.wait(
            actix::fut::wrap_future(async move {
                let timestamp = time_strip.delete_persisted(&time).await.map_err(|err| {
                    error!(?err, "Failed to delete timestamp");
                    "Failed to delete timestamp".to_string()
                })?;
                Ok(timestamp)
            })
            .map(
                |result: Result<Timestamp, String>, _actor, ctx: &mut WebsocketContext<TimekeepingActor>| {
                    let event = match result {
                        Ok(timestamp) => ServerEvent::TimestampDeleted { time: timestamp.time },
                        Err(error) => ServerEvent::Error { error },
                    };
                    event.send(ctx);
                },
            ),
        );
    }

    fn update_timestamp(
        &mut self,
        time: DateTime<Utc>,
        heat_nr: i16,
        bib: Option<i16>,
        ctx: &mut WebsocketContext<Self>,
    ) {
        let time_strip = self.time_strip.clone();
        ctx.wait(
            actix::fut::wrap_future(async move {
                let result = match bib {
                    Some(bib) => time_strip.set_bib(&time, heat_nr, bib).await,
                    None => time_strip.update_heat(&time, heat_nr).await,
                };
                result.map_err(|err| {
                    error!(?err, "Failed to update timestamp assignment");
                    "Failed to update timestamp assignment; refresh and enter the heat/bib again".to_string()
                })
            })
            .map(
                |result: Result<Timestamp, String>, _actor, ctx: &mut WebsocketContext<TimekeepingActor>| {
                    let event = match result {
                        Ok(timestamp) => ServerEvent::Timestamp { timestamp },
                        Err(error) => ServerEvent::Error { error },
                    };
                    event.send(ctx);
                },
            ),
        );
    }

    fn load_timestrip_page(&mut self, request: PageRequest, ctx: &mut WebsocketContext<Self>) {
        let Some(request) = self.page_reads.start_or_queue(request) else {
            return;
        };
        let time_strip = self.time_strip.clone();
        let request_id = request.request_id;
        ctx.spawn(
            actix::fut::wrap_future(timestrip_page_event(
                request_id,
                async move { time_strip.page(request.before).await },
                PAGE_READ_TIMEOUT,
            ))
            .map(
                |event: ServerEvent, actor: &mut TimekeepingActor, ctx: &mut WebsocketContext<TimekeepingActor>| {
                    event.send(ctx);
                    if let Some(pending) = actor.page_reads.finish() {
                        actor.load_timestrip_page(pending, ctx);
                    }
                },
            ),
        );
    }

    fn load_heats_ready_to_start(&mut self, ctx: &mut WebsocketContext<Self>) {
        let aquarius_db = self.aquarius_db.clone();

        ctx.wait(
            actix::fut::wrap_future(async move {
                aquarius_db.get_heats_ready_to_start().await.map_err(|err| {
                    error!(?err, "Failed to read heats ready to start");
                    "Failed to read heats ready to start".to_string()
                })
            })
            .map(
                |result: Result<Vec<DbHeat>, String>, _actor, ctx: &mut WebsocketContext<TimekeepingActor>| {
                    let event = match result {
                        Ok(heats) => ServerEvent::HeatsReadyToStart { heats },
                        Err(error) => ServerEvent::Error { error },
                    };
                    event.send(ctx);
                },
            ),
        );
    }

    fn load_started_heats(&mut self, ctx: &mut WebsocketContext<Self>) {
        let aquarius_db = self.aquarius_db.clone();
        ctx.spawn(
            actix::fut::wrap_future(async move {
                aquarius_db.get_heats_started().await.map_err(|err| {
                    error!(?err, "Failed to read started heats");
                    "Failed to read started heats".to_string()
                })
            })
            .map(
                |result: Result<Vec<DbHeat>, String>, _actor, ctx: &mut WebsocketContext<TimekeepingActor>| {
                    let event = match result {
                        Ok(heats) => ServerEvent::HeatsStarted { heats },
                        Err(error) => ServerEvent::Error { error },
                    };
                    event.send(ctx);
                },
            ),
        );
    }
}

/// Generate a `ServerEvent` for a timestrip page request, handling both successful and failed database reads.
/// # Arguments
/// * `request_id` - The unique identifier for the timestrip page request.
/// * `read` - The future representing the database read operation for the timestrip page.
/// * `deadline` - The maximum duration to wait for the database read operation to complete.
/// # Returns
/// A `ServerEvent` representing the outcome of the timestrip page request.
async fn timestrip_page_event(
    request_id: u32,
    read: impl Future<Output = Result<TimeStripPage, DbError>>,
    deadline: Duration,
) -> ServerEvent {
    let result = match timeout(deadline, read).await {
        Ok(result) => result.map_err(|err| {
            error!(?err, "Failed to load timestrip page");
            "Failed to load timestrip page".to_owned()
        }),
        Err(err) => {
            warn!(?err, "Timed out loading timestrip page");
            Err("Timed out loading timestrip page".to_owned())
        }
    };
    match result {
        Ok(page) => ServerEvent::TimeStripPage { request_id, page },
        Err(error) => ServerEvent::TimeStripPageError { request_id, error },
    }
}

impl Actor for TimekeepingActor {
    type Context = WebsocketContext<Self>;

    /// Method is called on actor start. We start the heartbeat process here.
    /// # Arguments
    /// * `ctx` - The WebSocket context used to send the initial monitoring update and start the heartbeat.
    fn started(&mut self, ctx: &mut Self::Context) {
        trace!("Timekeeping websocket actor started");
        self.start_heart_beat(ctx);

        // The client connects asynchronously and reports successful connections through AquariusEvent::Client.
        ServerEvent::AquariusConnectionStatus { connected: false }.send(ctx);

        if let Some(event_receiver) = self.event_receiver.take()
            && let Some(aquarius_client) = self.aquarius_client.clone()
        {
            let heats = self.heats.clone();
            let recipient = ctx.address().recipient();
            thread::spawn(move || receive_aquarius_events(event_receiver, aquarius_client, heats, recipient));
        } else {
            error!("Failed to take event receiver for timekeeping websocket actor");
        }
    }

    /// Method is called on actor stop.
    /// # Arguments
    /// * `ctx` - The WebSocket context used during actor stop.
    fn stopped(&mut self, ctx: &mut Self::Context) {
        trace!("Timekeeping websocket actor stopped");
        if let Some(aquarius_client) = self.aquarius_client.take() {
            aquarius_client.shutdown();
        }
        ctx.stop();
    }
}

fn receive_aquarius_events(
    receiver: Receiver<AquariusEvent>,
    aquarius_client: Arc<AquariusClient>,
    heats: Arc<RwLock<Vec<AquariusHeat>>>,
    recipient: Recipient<ServerEvent>,
) {
    while let Ok(event) = receiver.recv() {
        match event {
            AquariusEvent::HeatListChanged(event) => {
                debug!("Received HeatListChanged event = {:?}", &event);
                if event.opened {
                    let mut heats_lock = heats.write().unwrap();
                    heats_lock.push(event.heat);
                } else {
                    let mut heats_lock = heats.write().unwrap();
                    heats_lock.retain(|heat| heat.id != event.heat.id);
                }
            }
            AquariusEvent::Client(connected) => {
                recipient.do_send(ServerEvent::AquariusConnectionStatus { connected });
                if connected {
                    if let Ok(open_heats) = aquarius_client.read_open_heats() {
                        let mut heats_lock = heats.write().unwrap();
                        heats_lock.clear();
                        heats_lock.extend(open_heats);
                    } else {
                        error!("Failed to read open heats from Aquarius client");
                    }
                } else {
                    heats.write().unwrap().clear();
                }
            }
        }
        recipient.do_send(ServerEvent::AquariusHeats {
            heats: heats.read().unwrap().clone(),
        });
    }
    recipient.do_send(ServerEvent::AquariusConnectionStatus { connected: false });
    recipient.do_send(ServerEvent::AquariusHeats { heats: Vec::new() });
}

#[cfg(test)]
mod tests {
    use super::PageReads;
    use super::PageRequest;
    use super::ServerEvent;
    use super::receive_aquarius_events;
    use super::timestrip_page_event;
    use ::actix::Actor;
    use ::actix::Context;
    use ::actix::Handler;
    use ::actix::Recipient;
    use ::aquarius::client::AquariusClient;
    use ::db::error::DbError;
    use ::db::timekeeper::TimeStripPage;
    use ::serde_json::json;
    use ::std::future::pending;
    use ::std::future::ready;
    use ::std::io::BufRead;
    use ::std::io::BufReader;
    use ::std::io::Write;
    use ::std::net::TcpListener;
    use ::std::sync::Arc;
    use ::std::sync::RwLock;
    use ::std::sync::mpsc;
    use ::std::thread;
    use ::std::time::Duration;
    use ::std::time::Instant;

    const EVENT_TIMEOUT: Duration = Duration::from_secs(10);

    #[actix_web::test]
    async fn page_timeout_returns_a_correlated_error_and_releases_the_slot_for_the_newest_request() {
        let mut reads = PageReads::default();
        let request = |id| PageRequest {
            before: None,
            request_id: id,
        };
        let active = reads.start_or_queue(request(1)).unwrap();
        assert!(reads.start_or_queue(request(2)).is_none());
        assert!(reads.start_or_queue(request(3)).is_none());
        let event = timestrip_page_event(active.request_id, pending(), Duration::from_millis(5)).await;
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            json!({
                "TimeStripPageError": { "request_id": 1, "error": "Timed out loading timestrip page" }
            })
        );
        let newest = reads.finish().unwrap();
        assert_eq!(newest.request_id, 3);
        let next = reads.start_or_queue(newest).unwrap();
        let event = timestrip_page_event(
            next.request_id,
            ready(Ok(TimeStripPage {
                time_stamps: Vec::new(),
                next_before: None,
            })),
            Duration::from_secs(1),
        )
        .await;
        assert!(matches!(event, ServerEvent::TimeStripPage { request_id: 3, .. }));
        assert!(reads.finish().is_none());
        assert!(!reads.active);
    }

    #[actix_web::test]
    async fn page_deadline_preserves_request_ids_for_success_errors_and_timeouts() {
        let deadline = Duration::from_millis(5);
        let page = TimeStripPage {
            time_stamps: Vec::new(),
            next_before: None,
        };
        assert!(matches!(timestrip_page_event(7, ready(Ok(page)), deadline).await,
            ServerEvent::TimeStripPage { request_id: 7, page } if page.time_stamps.is_empty()));
        assert!(
            matches!(timestrip_page_event(8, ready(Err(DbError::Custom("failure".to_owned()))), deadline).await,
            ServerEvent::TimeStripPageError { request_id: 8, error } if error == "Failed to load timestrip page")
        );
        assert!(matches!(timestrip_page_event(9, pending(), deadline).await,
            ServerEvent::TimeStripPageError { request_id: 9, error } if error == "Timed out loading timestrip page"));
    }

    #[test]
    fn page_reads_keep_only_the_newest_pending_request_while_a_read_is_active() {
        let mut reads = PageReads::default();
        let request = |id| PageRequest {
            before: None,
            request_id: id,
        };
        assert_eq!(reads.start_or_queue(request(1)).unwrap().request_id, 1);
        for id in 2..=1000 {
            assert!(reads.start_or_queue(request(id)).is_none());
        }
        assert!(reads.active);
        let newest = reads.finish().unwrap();
        assert_eq!(newest.request_id, 1000);
        assert!(reads.pending.is_none());
        assert_eq!(reads.start_or_queue(newest).unwrap().request_id, 1000);
        assert!(reads.start_or_queue(request(1001)).is_none());
        let next = reads.finish().unwrap();
        assert_eq!(next.request_id, 1001);
        assert!(reads.start_or_queue(next).is_some());
        assert!(reads.finish().is_none());
        assert!(!reads.active);
    }

    struct EventCollector(mpsc::Sender<ServerEvent>);

    impl Actor for EventCollector {
        type Context = Context<Self>;
    }

    impl Handler<ServerEvent> for EventCollector {
        type Result = ();

        fn handle(&mut self, event: ServerEvent, _ctx: &mut Self::Context) {
            let _ = self.0.send(event);
        }
    }

    async fn with_event_collector(
        check: impl FnOnce(Recipient<ServerEvent>, mpsc::Receiver<ServerEvent>) + Send + 'static,
    ) {
        let (events, updates) = mpsc::channel();
        let recipient = EventCollector(events).start().recipient();
        // Keep the Actix runtime available while the loopback test waits for TCP and channel events.
        tokio::task::spawn_blocking(move || check(recipient, updates))
            .await
            .unwrap();
    }

    fn start_forwarder(
        host: &str,
        port: u16,
        recipient: Recipient<ServerEvent>,
    ) -> (Arc<AquariusClient>, thread::JoinHandle<()>) {
        let (sender, receiver) = mpsc::channel();
        let client = Arc::new(AquariusClient::new(host, port, 100, sender).unwrap());
        let worker_client = client.clone();
        let worker = thread::spawn(move || {
            receive_aquarius_events(receiver, worker_client, Arc::new(RwLock::new(Vec::new())), recipient);
        });
        (client, worker)
    }

    fn next_connection_status(receiver: &mpsc::Receiver<ServerEvent>) -> Result<bool, mpsc::RecvTimeoutError> {
        let deadline = Instant::now() + EVENT_TIMEOUT;
        loop {
            match receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()))? {
                ServerEvent::AquariusConnectionStatus { connected } => return Ok(connected),
                _ => continue,
            }
        }
    }

    #[actix_web::test]
    async fn late_aquarius_startup_updates_the_existing_receiver_for_a_multi_address_host() {
        with_event_collector(|recipient, updates| {
            let reserved = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = reserved.local_addr().unwrap();
            drop(reserved);

            // localhost resolves to IPv6 and IPv4, but this Aquarius server listens only on IPv4.
            recipient.do_send(ServerEvent::AquariusConnectionStatus { connected: false });
            let (client, worker) = start_forwarder("localhost", address.port(), recipient);
            assert!(!next_connection_status(&updates).unwrap());
            assert!(matches!(
                updates.recv_timeout(Duration::from_millis(200)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ));

            // Start Aquarius after the view's event receiver is already running, without replacing it.
            let listener = TcpListener::bind(address).unwrap();
            let status = next_connection_status(&updates);
            if status == Ok(true) {
                let (event_socket, _) = listener.accept().unwrap();
                let (command_socket, _) = listener.accept().unwrap();
                drop(event_socket);
                drop(command_socket);
            }
            drop(listener);
            client.shutdown();
            worker.join().unwrap();
            assert!(
                status.unwrap(),
                "late startup must connect using any reachable address of the host"
            );
        })
        .await;
    }

    #[actix_web::test]
    async fn stalled_heat_request_does_not_block_automatic_disconnection_status() {
        with_event_collector(|recipient, updates| {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let (client, worker) = start_forwarder("127.0.0.1", address.port(), recipient);
            let (event_socket, _) = listener.accept().unwrap();
            let (command_socket, _) = listener.accept().unwrap();
            command_socket.set_read_timeout(Some(EVENT_TIMEOUT)).unwrap();
            let mut command = BufReader::new(command_socket);
            assert!(next_connection_status(&updates).unwrap());
            let mut request = String::new();
            command.read_line(&mut request).unwrap();
            assert_eq!(request.trim(), "?OPEN");

            // Aquarius closes the push connection but never completes the outstanding command response.
            drop(event_socket);
            drop(listener);
            let status = next_connection_status(&updates);

            // Release even a broken implementation before reporting the regression failure.
            drop(command);
            client.shutdown();
            worker.join().unwrap();
            assert!(!status.unwrap());
        })
        .await;
    }

    #[actix_web::test]
    async fn connection_changes_are_forwarded_without_replacing_the_event_receiver() {
        with_event_collector(|recipient, updates| {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let (client, worker) = start_forwarder("127.0.0.1", address.port(), recipient);
            for attempt in 0..2 {
                let (event_socket, _) = listener.accept().unwrap();
                let (command_socket, _) = listener.accept().unwrap();
                command_socket.set_read_timeout(Some(EVENT_TIMEOUT)).unwrap();
                let mut command = BufReader::new(command_socket);
                assert!(next_connection_status(&updates).unwrap());
                let mut request = String::new();
                command.read_line(&mut request).unwrap();
                assert_eq!(request.trim(), "?OPEN");
                command.get_mut().write_all(b"\r\n").unwrap();
                drop(event_socket);
                drop(command);
                if attempt == 0 {
                    assert!(!next_connection_status(&updates).unwrap());
                }
            }
            drop(listener);
            client.shutdown();
            worker.join().unwrap();
        })
        .await;
    }
}

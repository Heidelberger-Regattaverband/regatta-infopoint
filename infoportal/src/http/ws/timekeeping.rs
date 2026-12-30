mod heat_transfer;

use self::heat_transfer::HeatSendErrorCode;
use self::heat_transfer::submit_heat;
use crate::config::CONFIG;
use crate::http::rest_api::get_user_pool;
use ::actix::Actor;
use ::actix::ActorContext;
use ::actix::ActorFutureExt;
use ::actix::AsyncContext;
use ::actix::Handler;
use ::actix::Message as ActixMessage;
use ::actix::Recipient;
use ::actix::StreamHandler;
use ::actix_identity::Identity;
use ::actix_web::Error;
use ::actix_web::HttpRequest;
use ::actix_web::HttpResponse;
use ::actix_web::get;
use ::actix_web::web::Data;
use ::actix_web::web::Payload;
use ::actix_web_actors::ws;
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
use ::db::tiberius::user_pool::UserPoolManager;
use ::db::timekeeper::Split;
use ::db::timekeeper::TimeStrip;
use ::db::timekeeper::TimeStripPage;
use ::db::timekeeper::Timestamp;
use ::serde::Deserialize;
use ::serde::Serialize;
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

use super::WS_CLIENT_TIMEOUT;
use super::WS_HEARTBEAT_INTERVAL;

const PAGE_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// A timekeeping command sent from the client to trigger timekeeping actions on the server.
/// Direction: Client -> Server
#[derive(Debug, Deserialize, ::ts_rs::TS)]
#[ts(export, export_to = "ws/")]
enum TimekeepingCommand {
    /// Add a start or finish capture; an omitted time samples the server clock.
    AddTimestamp {
        /// The time of the timestamp to add; if omitted, the server clock is used.
        #[ts(optional = nullable)]
        time: Option<DateTime<Utc>>,
        /// The split (start or finish) for the timestamp to add
        split: Split,
    },
    /// Retry saving an original capture without duplicating an existing row
    RetryTimestamp { time: DateTime<Utc>, split: Split },
    /// Delete a timestamp from the timestrip
    DeleteTimestamp {
        /// The time of the timestamp to delete
        time: DateTime<Utc>,
    },
    /// Assign a heat, or enter a bib for a finish's already-saved heat.
    UpdateTimestamp {
        /// The time of the timestamp to update
        time: DateTime<Utc>,
        /// The new heat, or the expected saved heat when bib is provided.
        heat_nr: i16,
        /// When present, assign this bib to the already-saved finish heat without changing the heat.
        #[ts(optional = nullable)]
        bib: Option<i16>,
    },
    /// Read a fresh 50-row database page using an exclusive timestamp cursor.
    GetTimestripPage {
        /// The timestamp before which to read the page; if None, reads from the latest timestamp
        #[ts(optional = nullable)]
        before: Option<DateTime<Utc>>,
        request_id: u32,
    },
    /// Get the current heats open in Aquarius
    GetHeatsReadyToStart,
    /// Get heats in the Started state for finish timestamp assignment.
    GetHeatsStarted,
    /// Explicitly submit all saved start/finish timestamps for one heat to Aquarius.
    SendHeat { heat_nr: i16 },
}

/// Events sent from the server to the client to update the UI with timekeeping-related information.
/// Direction: Server -> Client
#[derive(ActixMessage)]
#[rtype(result = "()")]
#[derive(Debug, Serialize, ::ts_rs::TS)]
#[ts(export, export_to = "ws/", rename = "TimekeepingServerEvent")]
enum ServerEvent {
    /// Reports the server's connection to Aquarius independently of the WebSocket and heat list
    AquariusConnectionStatus {
        /// Whether the server is currently connected to Aquarius
        connected: bool,
    },
    /// Event to send the current heats open in Aquarius to the client
    AquariusHeats {
        /// The list of heats currently open in Aquarius
        heats: Vec<AquariusHeat>,
    },
    /// A fresh database page correlated with its client request.
    TimeStripPage {
        /// The client request ID associated with this page response
        request_id: u32,
        #[serde(flatten)]
        page: TimeStripPage,
    },
    TimeStripPageError {
        request_id: u32,
        error: String,
    },
    /// Event to send a single timestamp update to the client
    Timestamp {
        timestamp: Timestamp,
    },
    /// Confirms that a timestamp was successfully deleted from the database
    TimestampDeleted {
        time: DateTime<Utc>,
    },
    /// Event to send the current heats ready to start to the client
    HeatsReadyToStart {
        heats: Vec<DbHeat>,
    },
    HeatsStarted {
        heats: Vec<DbHeat>,
    },
    /// All timestamp commands were written to Aquarius; its protocol provides no receipt acknowledgement.
    HeatSent {
        heat_nr: i16,
        timestamps_sent: usize,
    },
    /// Submission failed; already-written commands are not rolled back or automatically retried.
    HeatSendError {
        heat_nr: i16,
        /// Number of successfully written commands, or null when the worker's outcome is unknown.
        timestamps_sent: Option<usize>,
        error: HeatSendErrorCode,
    },
    /// Event to send an error message to the client
    Error {
        /// The error message to send to the client
        error: String,
    },
}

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
struct TimekeepingActor {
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
    fn new(pool: Arc<TiberiusPool>, aquarius_db: Data<Aquarius>) -> Self {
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

/// Bound pool acquisition and the query together; every outcome retains its request ID.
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

    fn stopped(&mut self, _ctx: &mut Self::Context) {
        trace!("Timekeeping websocket actor stopped");
        if let Some(aquarius_client) = self.aquarius_client.take() {
            aquarius_client.shutdown();
        }
    }
}

#[get("/timekeeping")]
async fn get_timekeeping_ws(
    request: HttpRequest,
    stream: Payload,
    identity: Identity,
    aquarius_db: Data<Aquarius>,
    user_pool_manager: Data<UserPoolManager>,
) -> Result<HttpResponse, Error> {
    let pool = get_user_pool(&identity, &user_pool_manager).await?;
    let actor = TimekeepingActor::new(pool, aquarius_db.clone());
    ws::start(actor, &request, stream)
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
    use super::HeatSendErrorCode;
    use super::PageReads;
    use super::PageRequest;
    use super::ServerEvent;
    use super::TimekeepingCommand;
    use super::receive_aquarius_events;
    use super::timestrip_page_event;
    use ::actix::Actor;
    use ::actix::Context;
    use ::actix::Handler;
    use ::actix::Recipient;
    use ::aquarius::client::AquariusClient;
    use ::chrono::DateTime;
    use ::chrono::Utc;
    use ::db::error::DbError;
    use ::db::timekeeper::Split;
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
    use ::ts_rs::Config;
    use ::ts_rs::TS;

    #[test]
    fn export_bindings_contract_matches_commands_and_flattened_pages() {
        let config = Config::default();
        let commands = TimekeepingCommand::decl(&config);
        assert!(commands.contains("time?: string | null"));
        assert!(commands.contains("bib?: number | null"));
        assert!(commands.contains("\"GetHeatsReadyToStart\""));
        assert!(commands.contains("\"GetHeatsStarted\""));
        assert!(commands.contains("\"SendHeat\""));
        for command in ["GetHeatsReadyToStart", "GetHeatsStarted"] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!(command)).is_ok());
            // Legacy frontend commands remain accepted; only the sender changes.
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ (command): null })).is_ok());
        }

        let events = ServerEvent::decl(&config);
        assert!(events.contains("\"TimeStripPage\":"), "{events}");
        assert!(events.contains("request_id: number"));
        assert!(events.contains("time_stamps: Array<Timestamp>"));
        assert!(events.contains("next_before: string | null"));
        assert!(!events.contains("page: TimeStripPage"));
        assert!(events.contains("Array<AquariusHeat>"));
        assert!(events.contains("\"HeatSent\""));
        assert!(events.contains("\"HeatSendError\""));
    }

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

    #[test]
    fn aquarius_connection_status_matches_the_client_contract() {
        for connected in [false, true] {
            assert_eq!(
                serde_json::to_value(ServerEvent::AquariusConnectionStatus { connected }).unwrap(),
                json!({ "AquariusConnectionStatus": { "connected": connected } })
            );
        }
    }

    #[test]
    fn deletion_acknowledgement_matches_the_client_contract() {
        let time: DateTime<Utc> = "2026-05-23T10:00:00Z".parse().unwrap();
        assert_eq!(
            serde_json::to_value(ServerEvent::TimestampDeleted { time }).unwrap(),
            json!({ "TimestampDeleted": { "time": "2026-05-23T10:00:00Z" } })
        );
    }

    #[test]
    fn errors_use_the_nested_error_envelope() {
        let event = ServerEvent::Error {
            error: "Failed to delete timestamp".to_string(),
        };
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            json!({ "Error": { "error": "Failed to delete timestamp" } })
        );
    }

    #[test]
    fn heat_submission_commands_and_outcomes_preserve_heat_numbers_and_partial_counts() {
        assert!(matches!(
            serde_json::from_value::<TimekeepingCommand>(json!({ "SendHeat": { "heat_nr": 7 } })).unwrap(),
            TimekeepingCommand::SendHeat { heat_nr: 7 }
        ));
        for payload in [
            json!({}),
            json!({ "heat_nr": null }),
            json!({ "heat_nr": 32768 }),
            json!({ "heat_nr": 1.5 }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ "SendHeat": payload })).is_err());
        }
        assert_eq!(
            serde_json::to_value(ServerEvent::HeatSent {
                heat_nr: 7,
                timestamps_sent: 3
            })
            .unwrap(),
            json!({ "HeatSent": { "heat_nr": 7, "timestamps_sent": 3 } })
        );
        assert_eq!(
            serde_json::to_value(ServerEvent::HeatSendError {
                heat_nr: 7,
                timestamps_sent: Some(1),
                error: HeatSendErrorCode::WriteFailed
            })
            .unwrap(),
            json!({ "HeatSendError": { "heat_nr": 7, "timestamps_sent": 1, "error": "WriteFailed" } })
        );
        assert_eq!(
            serde_json::to_value(ServerEvent::HeatSendError {
                heat_nr: 7,
                timestamps_sent: None,
                error: HeatSendErrorCode::UnknownOutcome
            })
            .unwrap(),
            json!({ "HeatSendError": { "heat_nr": 7, "timestamps_sent": null, "error": "UnknownOutcome" } })
        );
    }

    #[test]
    fn client_capture_and_heat_assignment_commands_deserialize() {
        for command in [
            json!({ "AddTimestamp": { "time": "2026-05-23T10:00:00.000Z", "split": "Start" } }),
            json!({ "AddTimestamp": { "time": "2026-05-23T10:00:01.123Z", "split": "Finish" } }),
            json!({ "DeleteTimestamp": { "time": "2026-05-23T10:00:00Z" } }),
            json!({ "UpdateTimestamp": { "time": "2026-05-23T10:00:00Z", "heat_nr": 12 } }),
            json!({ "GetTimestripPage": { "before": null, "request_id": 1 } }),
            json!({ "GetHeatsReadyToStart": null }),
            json!({ "GetHeatsStarted": null }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(command).is_ok());
        }
    }

    #[test]
    fn capture_commands_preserve_optional_time_and_require_a_typed_split() {
        for split in ["Start", "Finish"] {
            for original in [None, Some("2026-05-23T10:00:00.1234567Z")] {
                let command = json!({ "AddTimestamp": { "time": original, "split": split } });
                let TimekeepingCommand::AddTimestamp { time, split: decoded } =
                    serde_json::from_value(command).unwrap()
                else {
                    panic!("Expected a capture command")
                };
                assert_eq!(time, original.map(|time| time.parse::<DateTime<Utc>>().unwrap()));
                assert!(matches!(
                    (split, decoded),
                    ("Start", Split::Start) | ("Finish", Split::Finish)
                ));
            }
        }
        assert!(matches!(
            serde_json::from_value::<TimekeepingCommand>(json!({ "AddTimestamp": { "split": "Start" } })).unwrap(),
            TimekeepingCommand::AddTimestamp {
                time: None,
                split: Split::Start
            }
        ));
    }

    #[test]
    fn capture_commands_reject_missing_invalid_numeric_and_legacy_splits() {
        for payload in [
            json!({ "time": null }),
            json!({ "time": null, "split": null }),
            json!({ "time": null, "split": 0 }),
            json!({ "time": null, "split": 64 }),
            json!({ "time": null, "split": "Stop" }),
            json!({ "time": null, "split": "Ziel" }),
            json!({ "time": "invalid", "split": "Start" }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ "AddTimestamp": payload })).is_err());
        }
        for name in ["AddStart", "AddFinish"] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ (name): { "time": null } })).is_err());
        }
    }

    #[test]
    fn retry_commands_preserve_the_original_time_and_split() {
        let original = "2026-05-23T10:00:00.1234567Z";
        for split in ["Start", "Finish"] {
            let command = json!({ "RetryTimestamp": { "time": original, "split": split } });
            let TimekeepingCommand::RetryTimestamp { time, split: decoded } = serde_json::from_value(command).unwrap()
            else {
                panic!("Expected a manual retry command");
            };
            assert_eq!(time, original.parse::<DateTime<Utc>>().unwrap());
            assert!(matches!(
                (split, decoded),
                ("Start", Split::Start) | ("Finish", Split::Finish)
            ));
        }
    }

    #[test]
    fn retry_commands_require_an_original_time_and_a_valid_split() {
        for payload in [
            json!({ "split": "Start" }),
            json!({ "time": null, "split": "Start" }),
            json!({ "time": "invalid", "split": "Start" }),
            json!({ "time": "2026-05-23T10:00:00Z" }),
            json!({ "time": "2026-05-23T10:00:00Z", "split": "Stop" }),
            json!({ "time": "2026-05-23T10:00:00Z", "split": 64 }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ "RetryTimestamp": payload })).is_err());
        }
    }

    #[test]
    fn paged_commands_preserve_exact_cursors_and_request_ids() {
        for before in [None, Some("2026-05-23T10:00:00.1234567Z")] {
            let command = json!({ "GetTimestripPage": { "before": before, "request_id": 42 } });
            let TimekeepingCommand::GetTimestripPage {
                before: decoded,
                request_id,
            } = serde_json::from_value(command).unwrap()
            else {
                panic!("Expected page command")
            };
            assert_eq!(decoded, before.map(|time| time.parse::<DateTime<Utc>>().unwrap()));
            assert_eq!(request_id, 42);
        }
        assert!(
            serde_json::from_value::<TimekeepingCommand>(
                json!({ "GetTimestripPage": { "before": "invalid", "request_id": 1 } })
            )
            .is_err()
        );
    }

    #[test]
    fn page_protocol_rejects_legacy_commands_and_missing_request_ids() {
        for command in [
            json!({ "GetTimestrip": null }),
            json!({ "GetTimestripPage": { "before": null } }),
            json!({ "GetTimestripPage": { "before": null, "request_id": null } }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(command).is_err());
        }
    }

    #[test]
    fn page_responses_and_errors_include_the_request_id() {
        assert_eq!(
            serde_json::to_value(ServerEvent::TimeStripPage {
                request_id: 42,
                page: TimeStripPage {
                    time_stamps: Vec::new(),
                    next_before: None
                }
            })
            .unwrap(),
            json!({ "TimeStripPage": { "request_id": 42, "time_stamps": [], "next_before": null } })
        );
        assert_eq!(
            serde_json::to_value(ServerEvent::TimeStripPageError {
                request_id: 42,
                error: "Failed".to_owned()
            })
            .unwrap(),
            json!({ "TimeStripPageError": { "request_id": 42, "error": "Failed" } })
        );
    }

    #[test]
    fn bib_only_assignment_is_not_a_supported_command() {
        let command = json!({ "UpdateTimestamp": { "time": "2026-05-23T10:00:00Z", "bib_nr": 12 } });
        assert!(serde_json::from_value::<TimekeepingCommand>(command).is_err());
    }

    #[test]
    fn bib_assignments_require_the_saved_heat_number_and_preserve_smallint_bibs() {
        for bib in [0_i16, 255, 256, i16::MAX] {
            let command = json!({ "UpdateTimestamp": { "time": "2026-05-23T10:00:00Z", "heat_nr": 12, "bib": bib } });
            assert!(matches!(serde_json::from_value::<TimekeepingCommand>(command).unwrap(),
                TimekeepingCommand::UpdateTimestamp { heat_nr: 12, bib: Some(value), .. } if value == bib));
        }
        for payload in [
            json!({ "time": "2026-05-23T10:00:00Z", "bib": 256 }),
            json!({ "time": "2026-05-23T10:00:00Z", "heat_nr": 12, "bib": 32768 }),
            json!({ "time": "2026-05-23T10:00:00Z", "heat_nr": 12, "bib": 12.5 }),
            json!({ "time": "2026-05-23T10:00:00Z", "heat_nr": 12, "bib": "12" }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ "UpdateTimestamp": payload })).is_err());
        }
        assert!(matches!(
            serde_json::from_value::<TimekeepingCommand>(json!({
                "UpdateTimestamp": { "time": "2026-05-23T10:00:00Z", "heat_nr": 12 }
            }))
            .unwrap(),
            TimekeepingCommand::UpdateTimestamp {
                heat_nr: 12,
                bib: None,
                ..
            }
        ));
    }

    #[test]
    fn started_heats_use_their_own_response_envelope() {
        assert!(matches!(
            serde_json::from_value::<TimekeepingCommand>(json!({ "GetHeatsStarted": null })).unwrap(),
            TimekeepingCommand::GetHeatsStarted
        ));
        assert_eq!(
            serde_json::to_value(ServerEvent::HeatsStarted { heats: Vec::new() }).unwrap(),
            json!({ "HeatsStarted": { "heats": [] } })
        );
    }
}

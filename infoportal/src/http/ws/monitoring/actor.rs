use super::MonitoringEvent;
use crate::http::monitoring::Monitoring;
use crate::http::ws::WS_CLIENT_TIMEOUT;
use crate::http::ws::WS_HEARTBEAT_INTERVAL;
use ::actix::Actor;
use ::actix::ActorContext;
use ::actix::AsyncContext;
use ::actix::StreamHandler;
use ::actix_web::web::Data;
use ::actix_web_actors::ws::Message;
use ::actix_web_actors::ws::ProtocolError;
use ::actix_web_actors::ws::WebsocketContext;
use ::db::aquarius::Aquarius;
use ::db::tiberius::TiberiusPool;
use ::db::tiberius::user_pool::UserPoolManager;
use ::std::time::Instant;
use ::tracing::error;
use ::tracing::trace;
use ::tracing::warn;

/// Actor for monitoring.
pub(super) struct MonitoringActor {
    /// Timestamp of the last heartbeat received from the client. Used to detect if the client is still alive.
    heart_beat: Instant,
    /// Reference to the Aquarius database. Used to get the monitoring data.
    aquarius_db: Data<Aquarius>,
    /// Reference to the user pool manager. Used to report active user sessions.
    user_pool_manager: Data<UserPoolManager>,
}

impl MonitoringActor {
    /// Create a monitoring actor for an authenticated WebSocket connection.
    /// # Arguments
    /// * `aquarius` - The shared Aquarius database interface providing cache statistics.
    /// * `user_pool_manager` - The shared user pool manager providing active-session statistics.
    /// # Returns
    /// An actor retaining the shared monitoring data sources and its own heartbeat state.
    pub(super) fn new(aquarius: Data<Aquarius>, user_pool_manager: Data<UserPoolManager>) -> Self {
        Self {
            heart_beat: Instant::now(),
            aquarius_db: aquarius,
            user_pool_manager,
        }
    }

    /// Start the heart beat interval for the monitoring actor.
    /// This will periodically check if the client is still alive and send monitoring updates.
    /// # Arguments
    /// * `ctx` - The WebSocket context used to schedule the heartbeat checks and send messages.
    fn start_heart_beat(&self, ctx: &mut <Self as Actor>::Context) {
        ctx.run_interval(WS_HEARTBEAT_INTERVAL, move |act, ctx| {
            if Instant::now().duration_since(act.heart_beat) > WS_CLIENT_TIMEOUT {
                warn!("Monitoring websocket heartbeat failed, disconnecting!");
                ctx.stop();
            } else {
                act.send_monitoring(ctx);
                ctx.ping(b"");
            }
        });
    }

    /// Send the current monitoring data to the client.
    /// # Arguments
    /// * `ctx` - The WebSocket context used to send the monitoring update message.
    fn send_monitoring(&self, ctx: &mut <Self as Actor>::Context) {
        let monitoring = Monitoring::new(
            TiberiusPool::instance(),
            &self.aquarius_db.get_cache_stats(),
            &self.user_pool_manager,
        );
        MonitoringEvent::Update { monitoring }.send(ctx);
    }
}

impl Actor for MonitoringActor {
    type Context = WebsocketContext<Self>;

    /// Method is called on actor start. We start the heartbeat process here.
    /// # Arguments
    /// * `ctx` - The WebSocket context used to send the initial monitoring update and start the heartbeat.
    fn started(&mut self, ctx: &mut Self::Context) {
        trace!("Monitoring websocket actor started");
        self.send_monitoring(ctx);
        self.start_heart_beat(ctx);
    }

    /// Method is called on actor stop.
    /// # Arguments
    /// * `ctx` - The WebSocket context used during actor stop.
    fn stopped(&mut self, ctx: &mut Self::Context) {
        trace!("Monitoring websocket actor stopped");
        ctx.stop();
    }
}

/// Handler for ws::Message message
impl StreamHandler<Result<Message, ProtocolError>> for MonitoringActor {
    /// This method is called for every message received from the websocket client
    fn handle(&mut self, msg: Result<Message, ProtocolError>, ctx: &mut Self::Context) {
        // process websocket messages
        trace!(?msg, "Received Monitoring websocket message");
        match msg {
            Ok(Message::Ping(msg)) => {
                self.heart_beat = Instant::now();
                ctx.pong(&msg);
            }
            Ok(Message::Pong(_)) => {
                self.heart_beat = Instant::now();
            }
            Ok(Message::Close(reason)) => {
                ctx.close(reason);
                ctx.stop();
            }
            _ => {}
        }
    }
}

impl MonitoringEvent {
    fn send(self, ctx: &mut WebsocketContext<MonitoringActor>) {
        match serde_json::to_string(&self) {
            Ok(json) => ctx.text(json),
            Err(err) => error!(?err, "Failed to serialize WebSocket event"),
        }
    }
}

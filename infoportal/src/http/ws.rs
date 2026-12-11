mod monitoring;
mod timekeeping;

use ::actix_web::web::ServiceConfig;
use ::std::time::Duration;

/// How often WebSocket heartbeat pings are sent.
const WS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(2);
/// How long before lack of client response causes a WebSocket timeout.
const WS_CLIENT_TIMEOUT: Duration = Duration::from_secs(5);

/// Register WebSocket endpoints within the shared HTTP API scope.
pub(crate) fn config(cfg: &mut ServiceConfig) {
    cfg.service(monitoring::index).service(timekeeping::get_timekeeping_ws);
}

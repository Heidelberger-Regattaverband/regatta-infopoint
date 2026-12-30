mod actor;

use self::actor::MonitoringActor;
use crate::http::monitoring::Monitoring;
use ::actix_identity::Identity;
use ::actix_web::Error;
use ::actix_web::HttpRequest;
use ::actix_web::HttpResponse;
use ::actix_web::get;
use ::actix_web::web::Data;
use ::actix_web::web::Payload;
use ::actix_web_actors::ws::start;
use ::db::aquarius::Aquarius;
use ::db::tiberius::user_pool::UserPoolManager;
use ::serde::Serialize;

#[derive(Serialize, ::ts_rs::TS)]
#[ts(export, export_to = "ws/")]
enum MonitoringEvent {
    /// Event to update the monitoring data on the client.
    Update { monitoring: Monitoring },
}

#[get("/monitoring")]
async fn index(
    request: HttpRequest,
    stream: Payload,
    aquarius: Data<Aquarius>,
    user_pool_manager: Data<UserPoolManager>,
    _identity: Identity,
) -> Result<HttpResponse, Error> {
    let monitoring_actor = MonitoringActor::new(aquarius, user_pool_manager);
    start(monitoring_actor, &request, stream)
}

#[cfg(test)]
mod tests {
    use super::MonitoringEvent;
    use ::ts_rs::Config;
    use ::ts_rs::TS;

    #[test]
    fn export_bindings_contract_matches_update_event() {
        assert_eq!(
            MonitoringEvent::decl(&Config::default()),
            "type MonitoringEvent = { \"Update\": { monitoring: Monitoring, } };"
        );
    }
}

mod api_doc;
mod monitoring;
pub(crate) mod rest_api;
pub(crate) mod server;
pub(crate) mod ws;

use ::actix_web::web::ServiceConfig;
use ::actix_web::web::scope;

/// Register REST and WebSocket endpoints under one shared `/api` scope.
pub(crate) fn config(cfg: &mut ServiceConfig) {
    cfg.service(scope(rest_api::PATH).configure(rest_api::config).configure(ws::config));
}

#[cfg(test)]
mod tests {
    use super::config;
    use ::actix_identity::IdentityMiddleware;
    use ::actix_session::SessionMiddleware;
    use ::actix_session::storage::CookieSessionStore;
    use ::actix_web::App;
    use ::actix_web::cookie::Key;
    use ::actix_web::http::StatusCode;
    use ::actix_web::test;

    #[actix_web::test]
    async fn rest_and_websocket_routes_share_the_existing_api_prefix() {
        // Omit application data deliberately: check route matching without
        // starting actors, connecting to Aquarius, or accessing a database.
        let app = test::init_service(
            App::new()
                .wrap(IdentityMiddleware::default())
                .wrap(SessionMiddleware::new(CookieSessionStore::default(), Key::generate()))
                .configure(config),
        )
        .await;
        for (path, pattern) in [
            ("/api/monitoring", "/api/monitoring"),
            ("/api/timekeeping", "/api/timekeeping"),
            ("/api/identity", "/api/identity"),
            ("/api/active_regatta", "/api/active_regatta"),
            ("/api/regattas/12/filters", "/api/regattas/{regatta_id}/filters"),
        ] {
            let request = test::TestRequest::get().uri(path).to_request();
            let response = test::call_service(&app, request).await;
            assert_eq!(response.request().match_pattern().as_deref(), Some(pattern));
        }
        for path in ["/monitoring", "/timekeeping"] {
            let request = test::TestRequest::get().uri(path).to_request();
            let response = test::call_service(&app, request).await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
        }
    }
}

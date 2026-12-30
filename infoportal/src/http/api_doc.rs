use crate::http::rest_api;
use ::actix_web::web;
use ::utoipa::OpenApi;
use ::utoipa_swagger_ui::SwaggerUi;

#[derive(OpenApi)]
#[openapi(
    paths(
        rest_api::authentication::identity,
        rest_api::authentication::login,
        rest_api::authentication::logout,
        rest_api::misc::get_filters,
        rest_api::misc::get_active_regatta,
        rest_api::race::get_races,
        rest_api::race::get_race,
        rest_api::race::get_club_conflict_races,
        rest_api::heat::get_heats,
        rest_api::heat::get_heat,
        rest_api::club::get_participating_clubs,
        rest_api::club::get_club_entries,
        rest_api::club::get_regatta_club,
        rest_api::athlete::get_participating_athletes,
        rest_api::athlete::get_athlete,
        rest_api::athlete::get_athlete_entries,
        rest_api::misc::get_statistics,
        rest_api::misc::calculate_scoring,
        rest_api::misc::get_schedule,
        rest_api::notification::get_visible_notifications,
        rest_api::notification::get_all_notifications,
        rest_api::notification::create_notification,
        rest_api::notification::update_notification,
        rest_api::notification::delete_notification,
        rest_api::notification::notification_read,
    ),
    tags(
        (name = "regatta-infopoint", description = "Regatta Infopoint REST Endpoints.")
    )
)]
struct ApiDoc;

/// Configure the API documentation.
pub(crate) fn config(cfg: &mut web::ServiceConfig) {
    // Make instance variable of ApiDoc so all worker threads gets the same instance.
    let openapi = ApiDoc::openapi();

    cfg.service(SwaggerUi::new("/swagger-ui/{_:.*}").url("/api-docs/openapi.json", openapi));
}

#[cfg(test)]
mod tests {
    use super::ApiDoc;
    use ::utoipa::OpenApi;

    #[test]
    fn misc_endpoints_keep_existing_openapi_paths_and_operation_ids() {
        let document = ::serde_json::to_value(ApiDoc::openapi()).unwrap();
        for (path, operation_id) in [
            ("/api/active_regatta", "get_active_regatta"),
            ("/api/regattas/{regatta_id}/filters", "get_filters"),
        ] {
            assert_eq!(document["paths"][path]["get"]["operationId"], operation_id);
        }
    }
}

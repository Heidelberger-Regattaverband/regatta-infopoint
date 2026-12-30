pub(crate) mod athlete;
pub(crate) mod authentication;
pub(crate) mod club;
pub(crate) mod heat;
pub(crate) mod misc;
pub(crate) mod notification;
pub(crate) mod race;

use crate::auth::Scope;
use ::actix_identity::Identity;
use ::actix_web::Error;
use ::actix_web::ResponseError;
use ::actix_web::error::ErrorForbidden;
use ::actix_web::error::ErrorInternalServerError;
use ::actix_web::error::ErrorUnauthorized;
use ::actix_web::http::StatusCode;
use ::actix_web::web::Data;
use ::actix_web::web::ServiceConfig;
use ::db::error::DbError;
use ::db::tiberius::TiberiusPool;
use ::db::tiberius::user_pool::UserPoolManager;
use ::std::fmt;
use ::std::fmt::Display;
use ::std::fmt::Formatter;
use ::std::sync::Arc;
use ::tracing::error;

/// Path to REST API
pub(crate) const PATH: &str = "/api";
const INTERNAL_SERVER_ERROR: &str = "Internal server error";

/// A newtype around [`DbError`] implementing [`actix_web::ResponseError`].
/// Logs the error and returns a 500 Internal Server Error response.
#[derive(Debug)]
pub(crate) struct ApiError(DbError);

impl Display for ApiError {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

impl ResponseError for ApiError {
    fn status_code(&self) -> StatusCode {
        match &self.0 {
            DbError::NotFound(_) => StatusCode::NOT_FOUND,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

impl From<DbError> for ApiError {
    fn from(err: DbError) -> Self {
        error!("{err}");
        ApiError(err)
    }
}

/// Register REST endpoints within the shared HTTP API scope.
pub(crate) fn config(cfg: &mut ServiceConfig) {
    cfg.service(club::get_regatta_club)
        .service(athlete::get_athlete)
        .service(athlete::get_athlete_entries)
        .service(athlete::get_participating_athletes)
        .service(club::get_club_entries)
        .service(club::get_participating_clubs)
        .service(heat::get_heat)
        .service(heat::get_heats)
        .service(misc::get_active_regatta)
        .service(race::get_club_conflict_races)
        .service(race::get_race)
        .service(race::get_races)
        .service(misc::get_filters)
        .service(misc::calculate_scoring)
        .service(misc::get_statistics)
        .service(misc::get_schedule)
        .service(notification::get_visible_notifications)
        .service(notification::get_all_notifications)
        .service(notification::create_notification)
        .service(notification::update_notification)
        .service(notification::delete_notification)
        .service(notification::notification_read)
        .service(authentication::login)
        .service(authentication::identity)
        .service(authentication::logout);
}

/// Helper function to get the user-specific connection pool for a given identity. Returns an error if no pool is found.
///
/// Arguments:
/// * `identity` - The identity of the user.
/// * `user_pool_manager` - The user pool manager.
///
/// Returns:
/// * `Result<Arc<TiberiusPool>, Error>` - The user-specific connection pool or an error.
pub(super) async fn get_user_pool(
    identity: &Identity,
    user_pool_manager: &Data<UserPoolManager>,
) -> Result<Arc<TiberiusPool>, Error> {
    user_pool_manager
        .get_pool(&identity.id()?)
        .await
        .ok_or_else(|| ErrorInternalServerError("No connection pool found"))
}

/// Returns `Ok(())` if the authenticated user has `Scope::Admin`, otherwise `Err(403 Forbidden)`.
async fn require_admin(identity: &Identity) -> Result<(), Error> {
    let id = identity.id().map_err(|_| ErrorUnauthorized("Session error"))?;
    match Scope::from_username(&id) {
        Scope::Admin => Ok(()),
        _ => Err(ErrorForbidden("Admin access required")),
    }
}

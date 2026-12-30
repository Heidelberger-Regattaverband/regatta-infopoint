use super::ApiError;
use super::INTERNAL_SERVER_ERROR;
use super::PATH;
use ::actix_identity::Identity;
use ::actix_web::Error;
use ::actix_web::Responder;
use ::actix_web::error::ErrorNotFound;
use ::actix_web::get;
use ::actix_web::web::Data;
use ::actix_web::web::Json;
use ::actix_web::web::Path;
use ::db::aquarius::Aquarius;
use ::db::aquarius::model::Filters;
use ::db::aquarius::model::Regatta;

// Misc Endpoints

// Filters Endpoints
#[utoipa::path(
    context_path = PATH,
    responses(
        (status = 200, description = "Filters for <regatta_id>", body = Filters),
        (status = 404, description = "Regatta not found"),
        (status = 500, description = INTERNAL_SERVER_ERROR)
    )
)]
#[get("/regattas/{regatta_id}/filters")]
async fn get_filters(
    regatta_id: Path<i32>,
    aquarius: Data<Aquarius>,
    identity: Option<Identity>,
) -> Result<impl Responder, Error> {
    let filters = aquarius
        .get_filters(regatta_id.into_inner(), identity.is_some())
        .await
        .map_err(ApiError::from)?;
    Ok(Json(filters))
}

// Regatta Endpoints
#[utoipa::path(
    description = "Get the currently active regatta. If no regatta is active, a 404 error is returned.",
    context_path = PATH,
    responses(
        (status = 200, description = "Active regatta found", body = Regatta),
        (status = 404, description = "No active regatta found", body = String),
        (status = 500, description = INTERNAL_SERVER_ERROR)
    )
)]
#[get("/active_regatta")]
async fn get_active_regatta(aquarius: Data<Aquarius>, identity: Option<Identity>) -> Result<impl Responder, Error> {
    let regatta = aquarius
        .get_active_regatta(identity.is_some())
        .await
        .map_err(ApiError::from)?;
    if regatta.is_none() {
        return Err(ErrorNotFound("No active regatta found"));
    }
    Ok(Json(regatta))
}

#[utoipa::path(
    description = "Get statistics for a regatta. Requires authentication.",
    context_path = PATH,
    responses(
        (status = 200, description = "Regatta statistics"),
        (status = 401, description = "Unauthorized", body = String, example = "Unauthorized"),
        (status = 500, description = INTERNAL_SERVER_ERROR)
    )
)]
#[get("/regattas/{regatta_id}/statistics")]
async fn get_statistics(
    regatta_id: Path<i32>,
    aquarius: Data<Aquarius>,
    _identity: Identity,
) -> Result<impl Responder, Error> {
    let stats = aquarius
        .query_statistics(regatta_id.into_inner())
        .await
        .map_err(ApiError::from)?;
    Ok(Json(stats))
}

#[utoipa::path(
    description = "Calculate scoring for a regatta. Requires authentication.",
    context_path = PATH,
    responses(
        (status = 200, description = "Calculated scoring data"),
        (status = 401, description = "Unauthorized", body = String, example = "Unauthorized"),
        (status = 500, description = INTERNAL_SERVER_ERROR)
    )
)]
#[get("/regattas/{regatta_id}/calculateScoring")]
async fn calculate_scoring(
    regatta_id: Path<i32>,
    aquarius: Data<Aquarius>,
    _identity: Identity,
) -> Result<impl Responder, Error> {
    let scoring = aquarius
        .calculate_scoring(regatta_id.into_inner())
        .await
        .map_err(ApiError::from)?;
    Ok(Json(scoring))
}

#[utoipa::path(
    description = "Get the schedule for a regatta.",
    context_path = PATH,
    responses(
        (status = 200, description = "Regatta schedule"),
        (status = 500, description = INTERNAL_SERVER_ERROR)
    )
)]
#[get("/regattas/{regatta_id}/schedule")]
async fn get_schedule(
    regatta_id: Path<i32>,
    aquarius: Data<Aquarius>,
    identity: Option<Identity>,
) -> Result<impl Responder, Error> {
    let schedule = aquarius
        .query_schedule(regatta_id.into_inner(), identity.is_some())
        .await
        .map_err(ApiError::from)?;
    Ok(Json(schedule))
}

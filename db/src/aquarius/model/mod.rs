mod age_class;
mod athlete;
mod block;
mod boat_class;
mod club;
mod crew;
mod entry;
mod filters;
mod heat;
mod heat_entry;
mod heat_result;
mod notification;
mod problems;
mod race;
mod referee;
mod regatta;
mod schedule;
mod score;
mod statistics;

pub use age_class::AgeClass;
pub use athlete::Athlete;
pub use block::Block;
pub use boat_class::BoatClass;
pub use club::Club;
pub use crew::Crew;
pub use entry::Entry;
pub use filters::Filters;
pub use heat::Heat;
pub use heat_entry::HeatEntry;
pub use heat_result::HeatResult;
pub use notification::CreateNotificationRequest;
pub use notification::Notification;
pub use notification::UpdateField;
pub use notification::UpdateNotificationRequest;
pub use problems::ClubConflictRace;
pub use race::Race;
pub use referee::Referee;
pub use regatta::Regatta;
pub use schedule::Schedule;
pub use schedule::ScheduleEntry;
pub use score::Score;
pub use statistics::Statistics;

/// Round number identifying the final round in all race formats.
pub(crate) const ROUND_FINAL: i16 = 64;

/// Trait for converting a model into its corresponding entity representation.
pub trait TryToEntity<T> {
    /// Attempts to convert the model into its corresponding entity representation.
    /// Returns `Some(T)` if the conversion is successful, or `None` otherwise.
    fn try_to_entity(&self) -> Option<T>;
}

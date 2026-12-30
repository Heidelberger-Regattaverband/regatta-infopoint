use crate::error::DbError;
use crate::tiberius::TiberiusPool;
use crate::timekeeper::Timestamp;
use crate::timekeeper::timestamp::Split;
use ::chrono::DateTime;
use ::chrono::Utc;
use ::serde::Serialize;
use ::std::sync::Arc;

const PAGE_SIZE: usize = 50;

/// Database-only start/finish timestamp access for one regatta.
/// Reads return fresh pages and writes return database-confirmed timestamps.
/// Callers own their displayed rows; this service never retains race history.
pub struct TimeStrip {
    /// The ID of the regatta this time strip belongs to.
    regatta_id: i32,

    /// The shared connection pool used for loading and persisting timestamps.
    pool: Arc<TiberiusPool>,
}

impl TimeStrip {
    /// Create database access without loading or accumulating a snapshot.
    pub fn new(regatta_id: i32, pool: Arc<TiberiusPool>) -> Self {
        Self { regatta_id, pool }
    }

    /// Read a fresh, bounded database page with an exclusive timestamp cursor.
    pub async fn page(&self, before: Option<DateTime<Utc>>) -> Result<TimeStripPage, DbError> {
        let mut client = self.pool.get().await?;
        let timestamps = Timestamp::query_page(self.regatta_id, before, (PAGE_SIZE + 1) as i32, &mut client).await?;
        Ok(TimeStripPage::from_timestamps(timestamps))
    }

    /// Read every saved timestamp for the requested heat in this regatta, oldest first.
    /// # Arguments
    /// * `heat_nr` - The positive heat number to submit to Aquarius.
    /// # Returns
    /// All assigned timestamps, including those outside the displayed page.
    /// # Errors
    /// Returns an error for an invalid heat number or a failed database read.
    pub async fn heat_timestamps(&self, heat_nr: i16) -> Result<Vec<Timestamp>, DbError> {
        if heat_nr < 1 {
            return Err(DbError::Custom("Heat number must be positive".to_owned()));
        }
        let mut client = self.pool.get().await?;
        Timestamp::query_heat(self.regatta_id, heat_nr, &mut client).await
    }

    /// Persist a capture of the declared type; `None` samples the current UTC time.
    pub async fn persist_timestamp(&self, split: Split, time: Option<DateTime<Utc>>) -> Result<Timestamp, DbError> {
        let mut timestamp = Timestamp::from_time(time.unwrap_or_else(Utc::now), split);
        let mut client = self.pool.get().await?;
        timestamp.persist(self.regatta_id, &mut client).await?;
        Ok(timestamp)
    }

    /// Retry an original capture without duplicating or overwriting an existing row.
    pub async fn retry_persist(&self, time: DateTime<Utc>, split: Split) -> Result<Timestamp, DbError> {
        let mut client = self.pool.get().await?;
        Timestamp::retry_persist(time, split, self.regatta_id, &mut client).await
    }

    /// Update only the persisted heat assignment, preserving the current bib.
    pub async fn update_heat(&self, time: &DateTime<Utc>, heat_nr: i16) -> Result<Timestamp, DbError> {
        if heat_nr < 1 {
            return Err(DbError::Custom("Heat number must be positive".to_owned()));
        }
        let mut client = self.pool.get().await?;
        Timestamp::update_heat_by_time(self.regatta_id, *time, heat_nr, &mut client).await
    }

    /// Delete a persisted row by timestamp and regatta.
    pub async fn delete_persisted(&self, time: &DateTime<Utc>) -> Result<Timestamp, DbError> {
        let mut client = self.pool.get().await?;
        Timestamp::delete_by_time(self.regatta_id, *time, &mut client).await
    }

    /// Assign an entered bib only to a finish timestamp whose saved heat still matches.
    pub async fn set_bib(&self, time: &DateTime<Utc>, heat_nr: i16, bib: i16) -> Result<Timestamp, DbError> {
        if heat_nr < 1 {
            return Err(DbError::Custom("Select a heat before assigning a bib".to_owned()));
        }
        let mut candidate = Timestamp::from_time(*time, Split::Finish);
        candidate.set_bib(bib)?;
        let mut client = self.pool.get().await?;
        candidate.update_bib(self.regatta_id, heat_nr, &mut client).await
    }
}

/// A bounded database page. A cursor indicates another page; `None` marks the end.
#[derive(Debug, Serialize, ::ts_rs::TS)]
#[ts(export, export_to = "timekeeping/")]
pub struct TimeStripPage {
    pub time_stamps: Vec<Timestamp>,
    pub next_before: Option<DateTime<Utc>>,
}

impl TimeStripPage {
    fn from_timestamps(mut time_stamps: Vec<Timestamp>) -> Self {
        let next_before = if time_stamps.len() > PAGE_SIZE {
            Some(time_stamps[PAGE_SIZE - 1].time)
        } else {
            None
        };
        time_stamps.truncate(PAGE_SIZE);
        Self {
            time_stamps,
            next_before,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ::tiberius::ColumnType;
    use ::tiberius::IntoSql;
    use ::tiberius::Row;

    fn persisted_timestamp(seconds: i64, heat_nr: i16, bib: i16) -> Timestamp {
        let time = DateTime::from_timestamp(seconds, 100).unwrap();
        let row = Row::builder()
            .column("timestamp", ColumnType::Datetime2, time.naive_utc().into_sql())
            .column("splitNr", ColumnType::Int1, 0_u8.into_sql())
            .column("heatNr", ColumnType::Int2, heat_nr.into_sql())
            .column("bib", ColumnType::Int2, bib.into_sql())
            .build();
        Timestamp::from(&row)
    }

    #[test]
    fn pages_are_bounded_and_use_the_last_visible_timestamp_as_the_cursor() {
        for count in [0, 1, 50, 51] {
            let timestamps = (0..count)
                .rev()
                .map(|seconds| persisted_timestamp(seconds, 7, 256))
                .collect();
            let page = TimeStripPage::from_timestamps(timestamps);
            assert_eq!(page.time_stamps.len(), usize::try_from(count).unwrap().min(PAGE_SIZE));
            assert_eq!(page.next_before.is_some(), count > 50);
            assert!(page.time_stamps.iter().all(Timestamp::is_persisted));
            assert_eq!(
                page.next_before,
                if count > 50 {
                    page.time_stamps.last().map(|timestamp| timestamp.time)
                } else {
                    None
                }
            );
            assert!(::serde_json::to_value(&page).unwrap().get("has_more").is_none());
        }
    }
}

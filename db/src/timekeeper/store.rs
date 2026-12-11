use crate::error::DbError;
use crate::tiberius::TiberiusPool;
use crate::timekeeper::Split;
use crate::timekeeper::Timestamp;
use ::chrono::DateTime;
use ::chrono::Utc;
use ::serde::Serialize;
use ::std::sync::Arc;

const PAGE_SIZE: usize = 50;

/// A database-backed page, newest first. The extra query row determines whether
/// another page exists without requiring a total-count query.
#[derive(Debug, Serialize)]
pub struct TimeStripPage {
    pub time_stamps: Vec<Timestamp>,
    pub has_more: bool,
    pub next_before: Option<DateTime<Utc>>,
}

impl TimeStripPage {
    fn from_timestamps(mut time_stamps: Vec<Timestamp>) -> Self {
        let has_more = time_stamps.len() > PAGE_SIZE;
        time_stamps.truncate(PAGE_SIZE);
        let next_before = if has_more {
            time_stamps.last().map(|timestamp| timestamp.time)
        } else {
            None
        };
        Self {
            time_stamps,
            has_more,
            next_before,
        }
    }
}

/// Stateless timekeeping access for WebSocket clients. Unlike the terminal
/// timekeeper's TimeStrip snapshot, this does not accumulate two days of rows.
pub struct TimeStripStore {
    regatta_id: i32,
    pool: Arc<TiberiusPool>,
}

impl TimeStripStore {
    pub fn new(regatta_id: i32, pool: Arc<TiberiusPool>) -> Self {
        Self { regatta_id, pool }
    }

    pub async fn page(&self, before: Option<DateTime<Utc>>) -> Result<TimeStripPage, DbError> {
        let mut client = self.pool.get().await?;
        let timestamps = Timestamp::query_page(self.regatta_id, before, (PAGE_SIZE + 1) as i32, &mut client).await?;
        Ok(TimeStripPage::from_timestamps(timestamps))
    }

    pub async fn add_start(&self, time: Option<DateTime<Utc>>) -> Result<Timestamp, DbError> {
        self.add_timestamp(time, Split::Start).await
    }

    pub async fn add_finish(&self, time: Option<DateTime<Utc>>) -> Result<Timestamp, DbError> {
        self.add_timestamp(time, Split::Finish).await
    }

    async fn add_timestamp(&self, time: Option<DateTime<Utc>>, split: Split) -> Result<Timestamp, DbError> {
        let mut timestamp = Timestamp::from_time(time.unwrap_or_else(Utc::now), split);
        let mut client = self.pool.get().await?;
        timestamp.persist(self.regatta_id, &mut client).await?;
        Ok(timestamp)
    }

    pub async fn retry_timestamp(&self, time: DateTime<Utc>, split: Split) -> Result<Timestamp, DbError> {
        let mut client = self.pool.get().await?;
        Timestamp::retry_persist(time, split, self.regatta_id, &mut client).await
    }

    pub async fn set_heat_nr(&self, time: &DateTime<Utc>, heat_nr: i16) -> Result<Timestamp, DbError> {
        let mut client = self.pool.get().await?;
        Timestamp::update_heat_by_time(self.regatta_id, *time, heat_nr, &mut client).await
    }

    pub async fn delete(&self, time: &DateTime<Utc>) -> Result<Timestamp, DbError> {
        let mut client = self.pool.get().await?;
        Timestamp::delete_by_time(self.regatta_id, *time, &mut client).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_are_bounded_and_use_the_last_visible_timestamp_as_the_cursor() {
        for count in [0, 1, 50, 51] {
            let timestamps = (0..count)
                .rev()
                .map(|seconds| Timestamp::from_time(DateTime::from_timestamp(seconds, 100).unwrap(), Split::Start))
                .collect();
            let page = TimeStripPage::from_timestamps(timestamps);
            assert_eq!(page.time_stamps.len(), usize::try_from(count).unwrap().min(PAGE_SIZE));
            assert_eq!(page.has_more, count > 50);
            assert_eq!(
                page.next_before,
                if count > 50 {
                    page.time_stamps.last().map(|timestamp| timestamp.time)
                } else {
                    None
                }
            );
        }
    }
}

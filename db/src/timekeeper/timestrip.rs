use crate::error::DbError;
use crate::tiberius::TiberiusPool;
use crate::timekeeper::Timestamp;
use crate::timekeeper::timestamp::Split;
use ::chrono::DateTime;
use ::chrono::Utc;
use ::serde::Serialize;
use ::std::collections::VecDeque;
use ::std::collections::vec_deque;
use ::std::sync::Arc;
use ::std::time::Instant;
use ::tracing::info;

const PAGE_SIZE: usize = 50;

/// Start/finish timestamp access for one regatta. Immutable database operations
/// never populate the local snapshot, so WebSocket clients can share an empty
/// instance without retaining race history or adding a lock around the strip.
/// The terminal uses `load` and the mutable snapshot helpers instead. Loading
/// retrieves the 30 most recent persisted timestamps, newest first; new captures
/// are inserted at the front without re-sorting. Snapshot helpers change the
/// deque only after database confirmation. Errors leave it unchanged, although
/// an uncertain database write can still require reloading to reconcile.
pub struct TimeStrip {
    /// The ID of the regatta this time strip belongs to.
    regatta_id: i32,

    /// The loaded timestamps, with subsequent additions inserted at the front.
    time_stamps: VecDeque<Timestamp>,

    /// The shared connection pool used for loading and persisting timestamps.
    pool: Arc<TiberiusPool>,
}

impl TimeStrip {
    /// Create database access without loading or accumulating a snapshot.
    pub fn new(regatta_id: i32, pool: Arc<TiberiusPool>) -> Self {
        Self {
            regatta_id,
            time_stamps: VecDeque::new(),
            pool,
        }
    }

    /// Read a fresh, bounded database page with an exclusive timestamp cursor.
    pub async fn page(&self, before: Option<DateTime<Utc>>) -> Result<TimeStripPage, DbError> {
        let mut client = self.pool.get().await?;
        let timestamps = Timestamp::query_page(self.regatta_id, before, (PAGE_SIZE + 1) as i32, &mut client).await?;
        Ok(TimeStripPage::from_timestamps(timestamps))
    }

    /// Persist a start capture without changing the local snapshot.
    pub async fn persist_start(&self, time: Option<DateTime<Utc>>) -> Result<Timestamp, DbError> {
        self.persist_timestamp(Split::Start, time).await
    }

    /// Persist a finish capture without changing the local snapshot.
    pub async fn persist_finish(&self, time: Option<DateTime<Utc>>) -> Result<Timestamp, DbError> {
        self.persist_timestamp(Split::Finish, time).await
    }

    async fn persist_timestamp(&self, split: Split, time: Option<DateTime<Utc>>) -> Result<Timestamp, DbError> {
        let mut timestamp = Timestamp::from_time(time.unwrap_or_else(Utc::now), split);
        let mut client = self.pool.get().await?;
        timestamp.persist(self.regatta_id, &mut client).await?;
        Ok(timestamp)
    }

    /// Retry an original capture without populating the local snapshot.
    pub async fn retry_persist(&self, time: DateTime<Utc>, split: Split) -> Result<Timestamp, DbError> {
        let mut client = self.pool.get().await?;
        Timestamp::retry_persist(time, split, self.regatta_id, &mut client).await
    }

    /// Update only the persisted heat assignment, including rows outside the snapshot.
    pub async fn update_heat(&self, time: &DateTime<Utc>, heat_nr: i16) -> Result<Timestamp, DbError> {
        let mut client = self.pool.get().await?;
        Timestamp::update_heat_by_time(self.regatta_id, *time, heat_nr, &mut client).await
    }

    /// Delete a persisted row by timestamp and regatta without changing the snapshot.
    pub async fn delete_persisted(&self, time: &DateTime<Utc>) -> Result<Timestamp, DbError> {
        let mut client = self.pool.get().await?;
        Timestamp::delete_by_time(self.regatta_id, *time, &mut client).await
    }

    /// Loads timestamps for the explicitly selected regatta and uses it for new timestamps.
    /// # Arguments
    /// * `regatta_id` - The selected regatta ID; the active regatta is not resolved here.
    /// * `pool` - The shared database connection pool retained for subsequent writes.
    /// # Returns
    /// A strip containing up to 30 timestamps in descending timestamp order.
    /// Returns an empty strip if no matching timestamps exist; this does not
    /// verify that the regatta itself exists.
    /// # Errors
    /// Returns a [`DbError`] if connection acquisition or the timestamp query fails.
    /// # Panics
    /// Panics if row decoding encounters a missing, NULL, or incorrectly typed
    /// required column.
    pub async fn load(regatta_id: i32, pool: Arc<TiberiusPool>) -> Result<Self, DbError> {
        let start = Instant::now();
        let time_stamps = {
            let mut client = pool.get().await?;
            Timestamp::query_all_for_regatta(regatta_id, None, None, &mut client).await?
        };
        let mut time_strip = Self::new(regatta_id, pool);
        time_strip.time_stamps = VecDeque::from(time_stamps);
        info!(regatta_id, elapsed = ?start.elapsed(), "Loaded time strip:");
        Ok(time_strip)
    }

    /// Adds a start timestamp at the front of the strip and persists it.
    /// # Arguments
    /// * `time` - The UTC start time, or `None` to sample [`Utc::now`] when processed.
    /// # Returns
    /// A clone of the newly added, persisted [`Timestamp`] with [`Split::Start`].
    /// # Errors
    /// Returns a [`DbError`] if connection acquisition or insertion fails. The
    /// local snapshot is left unchanged.
    pub async fn add_start(&mut self, time: Option<DateTime<Utc>>) -> Result<Timestamp, DbError> {
        self.add_timestamp(Split::Start, time).await
    }

    /// Adds a finish timestamp at the front of the strip and persists it.
    /// # Arguments
    /// * `time` - The UTC finish time, or `None` to sample [`Utc::now`] when processed.
    /// # Returns
    /// A clone of the newly added, persisted [`Timestamp`] with [`Split::Finish`].
    /// # Errors
    /// Returns a [`DbError`] if connection acquisition or insertion fails. The
    /// local snapshot is left unchanged.
    pub async fn add_finish(&mut self, time: Option<DateTime<Utc>>) -> Result<Timestamp, DbError> {
        self.add_timestamp(Split::Finish, time).await
    }

    /// Persists a capture, then adds it to the local snapshot.
    /// # Arguments
    /// * `split` - Whether the timestamp records a start or finish.
    /// * `time` - The UTC event time, or `None` to use [`Utc::now`].
    /// # Returns
    /// A clone of the newly persisted timestamp.
    /// # Errors
    /// Returns a [`DbError`] if connection acquisition or insertion fails.
    /// The local snapshot is left unchanged on failure.
    async fn add_timestamp(&mut self, split: Split, time: Option<DateTime<Utc>>) -> Result<Timestamp, DbError> {
        let timestamp = self.persist_timestamp(split, time).await?;
        Self::remember_snapshot(&mut self.time_stamps, &timestamp);
        Ok(timestamp)
    }

    /// Manually retries an original capture, returning the persisted row even
    /// when its acknowledgement was previously lost. Existing assignments are
    /// preserved. A conflicting regatta/split returns an error, not an overwrite.
    /// The local snapshot is changed only after database confirmation.
    pub async fn retry_timestamp(&mut self, time: DateTime<Utc>, split: Split) -> Result<Timestamp, DbError> {
        let timestamp = self.retry_persist(time, split).await?;
        Self::remember_snapshot(&mut self.time_stamps, &timestamp);
        Ok(timestamp)
    }

    /// Assigns a heat number to a local timestamp and persists its assignments.
    /// The timestamp is identified by its time, not object identity. The database
    /// update changes only the heat number, preserving the current bib; it does not
    /// validate whether the selected heat is open or belongs to this regatta.
    /// # Arguments
    /// * `timestamp` - The timestamp whose time identifies the database row.
    /// * `heat_nr` - The heat number to assign.
    /// # Returns
    /// A clone of the updated, persisted timestamp.
    /// # Errors
    /// Returns [`DbError::NotFound`] if no matching database row is updated.
    /// Connection and SQL errors are propagated without changing the snapshot.
    pub async fn set_heat_nr(&mut self, timestamp: &Timestamp, heat_nr: i16) -> Result<Timestamp, DbError> {
        let timestamp = self.update_heat(&timestamp.time, heat_nr).await?;
        Self::remember_snapshot(&mut self.time_stamps, &timestamp);
        Ok(timestamp)
    }

    /// Assigns a bib to a local timestamp and persists its assignments.
    /// The timestamp is identified by its time, not object identity. The database
    /// update changes only the bib, preserving the current heat number; it does not
    /// validate whether the bib belongs to the assigned heat.
    /// # Arguments
    /// * `timestamp` - The timestamp whose time identifies the database row.
    /// * `bib` - The bib number to assign (0–32767).
    /// # Returns
    /// A clone of the updated, persisted timestamp.
    /// # Errors
    /// Returns [`DbError::Custom`] for negative bibs, or [`DbError::NotFound`] if
    /// no matching database row is updated. Connection and SQL errors are
    /// propagated without changing the snapshot.
    /// Negative bibs are rejected without changing the local assignment.
    pub async fn set_bib(&mut self, timestamp: &Timestamp, bib: i16) -> Result<Timestamp, DbError> {
        let mut candidate = timestamp.clone();
        candidate.set_bib(bib)?;
        let mut client = self.pool.get().await?;
        let timestamp = candidate.update_bib(self.regatta_id, &mut client).await?;
        Self::remember_snapshot(&mut self.time_stamps, &timestamp);
        Ok(timestamp)
    }

    /// Deletes the row for this regatta, then removes it from the local snapshot.
    /// # Arguments
    /// * `time` - The exact UTC time used to identify the timestamp.
    /// # Returns
    /// The timestamp removed from the local snapshot.
    /// # Errors
    /// Returns [`DbError::NotFound`] if no matching database row is deleted.
    /// Connection and SQL errors are propagated without changing the snapshot.
    pub async fn delete(&mut self, time: &DateTime<Utc>) -> Result<Timestamp, DbError> {
        let timestamp = self.delete_persisted(time).await?;
        self.time_stamps.retain(|entry| entry.time != *time);
        Ok(timestamp)
    }

    /// Returns a borrowed iterator over the timestamps in stored order.
    /// # Returns
    /// An iterator from the front to the back of the local snapshot, without
    /// querying the database.
    pub fn iter(&self) -> vec_deque::Iter<'_, Timestamp> {
        self.time_stamps.iter()
    }

    /// Returns the number of timestamps in the local snapshot.
    /// This is not the total number of persisted timestamps for the regatta.
    pub fn len(&self) -> usize {
        self.time_stamps.len()
    }

    /// Returns `true` if the local snapshot contains no timestamps.
    pub fn is_empty(&self) -> bool {
        self.time_stamps.is_empty()
    }

    /// Returns a borrowed timestamp at a zero-based index in stored order.
    /// # Arguments
    /// * `index` - The index in the local snapshot; zero identifies the front entry.
    /// # Returns
    /// The timestamp at `index`, or `None` if the index is out of bounds.
    pub fn get(&self, index: usize) -> Option<&Timestamp> {
        self.time_stamps.get(index)
    }

    /// Finds the first local timestamp with exactly the given time.
    /// # Arguments
    /// * `time` - The UTC time to match.
    /// # Returns
    /// A borrowed matching timestamp, or `None` if no local entry matches.
    pub fn get_by_time(&self, time: &DateTime<Utc>) -> Option<&Timestamp> {
        self.time_stamps.iter().find(|timestamp| timestamp.time == *time)
    }

    /// Returns an owned vector of timestamp clones in stored order.
    /// Changing the returned vector does not change this strip. No database
    /// query is performed.
    pub fn to_vec(&self) -> Vec<Timestamp> {
        self.time_stamps.clone().into()
    }

    fn remember_snapshot(time_stamps: &mut VecDeque<Timestamp>, timestamp: &Timestamp) {
        if let Some(existing) = time_stamps.iter_mut().find(|entry| entry.time == timestamp.time) {
            *existing = timestamp.clone();
        } else {
            time_stamps.push_front(timestamp.clone());
        }
    }
}

/// A bounded database page. A cursor indicates another page; `None` marks the end.
#[derive(Debug, Serialize)]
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

    #[test]
    fn snapshot_updates_replace_exact_keys_and_preserve_stored_order_and_fresh_fields() {
        let newer = persisted_timestamp(2, 7, 255);
        let older = persisted_timestamp(1, 7, 256);
        let mut snapshot = VecDeque::from([newer.clone(), older.clone()]);
        let updated = persisted_timestamp(1, 12, 512);
        TimeStrip::remember_snapshot(&mut snapshot, &updated);
        assert_eq!(snapshot.len(), 2);
        assert_eq!(snapshot[0].time, newer.time);
        assert_eq!(snapshot[1].time, older.time);
        assert_eq!(snapshot[1].heat_nr(), Some(12));
        assert_eq!(snapshot[1].bib(), Some(512));
        assert!(snapshot[1].is_persisted());
        assert_eq!(older.heat_nr(), Some(7));
        assert_eq!(older.bib(), Some(256));
    }

    #[test]
    fn snapshot_insertions_keep_an_owned_copy_and_do_not_reorder_backdated_captures() {
        let mut snapshot = VecDeque::from([persisted_timestamp(2, 7, 256)]);
        let mut backdated = persisted_timestamp(1, 12, 512);
        TimeStrip::remember_snapshot(&mut snapshot, &backdated);
        backdated.set_bib(1024).unwrap();
        assert_eq!(snapshot.len(), 2);
        assert_eq!(snapshot[0].time, backdated.time);
        assert_eq!(snapshot[0].bib(), Some(512));
        assert!(snapshot[0].is_persisted());
        assert!(snapshot[1].time > snapshot[0].time);
    }
}

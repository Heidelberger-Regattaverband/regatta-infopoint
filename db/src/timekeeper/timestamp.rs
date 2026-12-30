use crate::error::DbError;
use crate::tiberius::RowColumn;
use crate::tiberius::TiberiusClient;
use crate::tiberius::TryRowColumn;
use crate::tiberius::get_entities;
use crate::tiberius::get_entity;
use crate::tiberius::try_get_entity;
use ::chrono::DateTime;
use ::chrono::Utc;
use ::serde::Deserialize;
use ::serde::Serialize;
use ::strum_macros::Display;
use ::tiberius::Query;
use ::tiberius::Row;
use ::utoipa::ToSchema;

const TIMESTAMP: &str = "timestamp";
const EVENT_ID: &str = "eventId";
const SPLIT_NR: &str = "splitNr";
const HEAT_NR: &str = "heatNr";
const BIB: &str = "bib";

/// A time stamp of an event, such as a start or finish time stamp in a race.
#[derive(Debug, Clone, Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export, export_to = "timekeeping/")]
pub struct Timestamp {
    /// The time of the event.
    pub time: DateTime<Utc>,

    /// The split of the time stamp. Either start or finish.
    split: Split,

    /// The optional heat number.
    heat_nr: Option<i16>,

    /// The optional bib number in the non-negative SMALLINT range (0–32767).
    #[schema(minimum = 0, maximum = 32767)]
    bib: Option<i16>,

    /// Whether the time stamp is persisted in DB or not.
    persisted: bool,
}

impl Timestamp {
    /// Create an unconfirmed capture, retaining its original time and split for explicit retry.
    /// Arguments:
    /// * `time` - The time of the event.
    /// * `split` - The split of the time stamp (start or finish).
    pub fn from_time(time: DateTime<Utc>, split: Split) -> Timestamp {
        Timestamp {
            time,
            split,
            heat_nr: None,
            bib: None,
            persisted: false,
        }
    }

    /// Get the split of the time stamp.
    /// # Returns:
    /// * A reference to the split (start or finish).
    pub fn split(&self) -> &Split {
        &self.split
    }

    /// Check if the time stamp is persisted in the database.
    /// # Returns:
    /// * `true` if the time stamp is persisted.
    /// * `false` otherwise.
    pub fn is_persisted(&self) -> bool {
        self.persisted
    }

    /// Get the heat number of the time stamp, if available.
    /// # Returns:
    /// * `Some(i16)` if the heat number is set.
    /// * `None` otherwise.
    pub fn heat_nr(&self) -> Option<i16> {
        self.heat_nr
    }

    /// Set the bib number of the time stamp.
    /// # Arguments:
    /// * `bib` - The bib number to assign (must be non-negative).
    /// # Returns:
    /// * `Ok(())` if the bib number was successfully set.
    /// * `Err(DbError)` if the bib number is invalid.
    pub(crate) fn set_bib(&mut self, bib: i16) -> Result<(), DbError> {
        if bib < 0 {
            return Err(DbError::Custom("Bib must be non-negative".to_owned()));
        }
        self.bib = Some(bib);
        self.persisted = false;
        Ok(())
    }

    /// Get the bib number of the time stamp, if available.
    /// # Returns:
    /// * `Some(i16)` if the bib number is set.
    /// * `None` otherwise.
    pub fn bib(&self) -> Option<i16> {
        self.bib
    }

    pub(crate) async fn query_page(
        regatta_id: i32,
        before: Option<DateTime<Utc>>,
        limit: i32,
        client: &mut TiberiusClient,
    ) -> Result<Vec<Timestamp>, DbError> {
        let mut query = Query::new(Self::page_statement(before.is_some()));
        query.bind(regatta_id);
        query.bind(limit);
        if let Some(before) = before {
            query.bind(before);
        }
        get_entities(query.query(client).await?).await
    }

    fn page_statement(has_cursor: bool) -> String {
        let cursor = if has_cursor {
            format!(" AND {TIMESTAMP} < @P3")
        } else {
            String::new()
        };
        format!(
            "SELECT TOP (@P2) {TIMESTAMP}, {SPLIT_NR}, {HEAT_NR}, {BIB} FROM HRV_Timestamp \
             WHERE {EVENT_ID} = @P1{cursor} ORDER BY {TIMESTAMP} DESC"
        )
    }

    /// Read all saved timestamps for one heat, scoped to its regatta and ordered by time.
    /// # Arguments
    /// * `regatta_id` - The regatta owning the heat and timestamps.
    /// * `heat_nr` - The heat number whose assigned timestamps are requested.
    /// * `client` - The SQL connection used for this read.
    /// # Returns
    /// All matching database-confirmed timestamps, oldest first.
    /// # Errors
    /// Returns an error when the database query or row retrieval fails.
    pub(crate) async fn query_heat(
        regatta_id: i32,
        heat_nr: i16,
        client: &mut TiberiusClient,
    ) -> Result<Vec<Timestamp>, DbError> {
        let sql = format!(
            "SELECT {TIMESTAMP}, {SPLIT_NR}, {HEAT_NR}, {BIB} FROM HRV_Timestamp \
             WHERE {EVENT_ID} = @P1 AND {HEAT_NR} = @P2 \
               AND EXISTS (SELECT 1 FROM Comp c WHERE c.Comp_Event_ID_FK = @P1 AND c.Comp_Number = @P2) \
             ORDER BY {TIMESTAMP} ASC"
        );
        let mut query = Query::new(sql);
        query.bind(regatta_id);
        query.bind(heat_nr);
        get_entities(query.query(client).await?).await
    }

    pub(crate) async fn update_heat_by_time(
        regatta_id: i32,
        time: DateTime<Utc>,
        heat_nr: i16,
        client: &mut TiberiusClient,
    ) -> Result<Timestamp, DbError> {
        let update_sql = format!(
            "UPDATE HRV_Timestamp SET {HEAT_NR} = @P3 \
              OUTPUT INSERTED.{TIMESTAMP}, INSERTED.{SPLIT_NR}, INSERTED.{HEAT_NR}, INSERTED.{BIB} \
              WHERE {TIMESTAMP} = @P1 AND {EVENT_ID} = @P2 \
                AND EXISTS (SELECT 1 FROM Comp c WHERE c.Comp_Event_ID_FK = @P2 AND c.Comp_Number = @P3)"
        );
        let mut query = Query::new(update_sql);
        query.bind(time);
        query.bind(regatta_id);
        query.bind(heat_nr);
        get_entity(query.query(client).await?).await
    }

    pub(crate) async fn delete_by_time(
        regatta_id: i32,
        time: DateTime<Utc>,
        client: &mut TiberiusClient,
    ) -> Result<Timestamp, DbError> {
        let delete_sql = format!(
            "DELETE FROM HRV_Timestamp \
             OUTPUT DELETED.{TIMESTAMP}, DELETED.{SPLIT_NR}, DELETED.{HEAT_NR}, DELETED.{BIB} \
             WHERE {TIMESTAMP} = @P1 AND {EVENT_ID} = @P2"
        );
        let mut query = Query::new(delete_sql);
        query.bind(time);
        query.bind(regatta_id);
        get_entity(query.query(client).await?).await
    }

    pub(crate) async fn persist(&mut self, regatta_id: i32, client: &mut TiberiusClient) -> Result<(), DbError> {
        if !self.persisted {
            let mut query = Query::new(format!(
                "INSERT INTO HRV_Timestamp ({TIMESTAMP}, {EVENT_ID}, {SPLIT_NR}, {HEAT_NR}, {BIB}) VALUES (@P1, @P2, @P3, @P4, @P5)"
            ));
            query.bind(self.time);
            query.bind(regatta_id);
            query.bind(u8::from(&self.split));
            query.bind(self.heat_nr);
            query.bind(self.bib);

            query.execute(client).await?;
            self.persisted = true;
        }
        Ok(())
    }

    /// Inserts a missing capture or returns its already-persisted row without
    /// changing heat/bib assignments. The primary key is the timestamp alone;
    /// an existing row must also match the requested regatta and split.
    pub(crate) async fn retry_persist(
        time: DateTime<Utc>,
        split: Split,
        regatta_id: i32,
        client: &mut TiberiusClient,
    ) -> Result<Timestamp, DbError> {
        // The guarded INSERT is one atomic statement. HOLDLOCK protects the
        // primary-key range until it completes, including concurrent retries.
        let insert_sql = format!(
            "INSERT INTO HRV_Timestamp ({TIMESTAMP}, {EVENT_ID}, {SPLIT_NR}, {HEAT_NR}, {BIB}) \
             SELECT @P1, @P2, @P3, NULL, NULL \
             WHERE NOT EXISTS (SELECT 1 FROM HRV_Timestamp WITH (UPDLOCK, HOLDLOCK) WHERE {TIMESTAMP} = @P1); \
             SELECT {TIMESTAMP}, {SPLIT_NR}, {HEAT_NR}, {BIB} FROM HRV_Timestamp \
             WHERE {TIMESTAMP} = @P1 AND {EVENT_ID} = @P2 AND {SPLIT_NR} = @P3"
        );
        let mut query = Query::new(insert_sql);
        query.bind(time);
        query.bind(regatta_id);
        query.bind(u8::from(&split));
        try_get_entity(query.query(client).await?)
            .await?
            .ok_or_else(|| DbError::Custom("Timestamp could not be confirmed for this regatta and split".to_owned()))
    }

    pub(crate) async fn update_bib(
        &self,
        regatta_id: i32,
        heat_nr: i16,
        client: &mut TiberiusClient,
    ) -> Result<Timestamp, DbError> {
        let update_sql = format!(
            "UPDATE HRV_Timestamp SET {BIB} = @P4 \
              OUTPUT INSERTED.{TIMESTAMP}, INSERTED.{SPLIT_NR}, INSERTED.{HEAT_NR}, INSERTED.{BIB} \
              WHERE {TIMESTAMP} = @P1 AND {EVENT_ID} = @P2 \
                AND {SPLIT_NR} = {SPLIT_FINISH} AND {HEAT_NR} = @P3"
        );
        let mut query = Query::new(update_sql);
        query.bind(self.time);
        query.bind(regatta_id);
        query.bind(heat_nr);
        query.bind(self.bib);
        get_entity(query.query(client).await?).await
    }
}

impl From<&Row> for Timestamp {
    fn from(row: &Row) -> Self {
        let split_nr: u8 = row.get_column(SPLIT_NR);
        // Aquarius uses TINYINT here; normalize it to the API's i16 without losing SMALLINT support.
        let bib = row
            .try_get::<u8, _>(BIB)
            .ok()
            .flatten()
            .map(i16::from)
            .or_else(|| row.try_get_column(BIB));
        Timestamp {
            time: row.get_column(TIMESTAMP),
            split: Split::from(split_nr),
            heat_nr: row.try_get_column(HEAT_NR),
            bib,
            persisted: true,
        }
    }
}

const SPLIT_START: u8 = 0;
const SPLIT_FINISH: u8 = 64;

/// The type of a time stamp.
#[derive(Debug, Clone, PartialEq, Eq, Display, Deserialize, Serialize, ToSchema, ::ts_rs::TS)]
#[ts(export, export_to = "timekeeping/")]
pub enum Split {
    /// A start time stamp.
    #[strum(to_string = "Start")]
    Start,

    /// A finish time stamp.
    #[strum(to_string = "Ziel")]
    Finish,
}

impl From<u8> for Split {
    fn from(value: u8) -> Self {
        match value {
            SPLIT_START => Self::Start,
            SPLIT_FINISH => Self::Finish,
            _ => Self::Start,
        }
    }
}

impl From<&Split> for u8 {
    fn from(split: &Split) -> Self {
        match split {
            Split::Start => SPLIT_START,
            Split::Finish => SPLIT_FINISH,
        }
    }
}

impl From<&Split> for String {
    fn from(split: &Split) -> Self {
        split.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ::futures::stream;
    use ::serde_json::json;
    use ::tiberius::ColumnData;
    use ::tiberius::ColumnType;
    use ::tiberius::IntoSql;
    use ::tiberius::QueryItem;
    use ::utoipa::PartialSchema;

    fn timestamp_row(bib: Option<i16>) -> Row {
        let time = DateTime::from_timestamp(0, 0).unwrap();
        Row::builder()
            .column(TIMESTAMP, ColumnType::Datetime2, time.naive_utc().into_sql())
            .column(SPLIT_NR, ColumnType::Int1, SPLIT_START.into_sql())
            .column(HEAT_NR, ColumnType::Int2, 10_i16.into_sql())
            .column(BIB, ColumnType::Int2, ColumnData::I16(bib))
            .build()
    }

    #[test]
    fn smallint_bibs_decode_and_serialize_without_truncation() {
        for bib in [0, 255, 256, i16::MAX] {
            let timestamp = Timestamp::from(&timestamp_row(Some(bib)));
            assert_eq!(timestamp.bib(), Some(bib));
            assert!(timestamp.is_persisted());
            assert_eq!(::serde_json::to_value(timestamp).unwrap()[BIB], json!(bib));
        }
    }

    #[test]
    fn tinyint_bibs_decode_and_serialize_without_disappearing() {
        for bib in [None, Some(0_u8), Some(12), Some(u8::MAX)] {
            let time = DateTime::from_timestamp(0, 0).unwrap();
            let row = Row::builder()
                .column(TIMESTAMP, ColumnType::Datetime2, time.naive_utc().into_sql())
                .column(SPLIT_NR, ColumnType::Int1, SPLIT_FINISH.into_sql())
                .column(HEAT_NR, ColumnType::Int2, 10_i16.into_sql())
                .column(BIB, ColumnType::Int1, ColumnData::U8(bib))
                .build();
            let timestamp = Timestamp::from(&row);
            assert_eq!(timestamp.bib(), bib.map(i16::from));
            assert_eq!(::serde_json::to_value(timestamp).unwrap()[BIB], json!(bib));
        }
    }

    #[test]
    fn null_bib_stays_null_in_the_timestamp_payload() {
        let timestamp = Timestamp::from(&timestamp_row(None));
        assert_eq!(timestamp.bib(), None);
        assert!(::serde_json::to_value(timestamp).unwrap()[BIB].is_null());
    }

    #[test]
    fn assigned_bibs_use_smallint_bindings_and_require_persistence() {
        for bib in [0, 255, 256, i16::MAX] {
            let mut timestamp = Timestamp::from(&timestamp_row(Some(0)));
            timestamp.set_bib(bib).unwrap();
            assert_eq!(timestamp.bib(), Some(bib));
            assert!(!timestamp.is_persisted());
            assert_eq!(timestamp.bib().into_sql(), ColumnData::I16(Some(bib)));
        }
    }

    #[test]
    fn negative_bibs_are_rejected_without_mutating_the_timestamp() {
        let mut timestamp = Timestamp::from(&timestamp_row(Some(256)));
        for bib in [-1, i16::MIN] {
            assert!(timestamp.set_bib(bib).is_err());
            assert_eq!(timestamp.bib(), Some(256));
            assert!(timestamp.is_persisted());
        }
    }

    #[test]
    fn timestamp_schema_exposes_non_negative_smallint_bib_bounds() {
        let schema = ::serde_json::to_value(<Timestamp as PartialSchema>::schema()).unwrap();
        let bib = &schema["properties"][BIB];
        assert_eq!(bib["minimum"].as_f64(), Some(0.0));
        assert_eq!(bib["maximum"].as_f64(), Some(f64::from(i16::MAX)));
    }

    #[test]
    fn page_queries_use_an_exclusive_indexable_cursor_without_offsets() {
        for has_cursor in [false, true] {
            let sql = Timestamp::page_statement(has_cursor);
            assert!(sql.contains("SELECT TOP (@P2)"));
            assert!(sql.contains("WHERE eventId = @P1"));
            assert!(sql.ends_with("ORDER BY timestamp DESC"));
            assert_eq!(sql.contains("AND timestamp < @P3"), has_cursor);
            assert!(!sql.contains("OFFSET"));
        }
    }

    #[tokio::test]
    async fn typed_reads_preserve_submillisecond_precision_and_bib_types() {
        let first = DateTime::<Utc>::from_timestamp(1_700_000_000, 123_456_700).unwrap();
        let second = first + ::chrono::Duration::nanoseconds(100);
        let response = stream::iter(
            [
                (first, ColumnType::Int1, ColumnData::U8(Some(255))),
                (second, ColumnType::Int2, ColumnData::I16(Some(i16::MAX))),
            ]
            .map(|(time, bib_type, bib)| {
                Ok(QueryItem::Row(
                    Row::builder()
                        .column(TIMESTAMP, ColumnType::Datetime2, time.naive_utc().into_sql())
                        .column(SPLIT_NR, ColumnType::Int1, SPLIT_FINISH.into_sql())
                        .column(HEAT_NR, ColumnType::Int2, ColumnData::I16(None))
                        .column(BIB, bib_type, bib)
                        .build(),
                ))
            }),
        );
        let timestamps: Vec<Timestamp> = get_entities(response).await.unwrap();
        assert_eq!(timestamps.len(), 2);
        assert_eq!(timestamps[0].time, first);
        assert_eq!(timestamps[1].time, second);
        assert_eq!(timestamps[0].bib(), Some(255));
        assert_eq!(timestamps[1].bib(), Some(i16::MAX));
        assert!(timestamps.iter().all(|timestamp| {
            timestamp.is_persisted() && timestamp.split() == &Split::Finish && timestamp.heat_nr().is_none()
        }));
        for timestamp in timestamps {
            let payload = ::serde_json::to_value(&timestamp).unwrap();
            let serialized = DateTime::parse_from_rfc3339(payload["time"].as_str().unwrap()).unwrap();
            assert_eq!(serialized.with_timezone(&Utc), timestamp.time);
        }
    }
}

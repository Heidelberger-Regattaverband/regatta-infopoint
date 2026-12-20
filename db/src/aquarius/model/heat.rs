use super::AgeClass;
use super::BoatClass;
use super::HeatEntry;
use super::Race;
use super::Referee;
use super::TryToEntity;
use super::age_class::AC_ID;
use super::boat_class::BC_ID;
use super::get_row;
use super::get_rows;
use super::race::ID as RACE_ID;
use crate::error::DbError;
use crate::tiberius::RowColumn;
use crate::tiberius::TiberiusPool;
use crate::tiberius::TryRowColumn;
use ::chrono::DateTime;
use ::chrono::Utc;
use ::futures::future::join;
use ::serde::Serialize;
use ::std::collections::HashMap;
use ::tiberius::Query;
use ::tiberius::Row;
use ::utoipa::ToSchema;

pub(super) const HEAT_ID: &str = "Comp_ID";
const NUMBER: &str = "Comp_Number";
pub(super) const HEAT_ROUND_CODE: &str = "Comp_RoundCode";
const LABEL: &str = "Comp_Label";
const GROUP_VALUE: &str = "Comp_GroupValue";
pub(super) const HEAT_STATE: &str = "Comp_State";
pub(super) const HEAT_CANCELLED: &str = "Comp_Cancelled";
pub(super) const HEAT_DATE_TIME: &str = "Comp_DateTime";
pub(super) const HEAT_ROUND: &str = "Comp_Round";
const CE_ENTRY_ID_FK: &str = "CE_Entry_ID_FK";

#[derive(Debug, Serialize, Clone, ToSchema, ::ts_rs::TS)]
#[ts(export, export_to = "rest/")]
#[serde(rename_all = "camelCase")]
pub struct Heat {
    /// The unique identifier of this heat.
    pub id: i32,

    /// The sequential number of the heat.
    number: i16,

    /// The race the heat belongs to.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schema(no_recursion)]
    race: Option<Race>,

    /// The round code of the heat. Known values are: "R" - main race, "A" - division, "V" - Vorlauf
    round_code: String,

    /// An optional division label, e.g. "1" or "2"
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    label: Option<String>,

    group_value: i16,

    /// The state of the heat. Known values are:
    /// 0 - scheduled, 1 - seeded, 2 - started, 3 - ???, 4 - official, 5 - finished, 6 - photo finish
    state: u8,

    /// Indicates whether or not the heat has been canceled.
    cancelled: bool,

    /// The umpires of this heat.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<Referee>>", optional)]
    referees: Vec<Referee>,

    /// The date and time of the heat.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    date_time: Option<DateTime<Utc>>,

    /// The entries assigned to this heat.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub(crate) entries: Option<Vec<HeatEntry>>,

    /// The round of this heat: 64 - final, 4 - Vorlauf
    pub(crate) round: i16,
}

impl Heat {
    pub(crate) fn select_columns(alias: &str) -> String {
        format!(
            "{alias}.{HEAT_ID}, {alias}.{NUMBER}, {alias}.{HEAT_ROUND_CODE}, {alias}.{LABEL}, {alias}.{GROUP_VALUE}, \
            {alias}.{HEAT_STATE}, {alias}.{HEAT_CANCELLED}, {alias}.{HEAT_DATE_TIME}, {alias}.{HEAT_ROUND}"
        )
    }

    pub async fn query_heats_ready_to_start(regatta_id: i32, pool: &TiberiusPool) -> Result<Vec<Self>, DbError> {
        let sql = format!(
            "SELECT {0} FROM Comp c
            WHERE c.Comp_Event_ID_FK = @P1 AND c.{HEAT_STATE} = 1
            ORDER BY c.{NUMBER} ASC",
            Heat::select_columns("c")
        );

        let mut query = Query::new(sql);
        query.bind(regatta_id);

        let mut client = pool.get().await?;
        let heats = get_rows(query.query(&mut client).await?).await?;
        Ok(heats.into_iter().map(|row| Heat::from(&row)).collect())
    }

    pub async fn query_heats_started(regatta_id: i32, pool: &TiberiusPool) -> Result<Vec<Self>, DbError> {
        let sql = format!(
            "SELECT {0} FROM Comp c
            WHERE c.Comp_Event_ID_FK = @P1 AND c.{HEAT_STATE} = 2
            ORDER BY c.{NUMBER} ASC",
            Heat::select_columns("c")
        );

        let mut query = Query::new(sql);
        query.bind(regatta_id);

        let mut client = pool.get().await?;
        let heats = get_rows(query.query(&mut client).await?).await?;
        Ok(heats.into_iter().map(|row| Heat::from(&row)).collect())
    }

    /// Query all heats of a regatta. The heats are ordered by their date and time.
    ///
    /// # Arguments
    /// * `regatta_id` - The regatta identifier
    /// * `pool` - The database connection pool
    /// # Returns
    /// A list of heats
    pub async fn query_heats_of_regatta(regatta_id: i32, pool: &TiberiusPool) -> Result<Vec<Self>, DbError> {
        let sql = format!(
            "SELECT {0}, {1}, {2}, {3} FROM Comp c
            JOIN Offer     o ON o.{RACE_ID}             = c.Comp_Race_ID_FK
            JOIN AgeClass  a ON o.Offer_AgeClass_ID_FK  = a.{AC_ID}
            JOIN BoatClass b ON o.Offer_BoatClass_ID_FK = b.{BC_ID}
            WHERE c.Comp_Event_ID_FK = @P1 AND c.{HEAT_DATE_TIME} IS NOT NULL
            ORDER BY c.{HEAT_DATE_TIME} ASC",
            Heat::select_columns("c"),
            AgeClass::select_minimal_columns("a"),
            BoatClass::select_columns("b"),
            Race::select_columns("o")
        );

        let mut query = Query::new(sql);
        query.bind(regatta_id);

        let mut client = pool.get().await?;
        let heats = get_rows(query.query(&mut client).await?).await?;
        Ok(heats.into_iter().map(|row| Heat::from(&row)).collect())
    }

    /// Query all heats of a race. The heats are ordered by their number.
    ///
    /// # Arguments
    /// * `race_id` - The race identifier
    /// * `pool` - The database connection pool
    /// # Returns
    /// A list of heats
    pub async fn query_heats_of_race(race_id: i32, pool: &TiberiusPool) -> Result<Vec<Self>, DbError> {
        let sql = format!(
            "SELECT {0} FROM Comp c
            WHERE c.Comp_Race_ID_FK = @P1 AND c.{HEAT_DATE_TIME} IS NOT NULL
            ORDER BY c.{NUMBER} ASC",
            Heat::select_columns("c")
        );
        let mut query = Query::new(sql);
        query.bind(race_id);

        let mut client = pool.get().await?;
        let heats = get_rows(query.query(&mut client).await?).await?;
        Ok(heats.into_iter().map(|row| Heat::from(&row)).collect())
    }

    pub(crate) async fn query_heats_for_entries(
        entry_ids: &[i32],
        pool: &TiberiusPool,
    ) -> Result<HashMap<i32, Vec<Self>>, DbError> {
        if entry_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let placeholders: String = (1..=entry_ids.len())
            .map(|i| format!("@P{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT ce.{CE_ENTRY_ID_FK}, {0} FROM Comp c
            JOIN CompEntries ce ON c.{HEAT_ID} = ce.CE_Comp_ID_FK
            WHERE ce.{CE_ENTRY_ID_FK} IN ({placeholders})
            ORDER BY ce.{CE_ENTRY_ID_FK}, c.{HEAT_ROUND} ASC",
            Heat::select_columns("c")
        );
        let mut query = Query::new(sql);
        for &id in entry_ids {
            query.bind(id);
        }
        let mut client = pool.get().await?;
        let rows = get_rows(query.query(&mut client).await?).await?;
        let mut map: HashMap<i32, Vec<Heat>> = HashMap::new();
        for row in &rows {
            let entry_id: i32 = row.get_column(CE_ENTRY_ID_FK);
            map.entry(entry_id).or_default().push(Heat::from(row));
        }
        Ok(map)
    }

    /// Query a single heat.
    /// # Arguments
    /// * `heat_id` - The heat identifier
    /// * `pool` - The database connection pool
    /// # Returns
    /// The heat with the given identifier
    pub async fn query_single(heat_id: i32, pool: &TiberiusPool) -> Result<Self, DbError> {
        let sql = format!(
            "SELECT {0}, {1}, {2}, {3} FROM Comp c
            JOIN Offer o     ON o.{RACE_ID}             = c.Comp_Race_ID_FK
            JOIN AgeClass a  ON o.Offer_AgeClass_ID_FK  = a.{AC_ID}
            JOIN BoatClass b ON o.Offer_BoatClass_ID_FK = b.{BC_ID}
            WHERE {HEAT_ID} = @P1",
            Heat::select_columns("c"),
            AgeClass::select_minimal_columns("a"),
            BoatClass::select_columns("b"),
            Race::select_columns("o")
        );

        let mut query = Query::new(sql);
        query.bind(heat_id);

        let mut client = pool.get().await?;
        let mut heat = Heat::from(&get_row(query.query(&mut client).await?).await?);
        // Dependent queries need to acquire their own connections from this pool.
        drop(client);

        let results = join(
            Referee::query_referees_for_heat(heat.id, pool),
            HeatEntry::query_entries_of_heat(&heat, pool),
        )
        .await;
        heat.referees = results.0?;
        heat.entries = Some(results.1?);
        Ok(heat)
    }
}

impl From<&Row> for Heat {
    fn from(value: &Row) -> Self {
        Heat {
            id: value.get_column(HEAT_ID),
            race: value.try_to_entity(),
            number: value.get_column(NUMBER),
            round_code: value.get_column(HEAT_ROUND_CODE),
            label: value.try_get_column(LABEL),
            group_value: value.get_column(GROUP_VALUE),
            state: value.get_column(HEAT_STATE),
            cancelled: value.get_column(HEAT_CANCELLED),
            date_time: value.try_get_column(HEAT_DATE_TIME),
            referees: vec![],
            entries: None,
            round: value.get_column(HEAT_ROUND),
        }
    }
}

impl TryToEntity<Heat> for Row {
    fn try_to_entity(&self) -> Option<Heat> {
        <Row as TryRowColumn<i32>>::try_get_column(self, HEAT_ID).map(|_id| Heat::from(self))
    }
}

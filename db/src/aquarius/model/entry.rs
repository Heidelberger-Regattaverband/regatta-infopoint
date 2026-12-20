use super::Club;
use super::Crew;
use super::Heat;
use super::ROUND_FINAL;
use super::Race;
use super::TryToEntity;
use super::athlete::ID as ATHLETE_ID;
use super::club::ID as CLUB_ID;
use super::crew::ROUND_TO as CREW_ROUND_TO;
use super::get_rows;
use super::race::ID as RACE_ID;
use crate::error::DbError;
use crate::tiberius::RowColumn;
use crate::tiberius::TiberiusPool;
use crate::tiberius::TryRowColumn;
use ::futures::join;
use ::serde::Serialize;
use ::tiberius::Query;
use ::tiberius::Row;
use ::utoipa::ToSchema;

pub(crate) const ID: &str = "Entry_ID";
const BIB: &str = "Entry_Bib";
const COMMENT: &str = "Entry_Comment";
const BOAT_NUMBER: &str = "Entry_BoatNumber";
const GROUP_VALUE: &str = "Entry_GroupValue";
pub(crate) const CANCELLED: &str = "Entry_CancelValue";

#[derive(Debug, Serialize, Clone, ToSchema, ::ts_rs::TS)]
#[ts(export, export_to = "rest/")]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /** The unique identifier of this entry. */
    pub id: i32,

    /** The race for which the entry was made. */
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schema(no_recursion)]
    race: Option<Race>,

    /** The club that made the entry and has to pay an entry fee for it. */
    club: Club,

    /** The crew of the registered boat. */
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub crew: Option<Vec<Crew>>,

    /** The start number of the boat. May be None if bib number draw has not yet taken place. */
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bib: Option<i16>,

    /** An optional boat number, if several boats from the same club are registered. */
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    boat_number: Option<i16>,

    /** An optional comment to the entry with additional information. */
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    comment: Option<String>,

    /// A short label of the entry. Could be a club name or the name of a racing community.
    short_label: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    group_value: Option<i16>,

    /** Indicates whether or not the entry has been canceled. */
    pub cancelled: bool,

    /// The heats of the entry.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[schema(no_recursion)]
    heats: Option<Vec<Heat>>,
}

impl From<&Row> for Entry {
    fn from(value: &Row) -> Self {
        let cancel_value: u8 = value.get_column(CANCELLED);

        Entry {
            id: value.get_column(ID),
            bib: value.try_get_column(BIB),
            comment: value.try_get_column(COMMENT),
            boat_number: value.try_get_column(BOAT_NUMBER),
            short_label: value.get_column("Label_Short"),
            cancelled: cancel_value > 0,
            group_value: value.try_get_column(GROUP_VALUE),
            club: Club::from(value),
            crew: None,
            race: value.try_to_entity(),
            heats: None,
        }
    }
}

impl Entry {
    pub(crate) fn select_columns(alias: &str) -> String {
        format!(
            "{alias}.{ID}, {alias}.{BIB}, {alias}.{COMMENT}, {alias}.{BOAT_NUMBER}, {alias}.{GROUP_VALUE}, {alias}.{CANCELLED}"
        )
    }

    /// Queries all entries for a given club and regatta.
    /// # Arguments
    /// * `regatta_id` - The unique identifier of the regatta.
    /// * `club_id` - The unique identifier of the club.
    /// * `pool` - The connection pool to the database.
    /// # Returns
    /// A vector of entries for the given club and regatta.
    pub async fn query_entries_of_club(
        regatta_id: i32,
        club_id: i32,
        pool: &TiberiusPool,
    ) -> Result<Vec<Self>, DbError> {
        let round = ROUND_FINAL;
        let mut query = Query::new(format!(
            "SELECT DISTINCT {0}, {1}, {2}, l.Label_Short
            FROM Club AS ac
            JOIN Athlet      a ON   ac.{CLUB_ID} = a.Athlet_Club_ID_FK
            JOIN Crew       cr ON a.{ATHLETE_ID} = cr.Crew_Athlete_ID_FK
            JOIN Entry       e ON         e.{ID} = cr.Crew_Entry_ID_FK 
            JOIN Club       oc ON   oc.{CLUB_ID} = e.Entry_OwnerClub_ID_FK
            JOIN EntryLabel el ON         e.{ID} = el.EL_Entry_ID_FK
            JOIN Label       l ON     l.Label_ID = el.EL_Label_ID_FK
            JOIN Offer       o ON    o.{RACE_ID} = e.Entry_Race_ID_FK
            WHERE e.Entry_Event_ID_FK = @P1 AND ac.{CLUB_ID} = @P2
                AND el.EL_RoundFrom <= @P3 AND @P3 <= el.EL_RoundTo AND cr.{CREW_ROUND_TO} = @P3
            ORDER BY o.{RACE_ID} ASC",
            Entry::select_columns("e"),
            Club::select_all_columns("oc"),
            Race::select_columns("o")
        ));
        query.bind(regatta_id);
        query.bind(club_id);
        query.bind(round);

        execute_query(pool, query, round).await
    }

    /// Queries all entries for a given athlete and regatta.
    /// # Arguments
    /// * `regatta_id` - The unique identifier of the regatta.
    /// * `athlete_id` - The unique identifier of the athlete.
    /// * `pool` - The connection pool to the database.
    /// # Returns
    /// A vector of entries for the given athlete and regatta.
    pub async fn query_entries_of_athlete(
        regatta_id: i32,
        athlete_id: i32,
        pool: &TiberiusPool,
    ) -> Result<Vec<Self>, DbError> {
        let round = ROUND_FINAL;
        let mut query = Query::new(format!(
            "SELECT DISTINCT {0}, {1}, {2}, l.Label_Short
            FROM Athlet      a
            JOIN Crew       cr ON a.{ATHLETE_ID} = cr.Crew_Athlete_ID_FK
            JOIN Entry       e ON         e.{ID} = cr.Crew_Entry_ID_FK 
            JOIN Club       oc ON   oc.{CLUB_ID} = e.Entry_OwnerClub_ID_FK
            JOIN EntryLabel el ON         e.{ID} = el.EL_Entry_ID_FK
            JOIN Label       l ON     l.Label_ID = el.EL_Label_ID_FK
            JOIN Offer       o ON   o.{RACE_ID} = e.Entry_Race_ID_FK
            WHERE e.Entry_Event_ID_FK = @P1 AND a.{ATHLETE_ID} = @P2
                AND el.EL_RoundFrom <= @P3 AND @P3 <= el.EL_RoundTo AND cr.{CREW_ROUND_TO} = @P3
            ORDER BY o.{RACE_ID} ASC",
            Entry::select_columns("e"),
            Club::select_all_columns("oc"),
            Race::select_columns("o")
        ));
        query.bind(regatta_id);
        query.bind(athlete_id);
        query.bind(round);

        execute_query(pool, query, round).await
    }

    /// Queries all entries for a race.
    /// # Arguments
    /// * `race_id` - The unique race identifier
    /// * `pool` - The connection pool to the database
    /// # Returns
    /// A vector of entries for the given race
    pub async fn query_entries_for_race(race_id: i32, pool: &TiberiusPool) -> Result<Vec<Self>, DbError> {
        let round = ROUND_FINAL;
        let mut query = Query::new(format!(
            "SELECT DISTINCT {0}, {1}, l.Label_Short
            FROM Entry       e
            JOIN EntryLabel el ON el.EL_Entry_ID_FK = e.{ID}
            JOIN Label       l ON el.EL_Label_ID_FK = l.Label_ID
            JOIN Club        c ON       c.{CLUB_ID} = e.Entry_OwnerClub_ID_FK
            WHERE e.Entry_Race_ID_FK = @P1 AND el.EL_RoundFrom <= @P2 AND @P2 <= el.EL_RoundTo
            ORDER BY e.{BIB} ASC",
            Entry::select_columns("e"),
            Club::select_all_columns("c")
        ));
        query.bind(race_id);
        query.bind(round);

        execute_query(pool, query, round).await
    }
}

async fn execute_query(pool: &TiberiusPool, query: Query<'_>, round: i16) -> Result<Vec<Entry>, DbError> {
    let mut client = pool.get().await?;
    let stream = query.query(&mut client).await?;
    let mut entries: Vec<Entry> = get_rows(stream)
        .await?
        .into_iter()
        .map(|row| Entry::from(&row))
        .collect();
    drop(client);

    if entries.is_empty() {
        return Ok(entries);
    }

    let entry_ids: Vec<i32> = entries.iter().map(|e| e.id).collect();
    let (crews_result, heats_result) = join!(
        Crew::query_crews_for_entries(&entry_ids, round, pool),
        Heat::query_heats_for_entries(&entry_ids, pool)
    );
    let mut crews_map = crews_result?;
    let mut heats_map = heats_result?;

    for entry in entries.iter_mut() {
        if let Some(crew) = crews_map.remove(&entry.id)
            && !crew.is_empty()
        {
            entry.crew = Some(crew);
        }
        if let Some(heats) = heats_map.remove(&entry.id)
            && !heats.is_empty()
        {
            entry.heats = Some(heats);
        }
    }
    Ok(entries)
}

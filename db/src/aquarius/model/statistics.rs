use super::Athlete;
use super::Club;
use super::TryToEntity;
use super::athlete::GENDER as ATHLETE_GENDER;
use super::athlete::ID as ATHLETE_ID;
use super::boat_class::BC_COXED;
use super::boat_class::BC_ID;
use super::boat_class::BC_NUM_ROWERS;
use super::club::ID as CLUB_ID;
use super::crew::IS_COX as CREW_IS_COX;
use super::entry::CANCELLED as ENTRY_CANCELLED;
use super::entry::ID as ENTRY_ID;
use super::heat::HEAT_CANCELLED;
use super::heat::HEAT_DATE_TIME;
use super::heat::HEAT_STATE;
use super::race::CANCELLED as RACE_CANCELLED;
use super::race::DRIVEN as RACE_DRIVEN;
use super::race::ID as RACE_ID;
use crate::error::DbError;
use crate::tiberius::RowColumn;
use crate::tiberius::TiberiusPool;
use crate::tiberius::accumulate_rows;
use crate::tiberius::get_entity;
use ::futures::join;
use ::serde::Serialize;
use ::tiberius::Query;
use ::tiberius::Row;

#[derive(Debug, Serialize, Clone, ::ts_rs::TS)]
#[ts(export_to = "rest/")]
struct RacesStatistics {
    all: i32,
    driven: i32,
    cancelled: i32,
}

#[derive(Debug, Serialize, Clone, ::ts_rs::TS)]
#[ts(export_to = "rest/")]
#[serde(rename_all = "camelCase")]
struct HeatsStatistics {
    all: i32,
    cancelled: i32,
    scheduled: i32,
    seeded: i32,
    started: i32,
    finished: i32,
    official: i32,
}

#[derive(Debug, Serialize, Clone, ::ts_rs::TS)]
#[ts(export_to = "rest/")]
#[serde(rename_all = "camelCase")]
struct EntriesStatistics {
    all: i32,
    cancelled: i32,
    registering_clubs: i32,
    athletes: i32,
    athletes_male: i32,
    athletes_female: i32,
    clubs: i32,
    seats: i32,
    seats_cox: i32,
}

#[derive(Debug, Serialize, Clone, ::ts_rs::TS)]
#[ts(export, export_to = "rest/")]
#[serde(rename_all = "camelCase")]
pub struct Statistics {
    races: RacesStatistics,
    heats: HeatsStatistics,
    entries: EntriesStatistics,
    athletes: Option<Athletes>,
    medals: MedalsStatistics,
}

#[derive(Debug, Serialize, Clone, ::ts_rs::TS)]
#[ts(export_to = "rest/")]
#[serde(rename_all = "camelCase")]
pub struct MedalsStatistics {
    rowers: i32,
    coxes: i32,
}

impl From<&Row> for Statistics {
    fn from(value: &Row) -> Self {
        let races = RacesStatistics {
            all: value.get_column("races_all"),
            driven: value.get_column("races_driven"),
            cancelled: value.get_column("races_cancelled"),
        };
        let heats = HeatsStatistics {
            all: value.get_column("heats_all"),
            cancelled: value.get_column("heats_cancelled"),
            scheduled: value.get_column("heats_scheduled"),
            seeded: value.get_column("heats_seeded"),
            started: value.get_column("heats_started"),
            finished: value.get_column("heats_finished"),
            official: value.get_column("heats_official"),
        };
        let athletes_female = value.get_column("entries_athletes_female");
        let athletes_male = value.get_column("entries_athletes_male");
        let entries = EntriesStatistics {
            all: value.get_column("entries_all"),
            cancelled: value.get_column("entries_cancelled"),
            registering_clubs: value.get_column("entries_owner_clubs"),
            athletes_female,
            athletes_male,
            athletes: athletes_female + athletes_male,
            clubs: value.get_column("entries_clubs"),
            seats: value.get_column("entries_seats"),
            seats_cox: value.get_column("entries_seats_cox"),
        };
        let medals = MedalsStatistics {
            rowers: value.get_column("medals_rowers"),
            coxes: value.get_column("medals_coxes"),
        };
        Statistics {
            races,
            heats,
            entries,
            athletes: None,
            medals,
        }
    }
}

#[derive(Debug, Serialize, Clone, ::ts_rs::TS)]
#[ts(export_to = "rest/")]
#[serde(rename_all = "camelCase")]
struct Athletes {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    oldest_woman: Option<Athlete>,

    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    oldest_man: Option<Athlete>,
}

impl Statistics {
    pub async fn query(regatta_id: i32, pool: &TiberiusPool) -> Result<Self, DbError> {
        let mut query = Query::new(
        format!("SELECT
          (SELECT COUNT(*) FROM Offer WHERE Offer_Event_ID_FK = @P1) AS races_all,
          (SELECT COUNT(*) FROM Offer WHERE Offer_Event_ID_FK = @P1 AND {RACE_CANCELLED} = 0 AND {RACE_DRIVEN} = 1) AS races_driven,
          (SELECT COUNT(*) FROM Offer WHERE Offer_Event_ID_FK = @P1 AND ({RACE_CANCELLED} > 0 OR {RACE_DRIVEN} = 0)) AS races_cancelled,
          (SELECT COUNT(*) FROM Comp  WHERE Comp_Event_ID_FK  = @P1) AS heats_all,
          (SELECT COUNT(*) FROM Comp  WHERE Comp_Event_ID_FK  = @P1 AND {HEAT_CANCELLED} > 0 ) AS heats_cancelled,
          (SELECT COUNT(*) FROM Comp  WHERE Comp_Event_ID_FK  = @P1 AND {HEAT_STATE} = 4 AND {HEAT_DATE_TIME} IS NOT NULL AND {HEAT_CANCELLED} = 0) AS heats_official,
          (SELECT COUNT(*) FROM Comp  WHERE Comp_Event_ID_FK  = @P1 AND ({HEAT_STATE} = 5 OR {HEAT_STATE} = 6) AND {HEAT_DATE_TIME} IS NOT NULL AND {HEAT_CANCELLED} = 0) AS heats_finished,
          (SELECT COUNT(*) FROM Comp  WHERE Comp_Event_ID_FK  = @P1 AND {HEAT_STATE} = 2 AND {HEAT_DATE_TIME} IS NOT NULL AND {HEAT_CANCELLED} = 0) AS heats_started,
          (SELECT COUNT(*) FROM Comp  WHERE Comp_Event_ID_FK  = @P1 AND {HEAT_STATE} = 1 AND {HEAT_DATE_TIME} IS NOT NULL AND {HEAT_CANCELLED} = 0) AS heats_seeded,
          (SELECT COUNT(*) FROM Comp  WHERE Comp_Event_ID_FK  = @P1 AND {HEAT_STATE} = 0 AND {HEAT_DATE_TIME} IS NOT NULL AND {HEAT_CANCELLED} = 0) AS heats_scheduled,
          (SELECT COUNT(*) FROM Entry WHERE Entry_Event_ID_FK = @P1) AS entries_all,
          (SELECT COUNT(*) FROM Entry WHERE Entry_Event_ID_FK = @P1 AND {ENTRY_CANCELLED} > 0) AS entries_cancelled,
          (SELECT COUNT(*) FROM (
            SELECT DISTINCT {CLUB_ID}
            FROM  Club
            JOIN  Entry ON Entry_OwnerClub_ID_FK = {CLUB_ID}
            WHERE Entry_Event_ID_FK = @P1 AND {ENTRY_CANCELLED} = 0) AS count) AS entries_owner_clubs,
          (SELECT COUNT(*) FROM (
            SELECT DISTINCT Crew_Athlete_ID_FK
            FROM  Entry
            JOIN  Crew   ON Crew_Entry_ID_FK = {ENTRY_ID}
            JOIN  Athlet ON     {ATHLETE_ID} = Crew_Athlete_ID_FK
            WHERE Entry_Event_ID_FK = @P1 AND Athlet_Gender = 'M' AND {ENTRY_CANCELLED} = 0) AS count) AS entries_athletes_male,
          (SELECT COUNT(*) FROM (
            SELECT DISTINCT Crew_Athlete_ID_FK
            FROM  Entry
            JOIN  Crew   ON Crew_Entry_ID_FK = {ENTRY_ID}
            JOIN  Athlet ON     {ATHLETE_ID} = Crew_Athlete_ID_FK
            WHERE Entry_Event_ID_FK = @P1 AND Athlet_Gender = 'W' AND {ENTRY_CANCELLED} = 0) AS count) AS entries_athletes_female,
          (SELECT COUNT(*) FROM (
            SELECT DISTINCT Crew_Club_ID_FK
            FROM  Entry
            JOIN  Crew ON Crew_Entry_ID_FK = {ENTRY_ID}
            WHERE Entry_Event_ID_FK = @P1 AND {ENTRY_CANCELLED} = 0) AS count) AS entries_clubs,
          (SELECT COALESCE(SUM({BC_NUM_ROWERS}), 0) FROM (
            SELECT {BC_NUM_ROWERS}
            FROM  Entry
            JOIN  Offer     ON {RACE_ID} = Entry_Race_ID_FK
            JOIN  BoatClass ON   {BC_ID} = Offer_BoatClass_ID_FK
            WHERE Entry_Event_ID_FK = @P1 AND {ENTRY_CANCELLED} = 0) as seats) AS entries_seats,
          (SELECT COALESCE(SUM({BC_COXED}), 0) FROM (
            SELECT {BC_COXED}
            FROM  Entry      e
            JOIN  Offer      o ON o.{RACE_ID} = e.Entry_Race_ID_FK
            JOIN  BoatClass bc ON  bc.{BC_ID} = o.Offer_BoatClass_ID_FK
            WHERE e.Entry_Event_ID_FK = @P1 AND e.{ENTRY_CANCELLED} = 0) as seats) AS entries_seats_cox,
          (SELECT COALESCE(SUM(bc.BoatClass_NumRowers), 0) FROM (
            SELECT bc.BoatClass_NumRowers
            FROM Comp       c
            JOIN Offer      o ON       c.Comp_Race_ID_FK = o.{RACE_ID}
            JOIN BoatClass bc ON o.Offer_BoatClass_ID_FK = bc.{BC_ID}
            WHERE c.Comp_Event_ID_FK = @P1 AND c.{HEAT_CANCELLED} = 0
            ) as bc) as medals_rowers,
          (SELECT COALESCE(SUM(bc.BoatClass_Coxed), 0) FROM (
            SELECT bc.BoatClass_Coxed
            FROM Comp       c
            JOIN Offer      o ON c.Comp_Race_ID_FK       = o.{RACE_ID}
            JOIN BoatClass bc ON o.Offer_BoatClass_ID_FK = bc.{BC_ID}
            WHERE c.Comp_Event_ID_FK = @P1 AND c.{HEAT_CANCELLED} = 0
            ) as bc) as medals_coxes
          "
        ));
        query.bind(regatta_id);

        let mut client = pool.get().await?;
        let mut stats: Statistics = get_entity(query.query(&mut client).await?).await?;
        drop(client);

        let result = join!(
            Statistics::query_oldest(regatta_id, "W", pool),
            Statistics::query_oldest(regatta_id, "M", pool)
        );

        stats.athletes = Some(Athletes {
            oldest_woman: result.0?,
            oldest_man: result.1?,
        });

        Ok(stats)
    }

    async fn query_oldest(regatta_id: i32, gender: &str, pool: &TiberiusPool) -> Result<Option<Athlete>, DbError> {
        let mut query = Query::new(format!(
            "SELECT DISTINCT TOP 1 {0}, {1}
            FROM  Entry   e
            JOIN  Crew   cr ON cr.Crew_Entry_ID_FK   = e.{ENTRY_ID}
            JOIN  Athlet  a ON cr.Crew_Athlete_ID_FK = a.{ATHLETE_ID}
            JOIN  Club   cl ON a.Athlet_Club_ID_FK   = cl.{CLUB_ID}
            WHERE e.Entry_Event_ID_FK = @P1 AND e.{ENTRY_CANCELLED} = 0 AND a.{ATHLETE_GENDER} = @P2 AND cr.{CREW_IS_COX} = 0
            ORDER BY Athlet_DOB",
            Athlete::select_columns("a"),
            Club::select_all_columns("cl")
        ));
        query.bind(regatta_id);
        query.bind(gender);

        let mut client = pool.get().await?;
        accumulate_rows(query.query(&mut client).await?, None, |oldest, row| {
            *oldest = row.try_to_entity();
        })
        .await
    }
}

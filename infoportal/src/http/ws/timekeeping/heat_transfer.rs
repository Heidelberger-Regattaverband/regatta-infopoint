use super::ServerEvent;
use ::aquarius::error::AquariusErr;
use ::db::error::DbError;
use ::db::timekeeper::Split;
use ::db::timekeeper::Timestamp;
use ::serde::Serialize;
use ::std::collections::HashSet;
use ::std::future::Future;
use ::std::time::Duration;
use ::tokio::time::timeout;
use ::tracing::error;
use ::tracing::warn;

/// Stable heat-submission failure codes translated by the browser.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ::ts_rs::TS)]
#[ts(export, export_to = "ws/")]
pub(super) enum HeatSendErrorCode {
    /// Another submission is already running in this connection.
    InProgress,
    /// The timestamp query failed.
    ReadFailed,
    /// The timestamp read exceeded its deadline.
    ReadTimedOut,
    /// No Aquarius command connection was available before the first write.
    NotConnected,
    /// A command failed after submission began; its receipt may be uncertain.
    WriteFailed,
    /// A worker stopped without a reliable final write count.
    UnknownOutcome,
    /// The requested heat or persisted assignments were invalid.
    InvalidHeat,
    /// The heat has no saved start.
    MissingStart,
    /// More than one start is assigned to the heat.
    MultipleStarts,
    /// A saved finish is missing a non-negative bib.
    MissingBib,
    /// More than one finish uses the same bib.
    DuplicateBib,
    /// A finish is not after the start.
    FinishBeforeStart,
}

/// A known pre-write failure or a delivery failure with an optional reliable write count.
#[derive(Debug, PartialEq, Eq)]
struct HeatSendFailure {
    error: HeatSendErrorCode,
    timestamps_sent: Option<usize>,
}

impl From<HeatSendErrorCode> for HeatSendFailure {
    /// Convert a failure before submission into a known zero write count.
    fn from(error: HeatSendErrorCode) -> Self {
        Self {
            error,
            timestamps_sent: Some(0),
        }
    }
}

/// Load and submit one heat, translating its result into a WebSocket event once.
/// # Arguments
/// * `heat_nr` - The heat number requested by the operator.
/// * `read` - Loads every saved timestamp for the heat through the user's database pool.
/// * `send` - The available Aquarius sender; absent when no client exists.
/// * `deadline` - Bounds the database read, including pool acquisition.
/// # Returns
/// A correlated outcome; worker failures preserve an unknown write count and never replay commands.
pub(super) async fn submit_heat(
    heat_nr: i16,
    read: impl Future<Output = Result<Vec<Timestamp>, DbError>>,
    send: Option<impl FnMut(&Timestamp, Option<i16>) -> Result<(), AquariusErr> + Send + 'static>,
    deadline: Duration,
) -> ServerEvent {
    let result: Result<usize, HeatSendFailure> = async {
        let timestamps = timeout(deadline, read)
            .await
            .map_err(|_| HeatSendErrorCode::ReadTimedOut)?
            .map_err(|err| {
                error!(?err, "Failed to read heat timestamps for submission");
                HeatSendErrorCode::ReadFailed
            })?;
        let send = send.ok_or(HeatSendErrorCode::NotConnected)?;
        tokio::task::spawn_blocking(move || send_heat_timestamps(heat_nr, timestamps, send))
            .await
            .unwrap_or_else(|err| {
                error!(?err, heat_nr, "Heat submission worker failed");
                Err(HeatSendFailure {
                    error: HeatSendErrorCode::UnknownOutcome,
                    timestamps_sent: None,
                })
            })
    }
    .await;
    match result {
        Ok(timestamps_sent) => ServerEvent::HeatSent {
            heat_nr,
            timestamps_sent,
        },
        Err(HeatSendFailure { error, timestamps_sent }) => ServerEvent::HeatSendError {
            heat_nr,
            timestamps_sent,
            error,
        },
    }
}

/// Validate the entire saved heat before writing its start and bib-specific finish commands.
/// # Arguments
/// * `heat_nr` - The positive heat number requested by the operator.
/// * `timestamps` - All database-confirmed timestamps assigned to this heat.
/// * `send` - Writes one Aquarius command; failures stop submission without replay.
/// # Returns
/// The number of written commands or a failure retaining the partial count.
fn send_heat_timestamps(
    heat_nr: i16,
    mut timestamps: Vec<Timestamp>,
    mut send: impl FnMut(&Timestamp, Option<i16>) -> Result<(), AquariusErr>,
) -> Result<usize, HeatSendFailure> {
    timestamps.sort_by_key(|timestamp| timestamp.time);
    validate_heat(heat_nr, &timestamps)?;
    for (timestamps_sent, timestamp) in timestamps.iter().enumerate() {
        let bib = match timestamp.split() {
            Split::Start => None,
            Split::Finish => timestamp.bib(),
        };
        if let Err(err) = send(timestamp, bib) {
            warn!(?err, heat_nr, timestamps_sent, "Heat submission to Aquarius failed");
            return Err(HeatSendFailure {
                timestamps_sent: Some(timestamps_sent),
                error: if timestamps_sent == 0 && matches!(err, AquariusErr::NotConnectedError()) {
                    HeatSendErrorCode::NotConnected
                } else {
                    HeatSendErrorCode::WriteFailed
                },
            });
        }
    }
    Ok(timestamps.len())
}

/// Reject incomplete or ambiguous assignments before any Aquarius command is written.
/// # Arguments
/// * `heat_nr` - The requested positive heat number.
/// * `timestamps` - All saved timestamps to validate before submission.
/// # Returns
/// Success for one start, with any recorded finishes bib-assigned, distinct, and after the start;
/// otherwise an operator-facing error. A start may be submitted before finishes are captured.
fn validate_heat(heat_nr: i16, timestamps: &[Timestamp]) -> Result<(), HeatSendErrorCode> {
    if heat_nr < 1
        || timestamps
            .iter()
            .any(|timestamp| !timestamp.is_persisted() || timestamp.heat_nr() != Some(heat_nr))
    {
        return Err(HeatSendErrorCode::InvalidHeat);
    }
    let mut starts = timestamps.iter().filter(|timestamp| timestamp.split() == &Split::Start);
    let start = starts.next().ok_or(HeatSendErrorCode::MissingStart)?;
    if starts.next().is_some() {
        return Err(HeatSendErrorCode::MultipleStarts);
    }
    let mut bibs = HashSet::new();
    for finish in timestamps
        .iter()
        .filter(|timestamp| timestamp.split() == &Split::Finish)
    {
        let bib = finish
            .bib()
            .filter(|bib| *bib >= 0)
            .ok_or(HeatSendErrorCode::MissingBib)?;
        if !bibs.insert(bib) {
            return Err(HeatSendErrorCode::DuplicateBib);
        }
        if finish.time <= start.time {
            return Err(HeatSendErrorCode::FinishBeforeStart);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::HeatSendErrorCode;
    use super::send_heat_timestamps;
    use super::submit_heat;
    use crate::http::ws::timekeeping::ServerEvent;
    use ::aquarius::error::AquariusErr;
    use ::chrono::DateTime;
    use ::db::error::DbError;
    use ::db::tiberius_client::ColumnData;
    use ::db::tiberius_client::ColumnType;
    use ::db::tiberius_client::IntoSql;
    use ::db::tiberius_client::Row;
    use ::db::timekeeper::Split;
    use ::db::timekeeper::Timestamp;
    use ::std::future::pending;
    use ::std::future::ready;
    use ::std::sync::Arc;
    use ::std::sync::atomic::AtomicUsize;
    use ::std::sync::atomic::Ordering;
    use ::std::time::Duration;

    #[tokio::test]
    async fn heat_reads_have_a_deadline_and_distinct_error_codes() {
        let deadline = Duration::from_millis(5);
        assert!(matches!(
            submit_heat(7, pending(), Some(|_: &Timestamp, _| Ok(())), deadline).await,
            ServerEvent::HeatSendError {
                timestamps_sent: Some(0),
                error: HeatSendErrorCode::ReadTimedOut,
                ..
            }
        ));
        assert!(matches!(
            submit_heat(
                7,
                ready(Err(DbError::Custom("read failed".to_owned()))),
                Some(|_: &Timestamp, _| Ok(())),
                deadline
            )
            .await,
            ServerEvent::HeatSendError {
                timestamps_sent: Some(0),
                error: HeatSendErrorCode::ReadFailed,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn a_worker_panic_after_a_write_does_not_report_zero_written_commands() {
        let attempts = Arc::new(AtomicUsize::new(0));
        let worker_attempts = attempts.clone();
        let event = submit_heat(
            7,
            ready(Ok(complete_heat())),
            Some(move |_: &Timestamp, _| {
                if worker_attempts.fetch_add(1, Ordering::SeqCst) > 0 {
                    panic!("synthetic worker failure after the first write");
                }
                Ok(())
            }),
            Duration::from_secs(1),
        )
        .await;
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(matches!(
            event,
            ServerEvent::HeatSendError {
                heat_nr: 7,
                timestamps_sent: None,
                error: HeatSendErrorCode::UnknownOutcome
            }
        ));
    }

    /// Build a complete database-confirmed timestamp with optional heat/bib assignments.
    fn timestamp(seconds: i64, split: Split, heat_nr: Option<i16>, bib: Option<i16>) -> Timestamp {
        let time = DateTime::from_timestamp(seconds, 123_456_700).unwrap();
        let row = Row::builder()
            .column("timestamp", ColumnType::Datetime2, time.naive_utc().into_sql())
            .column("splitNr", ColumnType::Int1, u8::from(&split).into_sql())
            .column("heatNr", ColumnType::Int2, ColumnData::I16(heat_nr))
            .column("bib", ColumnType::Int2, ColumnData::I16(bib))
            .build();
        Timestamp::from(&row)
    }

    /// A heat's start may have a stored bib, but its Aquarius command must omit it.
    fn complete_heat() -> Vec<Timestamp> {
        vec![
            timestamp(100, Split::Start, Some(7), Some(999)),
            timestamp(110, Split::Finish, Some(7), Some(256)),
            timestamp(120, Split::Finish, Some(7), Some(i16::MAX)),
        ]
    }

    #[test]
    fn complete_heats_send_the_start_first_and_each_finish_with_its_saved_bib() {
        let mut timestamps = complete_heat();
        timestamps.reverse();
        let mut sent = Vec::new();
        let result = send_heat_timestamps(7, timestamps, |timestamp, bib| {
            sent.push((timestamp.time, timestamp.split().clone(), bib));
            Ok(())
        });
        assert_eq!(result, Ok(3));
        assert_eq!(sent[0].1, Split::Start);
        assert_eq!(sent[0].2, None);
        assert_eq!(sent[1].2, Some(256));
        assert_eq!(sent[2].2, Some(i16::MAX));
        assert_eq!(sent[0].0.timestamp_subsec_nanos(), 123_456_700);
    }

    #[test]
    fn a_saved_start_can_be_sent_before_any_finishes_are_recorded() {
        let start = timestamp(100, Split::Start, Some(7), None);
        let mut sent = Vec::new();
        let result = send_heat_timestamps(7, vec![start.clone()], |timestamp, bib| {
            sent.push((timestamp.time, timestamp.split().clone(), bib));
            Ok(())
        });
        assert_eq!(result, Ok(1));
        assert_eq!(sent, vec![(start.time, Split::Start, None)]);
    }

    #[test]
    fn incomplete_ambiguous_or_unsaved_heats_never_write_any_commands() {
        let start = complete_heat()[0].clone();
        let finish = complete_heat()[1].clone();
        let mut cases = vec![
            Vec::new(),
            vec![start.clone(), start.clone()],
            vec![finish.clone()],
            vec![start.clone(), start.clone(), finish.clone()],
            vec![start.clone(), finish.clone(), finish.clone()],
            vec![start.clone(), timestamp(110, Split::Finish, Some(7), None)],
            vec![start.clone(), timestamp(110, Split::Finish, Some(7), Some(-1))],
            vec![start.clone(), timestamp(110, Split::Finish, Some(8), Some(1))],
            vec![start.clone(), timestamp(110, Split::Finish, None, Some(1))],
            vec![start.clone(), timestamp(100, Split::Finish, Some(7), Some(1))],
            vec![start, timestamp(90, Split::Finish, Some(7), Some(1))],
        ];
        cases.push(vec![Timestamp::from_time(finish.time, Split::Start), finish]);
        for timestamps in cases {
            let result = send_heat_timestamps(7, timestamps, |_, _| panic!("invalid heat must not send"));
            assert_eq!(result.unwrap_err().timestamps_sent, Some(0));
        }
        for heat_nr in [0, -1] {
            let result = send_heat_timestamps(heat_nr, complete_heat(), |_, _| panic!("invalid heat must not send"));
            assert_eq!(result.unwrap_err().timestamps_sent, Some(0));
        }
    }

    #[test]
    fn full_heats_are_not_truncated_to_the_fifty_row_display_page_and_zero_bibs_are_sent() {
        let mut timestamps = vec![complete_heat()[0].clone()];
        timestamps.extend((0..60).map(|bib| timestamp(110 + i64::from(bib), Split::Finish, Some(7), Some(bib))));
        let mut sent = Vec::new();
        let result = send_heat_timestamps(7, timestamps, |_, bib| {
            sent.push(bib);
            Ok(())
        });
        assert_eq!(result, Ok(61));
        assert_eq!(sent[1], Some(0));
        assert_eq!(sent[60], Some(59));
    }

    #[test]
    fn transport_failures_stop_immediately_report_partial_writes_and_never_replay() {
        for fail_after in 0..3 {
            let mut attempts = 0;
            let result = send_heat_timestamps(7, complete_heat(), |_, _| {
                attempts += 1;
                if attempts > fail_after {
                    Err(AquariusErr::NotConnectedError())
                } else {
                    Ok(())
                }
            });
            assert_eq!(attempts, fail_after + 1);
            let failure = result.unwrap_err();
            assert_eq!(failure.timestamps_sent, Some(fail_after));
            assert_eq!(
                failure.error,
                if fail_after == 0 {
                    HeatSendErrorCode::NotConnected
                } else {
                    HeatSendErrorCode::WriteFailed
                }
            );
        }
    }

    #[tokio::test]
    async fn successful_submission_reports_the_written_count() {
        let event = submit_heat(
            7,
            ready(Ok(complete_heat())),
            Some(|_: &Timestamp, _| Ok(())),
            Duration::from_secs(1),
        )
        .await;
        assert!(matches!(
            event,
            ServerEvent::HeatSent {
                heat_nr: 7,
                timestamps_sent: 3
            }
        ));
    }
}

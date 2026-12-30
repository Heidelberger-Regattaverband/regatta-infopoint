mod actor;
mod heat_transfer;

use self::actor::TimekeepingActor;
use self::heat_transfer::HeatSendErrorCode;
use crate::http::rest_api::get_user_pool;
use ::actix::Message as ActixMessage;
use ::actix_identity::Identity;
use ::actix_web::Error;
use ::actix_web::HttpRequest;
use ::actix_web::HttpResponse;
use ::actix_web::get;
use ::actix_web::web::Data;
use ::actix_web::web::Payload;
use ::actix_web_actors::ws;
use ::aquarius::messages::Heat as AquariusHeat;
use ::chrono::DateTime;
use ::chrono::Utc;
use ::db::aquarius::Aquarius;
use ::db::aquarius::model::Heat as DbHeat;
use ::db::tiberius::user_pool::UserPoolManager;
use ::db::timekeeper::Split;
use ::db::timekeeper::TimeStripPage;
use ::db::timekeeper::Timestamp;
use ::serde::Deserialize;
use ::serde::Serialize;

/// A timekeeping command sent from the client to trigger timekeeping actions on the server.
/// Direction: Client -> Server
#[derive(Debug, Deserialize, ::ts_rs::TS)]
#[ts(export, export_to = "ws/")]
enum TimekeepingCommand {
    /// Add a start or finish capture; an omitted time samples the server clock.
    AddTimestamp {
        /// The time of the timestamp to add; if omitted, the server clock is used.
        #[ts(optional = nullable)]
        time: Option<DateTime<Utc>>,
        /// The split (start or finish) for the timestamp to add
        split: Split,
    },
    /// Retry saving an original capture without duplicating an existing row
    RetryTimestamp { time: DateTime<Utc>, split: Split },
    /// Delete a timestamp from the timestrip
    DeleteTimestamp {
        /// The time of the timestamp to delete
        time: DateTime<Utc>,
    },
    /// Assign a heat, or enter a bib for a finish's already-saved heat.
    UpdateTimestamp {
        /// The time of the timestamp to update
        time: DateTime<Utc>,
        /// The new heat, or the expected saved heat when bib is provided.
        heat_nr: i16,
        /// When present, assign this bib to the already-saved finish heat without changing the heat.
        #[ts(optional = nullable)]
        bib: Option<i16>,
    },
    /// Read a fresh 50-row database page using an exclusive timestamp cursor.
    GetTimestripPage {
        /// The timestamp before which to read the page; if None, reads from the latest timestamp
        #[ts(optional = nullable)]
        before: Option<DateTime<Utc>>,
        request_id: u32,
    },
    /// Get the current heats open in Aquarius
    GetHeatsReadyToStart,
    /// Get heats in the Started state for finish timestamp assignment.
    GetHeatsStarted,
    /// Explicitly submit all saved start/finish timestamps for one heat to Aquarius.
    SendHeat { heat_nr: i16 },
}

/// Events sent from the server to the client to update the UI with timekeeping-related information.
/// Direction: Server -> Client
#[derive(ActixMessage)]
#[rtype(result = "()")]
#[derive(Debug, Serialize, ::ts_rs::TS)]
#[ts(export, export_to = "ws/", rename = "TimekeepingServerEvent")]
enum ServerEvent {
    /// Reports the server's connection to Aquarius independently of the WebSocket and heat list
    AquariusConnectionStatus {
        /// Whether the server is currently connected to Aquarius
        connected: bool,
    },
    /// Event to send the current heats open in Aquarius to the client
    AquariusHeats {
        /// The list of heats currently open in Aquarius
        heats: Vec<AquariusHeat>,
    },
    /// A fresh database page correlated with its client request.
    TimeStripPage {
        /// The client request ID associated with this page response
        request_id: u32,
        #[serde(flatten)]
        page: TimeStripPage,
    },
    TimeStripPageError {
        request_id: u32,
        error: String,
    },
    /// Event to send a single timestamp update to the client
    Timestamp {
        timestamp: Timestamp,
    },
    /// Confirms that a timestamp was successfully deleted from the database
    TimestampDeleted {
        time: DateTime<Utc>,
    },
    /// Event to send the current heats ready to start to the client
    HeatsReadyToStart {
        heats: Vec<DbHeat>,
    },
    HeatsStarted {
        heats: Vec<DbHeat>,
    },
    /// All timestamp commands were written to Aquarius; its protocol provides no receipt acknowledgement.
    HeatSent {
        heat_nr: i16,
        timestamps_sent: usize,
    },
    /// Submission failed; already-written commands are not rolled back or automatically retried.
    HeatSendError {
        heat_nr: i16,
        /// Number of successfully written commands, or null when the worker's outcome is unknown.
        timestamps_sent: Option<usize>,
        error: HeatSendErrorCode,
    },
    /// Event to send an error message to the client
    Error {
        /// The error message to send to the client
        error: String,
    },
}

#[get("/timekeeping")]
async fn get_timekeeping_ws(
    request: HttpRequest,
    stream: Payload,
    identity: Identity,
    aquarius_db: Data<Aquarius>,
    user_pool_manager: Data<UserPoolManager>,
) -> Result<HttpResponse, Error> {
    let pool = get_user_pool(&identity, &user_pool_manager).await?;
    let actor = TimekeepingActor::new(pool, aquarius_db.clone());
    ws::start(actor, &request, stream)
}

#[cfg(test)]
mod tests {
    use super::HeatSendErrorCode;
    use super::ServerEvent;
    use super::TimekeepingCommand;
    use ::chrono::DateTime;
    use ::chrono::Utc;
    use ::db::timekeeper::Split;
    use ::db::timekeeper::TimeStripPage;
    use ::serde_json::json;
    use ::ts_rs::Config;
    use ::ts_rs::TS;

    #[test]
    fn export_bindings_contract_matches_commands_and_flattened_pages() {
        let config = Config::default();
        let commands = TimekeepingCommand::decl(&config);
        assert!(commands.contains("time?: string | null"));
        assert!(commands.contains("bib?: number | null"));
        assert!(commands.contains("\"GetHeatsReadyToStart\""));
        assert!(commands.contains("\"GetHeatsStarted\""));
        assert!(commands.contains("\"SendHeat\""));
        for command in ["GetHeatsReadyToStart", "GetHeatsStarted"] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!(command)).is_ok());
            // Legacy frontend commands remain accepted; only the sender changes.
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ (command): null })).is_ok());
        }

        let events = ServerEvent::decl(&config);
        assert!(events.contains("\"TimeStripPage\":"), "{events}");
        assert!(events.contains("request_id: number"));
        assert!(events.contains("time_stamps: Array<Timestamp>"));
        assert!(events.contains("next_before: string | null"));
        assert!(!events.contains("page: TimeStripPage"));
        assert!(events.contains("Array<AquariusHeat>"));
        assert!(events.contains("\"HeatSent\""));
        assert!(events.contains("\"HeatSendError\""));
    }

    #[test]
    fn aquarius_connection_status_matches_the_client_contract() {
        for connected in [false, true] {
            assert_eq!(
                serde_json::to_value(ServerEvent::AquariusConnectionStatus { connected }).unwrap(),
                json!({ "AquariusConnectionStatus": { "connected": connected } })
            );
        }
    }

    #[test]
    fn deletion_acknowledgement_matches_the_client_contract() {
        let time: DateTime<Utc> = "2026-05-23T10:00:00Z".parse().unwrap();
        assert_eq!(
            serde_json::to_value(ServerEvent::TimestampDeleted { time }).unwrap(),
            json!({ "TimestampDeleted": { "time": "2026-05-23T10:00:00Z" } })
        );
    }

    #[test]
    fn errors_use_the_nested_error_envelope() {
        let event = ServerEvent::Error {
            error: "Failed to delete timestamp".to_string(),
        };
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            json!({ "Error": { "error": "Failed to delete timestamp" } })
        );
    }

    #[test]
    fn heat_submission_commands_and_outcomes_preserve_heat_numbers_and_partial_counts() {
        assert!(matches!(
            serde_json::from_value::<TimekeepingCommand>(json!({ "SendHeat": { "heat_nr": 7 } })).unwrap(),
            TimekeepingCommand::SendHeat { heat_nr: 7 }
        ));
        for payload in [
            json!({}),
            json!({ "heat_nr": null }),
            json!({ "heat_nr": 32768 }),
            json!({ "heat_nr": 1.5 }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ "SendHeat": payload })).is_err());
        }
        assert_eq!(
            serde_json::to_value(ServerEvent::HeatSent {
                heat_nr: 7,
                timestamps_sent: 3
            })
            .unwrap(),
            json!({ "HeatSent": { "heat_nr": 7, "timestamps_sent": 3 } })
        );
        assert_eq!(
            serde_json::to_value(ServerEvent::HeatSendError {
                heat_nr: 7,
                timestamps_sent: Some(1),
                error: HeatSendErrorCode::WriteFailed
            })
            .unwrap(),
            json!({ "HeatSendError": { "heat_nr": 7, "timestamps_sent": 1, "error": "WriteFailed" } })
        );
        assert_eq!(
            serde_json::to_value(ServerEvent::HeatSendError {
                heat_nr: 7,
                timestamps_sent: None,
                error: HeatSendErrorCode::UnknownOutcome
            })
            .unwrap(),
            json!({ "HeatSendError": { "heat_nr": 7, "timestamps_sent": null, "error": "UnknownOutcome" } })
        );
    }

    #[test]
    fn client_capture_and_heat_assignment_commands_deserialize() {
        for command in [
            json!({ "AddTimestamp": { "time": "2026-05-23T10:00:00.000Z", "split": "Start" } }),
            json!({ "AddTimestamp": { "time": "2026-05-23T10:00:01.123Z", "split": "Finish" } }),
            json!({ "DeleteTimestamp": { "time": "2026-05-23T10:00:00Z" } }),
            json!({ "UpdateTimestamp": { "time": "2026-05-23T10:00:00Z", "heat_nr": 12 } }),
            json!({ "GetTimestripPage": { "before": null, "request_id": 1 } }),
            json!({ "GetHeatsReadyToStart": null }),
            json!({ "GetHeatsStarted": null }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(command).is_ok());
        }
    }

    #[test]
    fn capture_commands_preserve_optional_time_and_require_a_typed_split() {
        for split in ["Start", "Finish"] {
            for original in [None, Some("2026-05-23T10:00:00.1234567Z")] {
                let command = json!({ "AddTimestamp": { "time": original, "split": split } });
                let TimekeepingCommand::AddTimestamp { time, split: decoded } =
                    serde_json::from_value(command).unwrap()
                else {
                    panic!("Expected a capture command")
                };
                assert_eq!(time, original.map(|time| time.parse::<DateTime<Utc>>().unwrap()));
                assert!(matches!(
                    (split, decoded),
                    ("Start", Split::Start) | ("Finish", Split::Finish)
                ));
            }
        }
        assert!(matches!(
            serde_json::from_value::<TimekeepingCommand>(json!({ "AddTimestamp": { "split": "Start" } })).unwrap(),
            TimekeepingCommand::AddTimestamp {
                time: None,
                split: Split::Start
            }
        ));
    }

    #[test]
    fn capture_commands_reject_missing_invalid_numeric_and_legacy_splits() {
        for payload in [
            json!({ "time": null }),
            json!({ "time": null, "split": null }),
            json!({ "time": null, "split": 0 }),
            json!({ "time": null, "split": 64 }),
            json!({ "time": null, "split": "Stop" }),
            json!({ "time": null, "split": "Ziel" }),
            json!({ "time": "invalid", "split": "Start" }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ "AddTimestamp": payload })).is_err());
        }
        for name in ["AddStart", "AddFinish"] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ (name): { "time": null } })).is_err());
        }
    }

    #[test]
    fn retry_commands_preserve_the_original_time_and_split() {
        let original = "2026-05-23T10:00:00.1234567Z";
        for split in ["Start", "Finish"] {
            let command = json!({ "RetryTimestamp": { "time": original, "split": split } });
            let TimekeepingCommand::RetryTimestamp { time, split: decoded } = serde_json::from_value(command).unwrap()
            else {
                panic!("Expected a manual retry command");
            };
            assert_eq!(time, original.parse::<DateTime<Utc>>().unwrap());
            assert!(matches!(
                (split, decoded),
                ("Start", Split::Start) | ("Finish", Split::Finish)
            ));
        }
    }

    #[test]
    fn retry_commands_require_an_original_time_and_a_valid_split() {
        for payload in [
            json!({ "split": "Start" }),
            json!({ "time": null, "split": "Start" }),
            json!({ "time": "invalid", "split": "Start" }),
            json!({ "time": "2026-05-23T10:00:00Z" }),
            json!({ "time": "2026-05-23T10:00:00Z", "split": "Stop" }),
            json!({ "time": "2026-05-23T10:00:00Z", "split": 64 }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ "RetryTimestamp": payload })).is_err());
        }
    }

    #[test]
    fn paged_commands_preserve_exact_cursors_and_request_ids() {
        for before in [None, Some("2026-05-23T10:00:00.1234567Z")] {
            let command = json!({ "GetTimestripPage": { "before": before, "request_id": 42 } });
            let TimekeepingCommand::GetTimestripPage {
                before: decoded,
                request_id,
            } = serde_json::from_value(command).unwrap()
            else {
                panic!("Expected page command")
            };
            assert_eq!(decoded, before.map(|time| time.parse::<DateTime<Utc>>().unwrap()));
            assert_eq!(request_id, 42);
        }
        assert!(
            serde_json::from_value::<TimekeepingCommand>(
                json!({ "GetTimestripPage": { "before": "invalid", "request_id": 1 } })
            )
            .is_err()
        );
    }

    #[test]
    fn page_protocol_rejects_legacy_commands_and_missing_request_ids() {
        for command in [
            json!({ "GetTimestrip": null }),
            json!({ "GetTimestripPage": { "before": null } }),
            json!({ "GetTimestripPage": { "before": null, "request_id": null } }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(command).is_err());
        }
    }

    #[test]
    fn page_responses_and_errors_include_the_request_id() {
        assert_eq!(
            serde_json::to_value(ServerEvent::TimeStripPage {
                request_id: 42,
                page: TimeStripPage {
                    time_stamps: Vec::new(),
                    next_before: None
                }
            })
            .unwrap(),
            json!({ "TimeStripPage": { "request_id": 42, "time_stamps": [], "next_before": null } })
        );
        assert_eq!(
            serde_json::to_value(ServerEvent::TimeStripPageError {
                request_id: 42,
                error: "Failed".to_owned()
            })
            .unwrap(),
            json!({ "TimeStripPageError": { "request_id": 42, "error": "Failed" } })
        );
    }

    #[test]
    fn bib_only_assignment_is_not_a_supported_command() {
        let command = json!({ "UpdateTimestamp": { "time": "2026-05-23T10:00:00Z", "bib_nr": 12 } });
        assert!(serde_json::from_value::<TimekeepingCommand>(command).is_err());
    }

    #[test]
    fn bib_assignments_require_the_saved_heat_number_and_preserve_smallint_bibs() {
        for bib in [0_i16, 255, 256, i16::MAX] {
            let command = json!({ "UpdateTimestamp": { "time": "2026-05-23T10:00:00Z", "heat_nr": 12, "bib": bib } });
            assert!(matches!(serde_json::from_value::<TimekeepingCommand>(command).unwrap(),
                TimekeepingCommand::UpdateTimestamp { heat_nr: 12, bib: Some(value), .. } if value == bib));
        }
        for payload in [
            json!({ "time": "2026-05-23T10:00:00Z", "bib": 256 }),
            json!({ "time": "2026-05-23T10:00:00Z", "heat_nr": 12, "bib": 32768 }),
            json!({ "time": "2026-05-23T10:00:00Z", "heat_nr": 12, "bib": 12.5 }),
            json!({ "time": "2026-05-23T10:00:00Z", "heat_nr": 12, "bib": "12" }),
        ] {
            assert!(serde_json::from_value::<TimekeepingCommand>(json!({ "UpdateTimestamp": payload })).is_err());
        }
        assert!(matches!(
            serde_json::from_value::<TimekeepingCommand>(json!({
                "UpdateTimestamp": { "time": "2026-05-23T10:00:00Z", "heat_nr": 12 }
            }))
            .unwrap(),
            TimekeepingCommand::UpdateTimestamp {
                heat_nr: 12,
                bib: None,
                ..
            }
        ));
    }

    #[test]
    fn started_heats_use_their_own_response_envelope() {
        assert!(matches!(
            serde_json::from_value::<TimekeepingCommand>(json!({ "GetHeatsStarted": null })).unwrap(),
            TimekeepingCommand::GetHeatsStarted
        ));
        assert_eq!(
            serde_json::to_value(ServerEvent::HeatsStarted { heats: Vec::new() }).unwrap(),
            json!({ "HeatsStarted": { "heats": [] } })
        );
    }
}

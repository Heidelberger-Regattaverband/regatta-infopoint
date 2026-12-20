//! Regression checks for JSON representations that need explicit ts-rs annotations.
use crate::aquarius::model::Club;
use crate::aquarius::model::CreateNotificationRequest;
use crate::aquarius::model::Heat;
use crate::aquarius::model::UpdateNotificationRequest;
use crate::timekeeper::Timestamp;
use ::tiberius::numeric::Decimal;
use ::ts_rs::Config;
use ::ts_rs::TS;

#[test]
fn export_bindings_contract_preserves_omission_and_null() {
    let config = Config::default();
    let heat = Heat::decl(&config);
    assert!(heat.contains("dateTime?: string"));
    assert!(heat.contains("race?: Race"));
    assert!(heat.contains("referees?: Array<Referee>"));
    assert!(!heat.contains("dateTime?: string | null"));

    let timestamp = Timestamp::decl(&config);
    assert!(timestamp.contains("time: string"));
    assert!(timestamp.contains("heat_nr: number | null"));
    assert!(timestamp.contains("bib: number | null"));
    assert!(!timestamp.contains("bib?:"));
}

#[test]
fn export_bindings_contract_matches_notification_requests() {
    let config = Config::default();
    let create = CreateNotificationRequest::decl(&config);
    assert!(create.contains("title: string"));
    assert!(create.contains("text?: string | null"));
    assert!(create.contains("visible?: boolean"));
    assert!(::serde_json::from_str::<CreateNotificationRequest>(r#"{"title":"Test"}"#).is_ok());

    let update = UpdateNotificationRequest::decl(&config);
    assert!(update.contains("priority?: number | null"));
    assert!(update.contains("text?: string | null"));
    assert!(update.contains("title?: string"));
    assert!(update.contains("visible?: boolean"));
    assert!(!update.contains("title?: string | null"));
    assert!(!update.contains("visible?: boolean | null"));
    assert!(::serde_json::from_str::<UpdateNotificationRequest>(r#"{"text":null}"#).is_ok());
    assert!(::serde_json::from_str::<UpdateNotificationRequest>(r#"{"title":null}"#).is_err());
}

#[test]
fn export_bindings_contract_matches_decimal_coordinates() {
    let club = Club::decl(&Config::default());
    assert!(club.contains("latitude?: string"));
    assert!(club.contains("longitude?: string"));
    assert_eq!(
        ::serde_json::to_value(Decimal::new(494, 1)).unwrap(),
        ::serde_json::json!("49.4")
    );
}

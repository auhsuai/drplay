use grammers_client::tl;
use grammers_client::InvocationError;

use crate::telegram::client::login::{map_invocation_error, parse_sent_code};
use crate::telegram::error::TelegramError;

#[test]
fn sent_code_types_map_to_frontend_contract() {
    let make = |code_type: tl::enums::auth::SentCodeType| tl::types::auth::SentCode {
        r#type: code_type,
        phone_code_hash: "hash".into(),
        next_type: Some(tl::enums::auth::CodeType::Sms),
        timeout: Some(60),
    };

    let app = parse_sent_code(make(tl::types::auth::SentCodeTypeApp { length: 5 }.into()));
    assert_eq!(app.code_type, "app");
    assert_eq!(app.code_length, 5);
    assert_eq!(app.timeout_secs, 60);
    assert_eq!(app.next_code_type.as_deref(), Some("sms"));
    assert_eq!(app.phone_code_hash, "hash");

    let email = parse_sent_code(make(
        tl::types::auth::SentCodeTypeEmailCode {
            apple_signin_allowed: false,
            google_signin_allowed: false,
            email_pattern: "a***@example.com".into(),
            length: 6,
            reset_available_period: None,
            reset_pending_date: None,
        }
        .into(),
    ));
    assert_eq!(email.code_type, "email");
    assert_eq!(email.code_length, 6);
    assert_eq!(email.email_pattern.as_deref(), Some("a***@example.com"));

    let unknown = parse_sent_code(make(
        tl::types::auth::SentCodeTypeFirebaseSms {
            nonce: None,
            play_integrity_project_id: None,
            play_integrity_nonce: None,
            receipt: None,
            push_timeout: None,
            length: 5,
        }
        .into(),
    ));
    assert_eq!(unknown.code_type, "unknown");
    assert_eq!(unknown.code_length, 5);
    assert!(unknown.email_pattern.is_none());
}

#[test]
fn rpc_errors_map_to_contract_codes() {
    let rpc = |name: &str, value: Option<u32>| {
        InvocationError::Rpc(grammers_client::sender::RpcError {
            code: 400,
            name: name.to_string(),
            value,
            caused_by: None,
        })
    };
    assert_eq!(
        map_invocation_error(rpc("PHONE_CODE_INVALID", None)),
        TelegramError::InvalidCode
    );
    assert_eq!(
        map_invocation_error(rpc("PHONE_CODE_EMPTY", None)),
        TelegramError::InvalidCode
    );
    assert_eq!(
        map_invocation_error(rpc("PHONE_CODE_EXPIRED", None)),
        TelegramError::CodeExpired
    );
    assert_eq!(
        map_invocation_error(rpc("PHONE_NUMBER_INVALID", None)),
        TelegramError::InvalidPhone
    );
    assert_eq!(
        map_invocation_error(rpc("AUTH_RESTART", None)),
        TelegramError::RestartRequired
    );
    assert_eq!(
        map_invocation_error(rpc("PHONE_NUMBER_UNOCCUPIED", None)),
        TelegramError::SignUpRequired
    );
    assert_eq!(
        map_invocation_error(rpc("SIGN_IN_FAILED", None)),
        TelegramError::ServerError
    );
    assert_eq!(
        map_invocation_error(rpc("FLOOD_WAIT", Some(17))),
        TelegramError::FloodWait { retry_after_secs: 17 }
    );
    assert_eq!(
        map_invocation_error(rpc("FLOOD_PREMIUM_WAIT", Some(30))),
        TelegramError::PremiumFloodWait { retry_after_secs: 30 }
    );
    assert_eq!(
        map_invocation_error(rpc("FILE_MIGRATE", Some(4))),
        TelegramError::FileMigrate { dc_id: 4 }
    );
    assert_eq!(
        map_invocation_error(rpc("FILE_REFERENCE_EXPIRED", None)),
        TelegramError::FileReferenceExpired
    );
    assert_eq!(
        map_invocation_error(rpc("FILE_REFERENCE_INVALID", None)),
        TelegramError::FileReferenceInvalid
    );
    assert_eq!(
        map_invocation_error(InvocationError::Dropped("x")),
        TelegramError::Network
    );
}

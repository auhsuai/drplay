use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TelegramError {
    NotConfigured,
    InvalidPhone,
    InvalidCode,
    CodeExpired,
    PasswordInvalid { hint: Option<String> },
    FloodWait { retry_after_secs: u64 },
    PremiumFloodWait { retry_after_secs: u64 },
    FileMigrate { dc_id: i32 },
    FileReferenceExpired,
    FileReferenceInvalid,
    Network,
    SignUpRequired,
    RestartRequired,
    ServerError,
    IoError,
}

impl TelegramError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotConfigured => "not_configured",
            Self::InvalidPhone => "invalid_phone",
            Self::InvalidCode => "invalid_code",
            Self::CodeExpired => "code_expired",
            Self::PasswordInvalid { .. } => "password_invalid",
            Self::FloodWait { .. } => "flood_wait",
            Self::PremiumFloodWait { .. } => "premium_flood_wait",
            Self::FileMigrate { .. } => "file_migrate",
            Self::FileReferenceExpired => "file_reference_expired",
            Self::FileReferenceInvalid => "file_reference_invalid",
            Self::Network => "network",
            Self::SignUpRequired => "sign_up_required",
            Self::RestartRequired => "restart_required",
            Self::ServerError => "server_error",
            Self::IoError => "io_error",
        }
    }
}

impl fmt::Display for TelegramError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured => write!(f, "Telegram login is not configured in this build"),
            Self::InvalidPhone => write!(f, "phone number is not a valid international number"),
            Self::InvalidCode => write!(f, "login code is invalid"),
            Self::CodeExpired => write!(f, "login code has expired"),
            Self::PasswordInvalid { .. } => write!(f, "two-factor password is invalid"),
            Self::FloodWait { retry_after_secs } => {
                write!(f, "Telegram asked to wait {retry_after_secs} seconds")
            }
            Self::PremiumFloodWait { retry_after_secs } => write!(
                f,
                "Telegram premium flood limit asked to wait {retry_after_secs} seconds"
            ),
            Self::FileMigrate { dc_id } => {
                write!(f, "the file must be fetched from datacenter {dc_id}")
            }
            Self::FileReferenceExpired => write!(f, "the Telegram file reference expired"),
            Self::FileReferenceInvalid => write!(f, "the Telegram file reference is invalid"),
            Self::Network => write!(f, "could not reach Telegram"),
            Self::SignUpRequired => write!(f, "this phone number needs an official Telegram client to sign up"),
            Self::RestartRequired => write!(f, "login flow must be restarted"),
            Self::ServerError => write!(f, "Telegram returned an unexpected response"),
            Self::IoError => write!(f, "could not persist Telegram local data"),
        }
    }
}

impl std::error::Error for TelegramError {}

/// Wire error returned to the frontend. Never carries phone, code, password,
/// phone_code_hash or session data.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramErrorPayload {
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub retry_after_secs: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub hint: Option<String>,
}

impl From<TelegramError> for TelegramErrorPayload {
    fn from(err: TelegramError) -> Self {
        let code = err.code().to_string();
        let (retry_after_secs, hint) = match err {
            TelegramError::FloodWait { retry_after_secs }
            | TelegramError::PremiumFloodWait { retry_after_secs } => {
                (Some(retry_after_secs), None)
            }
            TelegramError::PasswordInvalid { hint } => (None, hint),
            _ => (None, None),
        };
        Self {
            code,
            retry_after_secs,
            hint,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes_are_stable_and_unique() {
        let errors = [
            TelegramError::NotConfigured,
            TelegramError::InvalidPhone,
            TelegramError::InvalidCode,
            TelegramError::CodeExpired,
            TelegramError::PasswordInvalid { hint: None },
            TelegramError::FloodWait { retry_after_secs: 1 },
            TelegramError::PremiumFloodWait { retry_after_secs: 1 },
            TelegramError::FileMigrate { dc_id: 4 },
            TelegramError::FileReferenceExpired,
            TelegramError::FileReferenceInvalid,
            TelegramError::Network,
            TelegramError::SignUpRequired,
            TelegramError::RestartRequired,
            TelegramError::ServerError,
            TelegramError::IoError,
        ];
        let mut seen = std::collections::HashSet::new();
        for err in errors {
            assert!(seen.insert(err.code()));
            assert!(!err.to_string().is_empty());
        }
    }

    #[test]
    fn payload_serializes_camel_case_optional_fields() {
        let payload = TelegramErrorPayload::from(TelegramError::FloodWait {
            retry_after_secs: 17,
        });
        let json = serde_json::to_string(&payload).unwrap();
        assert_eq!(json, r#"{"code":"flood_wait","retryAfterSecs":17}"#);

        let payload = TelegramErrorPayload::from(TelegramError::PasswordInvalid {
            hint: Some("pet".to_string()),
        });
        let json = serde_json::to_string(&payload).unwrap();
        assert_eq!(json, r#"{"code":"password_invalid","hint":"pet"}"#);

        let payload = TelegramErrorPayload::from(TelegramError::Network);
        let json = serde_json::to_string(&payload).unwrap();
        assert_eq!(json, r#"{"code":"network"}"#);
    }
}

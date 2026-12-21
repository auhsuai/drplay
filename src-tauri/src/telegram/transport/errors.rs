use grammers_client::tl;
use grammers_client::InvocationError;

use super::super::scheduler::{
    CdnRedirect, CdnTransportError, FileRefKey, FileReference, TransportError, UploadError,
};
use super::cdn::map_file_hashes;
use super::traits::TransferDocumentMetadata;

const RPC_ERROR_RETRYABLE_MIN_CODE: i32 = 500;
const CDN_REDIRECT_KEY_BYTES_LOG: usize = 32;
const CDN_REDIRECT_IV_BYTES_LOG: usize = 16;

pub(super) fn map_transport_error(err: InvocationError) -> TransportError {
    match err {
        InvocationError::Rpc(rpc) => {
            log::warn!(
                "[telegram][transfer] rpc transport error code={} name={}",
                rpc.code,
                rpc.name
            );
            TransportError::Protocol(format!("{}:{}", rpc.code, rpc.name))
        }
        InvocationError::Io(_) | InvocationError::Transport(_) | InvocationError::Dropped(_) => {
            TransportError::Network
        }
        InvocationError::Session(_) | InvocationError::InvalidDc => TransportError::Unavailable,
        InvocationError::Deserialize(_) | InvocationError::Authentication(_) => {
            TransportError::Protocol("malformed response or auth failure".to_string())
        }
    }
}

pub(crate) fn parse_file_key(file_key: &str) -> Option<FileRefKey> {
    let mut parts = file_key.split(':');
    let prefix = parts.next()?;
    if prefix != "tg" {
        return None;
    }
    let peer_id = parts.next()?.parse::<i64>().ok()?;
    let message_id = parts.next()?.parse::<i32>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(FileRefKey {
        peer_id,
        message_id,
    })
}

fn jsonvalue_to_json(value: &tl::enums::Jsonvalue) -> serde_json::Value {
    use tl::enums::Jsonvalue;
    match value {
        Jsonvalue::JsonNull => serde_json::Value::Null,
        Jsonvalue::JsonBool(v) => serde_json::Value::Bool(v.value),
        Jsonvalue::JsonNumber(v) => {
            if v.value.is_finite()
                && v.value.fract() == 0.0
                && v.value >= i64::MIN as f64
                && v.value <= i64::MAX as f64
            {
                serde_json::Value::Number(serde_json::Number::from(v.value as i64))
            } else {
                serde_json::Number::from_f64(v.value)
                    .map(serde_json::Value::Number)
                    .unwrap_or(serde_json::Value::Null)
            }
        }
        Jsonvalue::JsonString(v) => serde_json::Value::String(v.value.clone()),
        Jsonvalue::JsonArray(v) => serde_json::Value::Array(
            v.value.iter().map(jsonvalue_to_json).collect(),
        ),
        Jsonvalue::JsonObject(v) => {
            let mut map = serde_json::Map::new();
            for entry in &v.value {
                let tl::enums::JsonobjectValue::JsonObjectValue(entry) = entry;
                map.insert(entry.key.clone(), jsonvalue_to_json(&entry.value));
            }
            serde_json::Value::Object(map)
        }
    }
}

pub(crate) fn jsonvalue_to_json_string(
    value: &tl::enums::Jsonvalue,
) -> Result<String, String> {
    serde_json::to_string(&jsonvalue_to_json(value)).map_err(|err| err.to_string())
}

pub(crate) fn dc_options_json_from_tl(options: &[tl::enums::DcOption]) -> String {
    let entries: Vec<serde_json::Value> = options
        .iter()
        .map(|option| {
            let tl::enums::DcOption::Option(option) = option;
            serde_json::json!({
                "id": option.id,
                "ip_address": option.ip_address,
                "port": option.port,
                "media_only": option.media_only,
                "static": option.r#static,
                "cdn": option.cdn,
                "tcpo_only": option.tcpo_only,
            })
        })
        .collect();
    serde_json::json!({ "dc_options": entries }).to_string()
}

pub(crate) fn map_upload_invocation_error(err: InvocationError) -> UploadError {
    match err {
        InvocationError::Rpc(rpc) => match rpc.name.as_str() {
            "FLOOD_WAIT" => UploadError::FloodWait {
                seconds: rpc.value.unwrap_or(0) as u64,
            },
            "FLOOD_PREMIUM_WAIT" => UploadError::PremiumFloodWait {
                seconds: rpc.value.unwrap_or(0) as u64,
            },
            "FILE_MIGRATE" => UploadError::FileMigrate {
                dc_id: rpc.value.unwrap_or(0) as i32,
            },
            "FILE_REFERENCE_EXPIRED" => UploadError::FileReferenceExpired,
            "FILE_REFERENCE_INVALID" => UploadError::FileReferenceInvalid,
            name => {
                if rpc.code >= RPC_ERROR_RETRYABLE_MIN_CODE {
                    log::warn!("[telegram][transfer] retryable rpc error code={} name={name}", rpc.code);
                    UploadError::Retryable
                } else {
                    log::warn!("[telegram][transfer] fatal rpc error code={} name={name}", rpc.code);
                    UploadError::Fatal
                }
            }
        },
        InvocationError::Io(_) | InvocationError::Transport(_) | InvocationError::Dropped(_) => {
            UploadError::Retryable
        }
        InvocationError::Session(_) | InvocationError::Deserialize(_) => UploadError::Retryable,
        InvocationError::InvalidDc | InvocationError::Authentication(_) => UploadError::Fatal,
    }
}

pub(crate) fn map_cdn_invocation_error(err: InvocationError) -> CdnTransportError {
    match err {
        InvocationError::Rpc(rpc) => match rpc.name.as_str() {
            "FILE_TOKEN_INVALID" => CdnTransportError::FileTokenInvalid,
            "REQUEST_TOKEN_INVALID" => CdnTransportError::RequestTokenInvalid,
            name => {
                if rpc.code >= RPC_ERROR_RETRYABLE_MIN_CODE || rpc.code == 420 {
                    log::warn!("[telegram][cdn] retryable rpc error code={} name={name}", rpc.code);
                    CdnTransportError::Retryable
                } else {
                    log::warn!("[telegram][cdn] fatal rpc error code={} name={name}", rpc.code);
                    CdnTransportError::Fatal
                }
            }
        },
        InvocationError::Io(_)
        | InvocationError::Transport(_)
        | InvocationError::Dropped(_)
        | InvocationError::Session(_)
        | InvocationError::Deserialize(_) => CdnTransportError::Retryable,
        InvocationError::InvalidDc | InvocationError::Authentication(_) => {
            CdnTransportError::Protocol("cdn dc unreachable or unauthorized".to_string())
        }
    }
}

pub(crate) fn cdn_redirect_from_tl(
    redirect: tl::types::upload::FileCdnRedirect,
) -> Result<CdnRedirect, UploadError> {
    let file_hashes = map_file_hashes(redirect.file_hashes)?;
    CdnRedirect::new(
        redirect.dc_id,
        redirect.file_token,
        &redirect.encryption_key,
        &redirect.encryption_iv,
        file_hashes,
    )
    .map_err(|err| {
        log::warn!(
            "[telegram][transfer] rejected fileCdnRedirect (key bytes {} vs {CDN_REDIRECT_KEY_BYTES_LOG}, iv bytes {} vs {CDN_REDIRECT_IV_BYTES_LOG}): {err}",
            redirect.encryption_key.len(),
            redirect.encryption_iv.len()
        );
        UploadError::Fatal
    })
}

pub(crate) fn metadata_from_tl_document(
    document: &tl::types::Document,
) -> Option<TransferDocumentMetadata> {
    let mut file_name = String::new();
    let mut duration_secs = 0u32;
    for attribute in &document.attributes {
        match attribute {
            tl::enums::DocumentAttribute::Filename(value) if file_name.is_empty() => {
                file_name = value.file_name.clone();
            }
            tl::enums::DocumentAttribute::Audio(value) => {
                duration_secs = u32::try_from(value.duration.max(0)).unwrap_or(0);
            }
            _ => {}
        }
    }
    if file_name.trim().is_empty() {
        file_name = format!("track_{}", document.id);
    }
    let size = u64::try_from(document.size.max(0)).unwrap_or(0);
    let bitrate_bps = if duration_secs > 0 {
        size.saturating_mul(8) / duration_secs as u64
    } else {
        0
    };
    Some(TransferDocumentMetadata {
        reference: FileReference {
            document_id: document.id,
            access_hash: document.access_hash,
            file_reference: document.file_reference.clone(),
            dc_id: document.dc_id,
        },
        file_name,
        mime_type: document.mime_type.clone(),
        size,
        duration_secs,
        bitrate_bps,
    })
}

use super::common::*;

// --- Real grammers transport helpers (pure, no network) ---

fn json_string(value: &str) -> tl::enums::Jsonvalue {
    tl::enums::Jsonvalue::JsonString(tl::types::JsonString {
        value: value.to_string(),
    })
}

fn json_object(entries: Vec<(&str, tl::enums::Jsonvalue)>) -> tl::enums::Jsonvalue {
    tl::enums::Jsonvalue::JsonObject(tl::types::JsonObject {
        value: entries
            .into_iter()
            .map(|(key, value)| {
                tl::enums::JsonobjectValue::JsonObjectValue(tl::types::JsonObjectValue {
                    key: key.to_string(),
                    value,
                })
            })
            .collect(),
    })
}

fn json_number(value: f64) -> tl::enums::Jsonvalue {
    tl::enums::Jsonvalue::JsonNumber(tl::types::JsonNumber { value })
}

fn json_bool(value: bool) -> tl::enums::Jsonvalue {
    tl::enums::Jsonvalue::JsonBool(tl::types::JsonBool { value })
}

#[test]
fn jsonvalue_conversion_feeds_runtime_limits_parser() {
    let app_config = json_object(vec![(
        "appConfig",
        json_object(vec![
            (
                "small_queue_max_active_operations_count",
                json_number(7.0),
            ),
            (
                "large_queue_max_active_operations_count",
                json_number(3.0),
            ),
            (
                "upload_premium_speedup_notify_period",
                json_string("111"),
            ),
            ("flag", json_bool(true)),
            (
                "list",
                tl::enums::Jsonvalue::JsonArray(tl::types::JsonArray {
                    value: vec![tl::enums::Jsonvalue::JsonNull],
                }),
            ),
        ]),
    )]);
    let json = jsonvalue_to_json_string(&app_config).expect("conversion");
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed["appConfig"]["small_queue_max_active_operations_count"], 7);
    assert_eq!(parsed["appConfig"]["flag"], true);
    assert!(parsed["appConfig"]["list"][0].is_null());
    assert!(parsed["appConfig"]["list"].is_array());

    let limits = RuntimeLimits::from_app_config_json(&json);
    assert_eq!(limits.small_queue_max_active, 7);
    assert_eq!(limits.large_queue_max_active, 3);
    assert_eq!(limits.premium_speedup_notify_period_secs, 111);

    let missing = jsonvalue_to_json_string(&tl::enums::Jsonvalue::JsonNull).unwrap();
    assert_eq!(missing, "null");
    assert_eq!(
        RuntimeLimits::from_app_config_json(&missing),
        RuntimeLimits::default()
    );
}

#[test]
fn dc_options_map_from_tl_and_filter_cdn_and_tcpo() {
    let opt = |id: i32, addr: &str, port: i32, media_only: bool, cdn: bool, tcpo_only: bool| {
        tl::enums::DcOption::Option(tl::types::DcOption {
            ipv6: false,
            media_only,
            tcpo_only,
            cdn,
            r#static: true,
            this_port_only: false,
            id,
            ip_address: addr.to_string(),
            port,
            secret: None,
        })
    };
    let options = vec![
        opt(2, "149.154.167.50", 443, false, false, false),
        opt(2, "149.154.167.51", 443, true, false, false),
        opt(203, "91.105.192.100", 443, false, true, false),
        opt(4, "149.154.167.91", 443, false, false, true),
    ];
    let json = dc_options_json_from_tl(&options);
    let parsed = crate::telegram::scheduler::parse_dc_options_json(&json);
    assert_eq!(parsed.len(), 2);
    let media = parsed.iter().find(|d| d.id == 2 && d.media_only).unwrap();
    assert_eq!(media.address, "149.154.167.51");
    assert_eq!(media.port, 443);
    assert!(media.is_static);
    assert_eq!(parsed.iter().find(|d| d.id == 2 && !d.media_only).unwrap().address, "149.154.167.50");
    assert!(parsed.iter().all(|d| d.id != 203 && d.id != 4));
}

fn rpc_err(code: i32, name: &str, value: Option<u32>) -> InvocationError {
    InvocationError::Rpc(grammers_client::sender::RpcError {
        code,
        name: name.to_string(),
        value,
        caused_by: None,
    })
}

#[test]
fn upload_and_cdn_rpc_errors_map_to_scheduler_variants() {
    assert_eq!(
        map_upload_invocation_error(rpc_err(420, "FLOOD_WAIT", Some(12))),
        UploadError::FloodWait { seconds: 12 }
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(420, "FLOOD_PREMIUM_WAIT", Some(30))),
        UploadError::PremiumFloodWait { seconds: 30 }
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(303, "FILE_MIGRATE", Some(4))),
        UploadError::FileMigrate { dc_id: 4 }
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(400, "FILE_REFERENCE_EXPIRED", None)),
        UploadError::FileReferenceExpired
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(400, "FILE_REFERENCE_INVALID", None)),
        UploadError::FileReferenceInvalid
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(500, "INTERNAL", None)),
        UploadError::Retryable
    );
    assert_eq!(
        map_upload_invocation_error(rpc_err(400, "LIMIT_INVALID", None)),
        UploadError::Fatal
    );
    assert_eq!(
        map_upload_invocation_error(InvocationError::Dropped("network")),
        UploadError::Retryable
    );

    assert_eq!(
        map_cdn_invocation_error(rpc_err(400, "FILE_TOKEN_INVALID", None)),
        CdnTransportError::FileTokenInvalid
    );
    assert_eq!(
        map_cdn_invocation_error(rpc_err(400, "REQUEST_TOKEN_INVALID", None)),
        CdnTransportError::RequestTokenInvalid
    );
    assert_eq!(
        map_cdn_invocation_error(rpc_err(420, "FLOOD_WAIT", Some(5))),
        CdnTransportError::Retryable
    );
    assert_eq!(
        map_cdn_invocation_error(InvocationError::Dropped("x")),
        CdnTransportError::Retryable
    );
    assert_eq!(
        map_cdn_invocation_error(rpc_err(400, "OTHER", None)),
        CdnTransportError::Fatal
    );
}

#[test]
fn cdn_redirect_tl_mapping_validates_key_and_iv() {
    let redirect = tl::types::upload::FileCdnRedirect {
        dc_id: 203,
        file_token: vec![1, 2, 3],
        encryption_key: vec![0x11; 32],
        encryption_iv: vec![0x22; 16],
        file_hashes: vec![tl::enums::FileHash::Hash(tl::types::FileHash {
            offset: 0,
            limit: 131072,
            hash: vec![0x33; 32],
        })],
    };
    let mapped = cdn_redirect_from_tl(redirect).expect("valid redirect");
    assert_eq!(mapped.dc_id, 203);
    assert_eq!(mapped.file_token, vec![1, 2, 3]);
    assert_eq!(mapped.encryption_key, [0x11; 32]);
    assert_eq!(mapped.encryption_iv, [0x22; 16]);
    assert_eq!(mapped.file_hashes.len(), 1);
    assert_eq!(mapped.file_hashes[0].offset, 0);
    assert_eq!(mapped.file_hashes[0].limit, 131072);
    assert_eq!(mapped.file_hashes[0].hash, vec![0x33; 32]);

    let bad = tl::types::upload::FileCdnRedirect {
        dc_id: 203,
        file_token: Vec::new(),
        encryption_key: vec![0u8; 31],
        encryption_iv: vec![0u8; 16],
        file_hashes: Vec::new(),
    };
    assert!(cdn_redirect_from_tl(bad).is_err());
}

#[test]
fn document_metadata_extracts_audio_fields_and_bitrate() {
    let attributes = vec![
        tl::enums::DocumentAttribute::Audio(tl::types::DocumentAttributeAudio {
            voice: false,
            duration: 200,
            title: Some("Song".to_string()),
            performer: Some("Artist".to_string()),
            waveform: None,
        }),
        tl::enums::DocumentAttribute::Filename(tl::types::DocumentAttributeFilename {
            file_name: "song.mp3".to_string(),
        }),
    ];
    let document = tl::types::Document {
        id: 55,
        access_hash: 66,
        file_reference: vec![7, 8],
        date: 0,
        mime_type: "audio/mpeg".to_string(),
        size: 4_000_000,
        thumbs: None,
        video_thumbs: None,
        dc_id: 2,
        attributes,
    };
    let meta = metadata_from_tl_document(&document).expect("document metadata");
    assert_eq!(
        meta.reference,
        FileReference {
            document_id: 55,
            access_hash: 66,
            file_reference: vec![7, 8],
            dc_id: 2,
        }
    );
    assert_eq!(meta.file_name, "song.mp3");
    assert_eq!(meta.mime_type, "audio/mpeg");
    assert_eq!(meta.size, 4_000_000);
    assert_eq!(meta.duration_secs, 200);
    assert_eq!(meta.bitrate_bps, 4_000_000 * 8 / 200);
    let _ = (BULK_PART_SIZE_BYTES, TransferRequest {
        file_key: String::new(),
        dc_id: 0,
        offset: 0,
        limit: 0,
        priority: Priority::P0,
        kind: RequestKind::Stream,
        file_bitrate_bps: 0,
        file_size: 0,
    });
    let _ = FileDownloadResult {
        path: String::new(),
        size: 0,
        resumed: false,
    };
    let _ = Duration::from_millis(1);
}

use std::time::Duration;

use grammers_client::session::types::PeerId;
use grammers_client::tl;

use super::super::*;

// ---------------------------------------------------------------------------
// Request / target parsing
// ---------------------------------------------------------------------------

#[test]
fn parse_target_peer_accepts_self_token_and_numeric_dialog_ids() {
    assert_eq!(parse_target_peer("self"), Some(PeerId::self_user()));
    assert_eq!(parse_target_peer(" SELF "), Some(PeerId::self_user()));
    assert_eq!(parse_target_peer("me"), Some(PeerId::self_user()));
    assert_eq!(parse_target_peer("42"), PeerId::user(42));
    assert_eq!(
        parse_target_peer("-1001234567890"),
        PeerId::channel(1234567890)
    );
    assert_eq!(parse_target_peer("-42"), PeerId::chat(42));
    assert_eq!(parse_target_peer(""), None);
    assert_eq!(parse_target_peer("0"), None);
    assert_eq!(parse_target_peer("not-a-peer"), None);
}

// ---------------------------------------------------------------------------
// Drive metadata parsing
// ---------------------------------------------------------------------------

#[test]
fn parse_drive_metadata_reads_size_string_or_number_and_requires_can_download() {
    let body = r#"{
        "id": "file-1",
        "name": "song.mp3",
        "size": "12345",
        "mimeType": "audio/mpeg",
        "capabilities": { "canDownload": true }
    }"#;
    let meta = parse_drive_metadata(body).expect("downloadable metadata");
    assert_eq!(meta.file_id, "file-1");
    assert_eq!(meta.name, "song.mp3");
    assert_eq!(meta.size, 12_345);
    assert_eq!(meta.mime_type, "audio/mpeg");

    let numeric = r#"{
        "id": "file-2",
        "name": "clip.bin",
        "size": 99,
        "capabilities": { "canDownload": true }
    }"#;
    let meta = parse_drive_metadata(numeric).expect("numeric size and missing mime");
    assert_eq!(meta.size, 99);
    assert_eq!(meta.mime_type, "application/octet-stream");

    let protected = r#"{
        "id": "file-3",
        "name": "secret.pdf",
        "size": "10",
        "mimeType": "application/pdf",
        "capabilities": { "canDownload": false }
    }"#;
    let error = parse_drive_metadata(protected).expect_err("protected file must be refused");
    assert_eq!(error.code(), "source_not_downloadable");

    let missing_capability = r#"{
        "id": "file-4",
        "name": "unknown.pdf",
        "size": "10",
        "mimeType": "application/pdf"
    }"#;
    assert_eq!(
        parse_drive_metadata(missing_capability)
            .expect_err("absent capability is not true")
            .code(),
        "source_not_downloadable"
    );

    assert_eq!(
        parse_drive_metadata("{not json")
            .expect_err("malformed")
            .code(),
        "drive_invalid_response"
    );
    let no_name = r#"{
        "id": "file-5",
        "size": "10",
        "capabilities": { "canDownload": true }
    }"#;
    assert_eq!(
        parse_drive_metadata(no_name).expect_err("name required").code(),
        "drive_invalid_response"
    );
}

#[test]
fn drive_urls_support_all_drives_and_validate_file_ids() {
    let meta_url = drive_metadata_url("https://www.googleapis.com", "abc_123-XYZ");
    assert_eq!(meta_url.path(), "/drive/v3/files/abc_123-XYZ");
    let query = meta_url.query().unwrap_or_default();
    assert!(query.contains("supportsAllDrives=true"));
    assert!(query.contains("capabilities(canDownload)"));

    let media_url = drive_media_url("https://www.googleapis.com", "abc_123-XYZ");
    assert_eq!(media_url.path(), "/drive/v3/files/abc_123-XYZ");
    let query = media_url.query().unwrap_or_default();
    assert!(query.contains("alt=media"));
    assert!(query.contains("supportsAllDrives=true"));

    assert!(is_valid_drive_file_id("abc_123-XYZ"));
    assert!(!is_valid_drive_file_id(""));
    assert!(!is_valid_drive_file_id("../evil"));
    assert!(!is_valid_drive_file_id("has space"));
    assert!(!is_valid_drive_file_id(&"a".repeat(129)));
}

// ---------------------------------------------------------------------------
// Chunk planning / limits
// ---------------------------------------------------------------------------

#[test]
fn plan_parts_splits_into_telegram_512k_parts_with_exact_last_part() {
    assert_eq!(plan_parts(0), Vec::new());

    let one = plan_parts(1);
    assert_eq!(one.len(), 1);
    assert_eq!(one[0], PartPlan { part: 0, offset: 0, len: 1 });

    let exact = plan_parts(u64::from(TELEGRAM_UPLOAD_PART_BYTES));
    assert_eq!(exact.len(), 1);
    assert_eq!(exact[0].len, TELEGRAM_UPLOAD_PART_BYTES);

    let two = plan_parts(u64::from(TELEGRAM_UPLOAD_PART_BYTES) + 100);
    assert_eq!(two.len(), 2);
    assert_eq!(two[1].offset, u64::from(TELEGRAM_UPLOAD_PART_BYTES));
    assert_eq!(two[1].len, 100);
    assert_eq!(two[1].part, 1);

    let max = plan_parts(MAX_PHASE1_FILE_BYTES);
    assert_eq!(
        max.last().map(|plan| plan.offset + u64::from(plan.len)),
        Some(MAX_PHASE1_FILE_BYTES)
    );
    assert!(max.len() <= 4096);
    for plan in &max {
        assert!(plan.len <= TELEGRAM_UPLOAD_PART_BYTES);
        assert!(plan.len > 0);
    }
}

#[test]
fn big_file_threshold_matches_grammers_ten_mib_boundary() {
    assert!(!is_big_file(0));
    assert!(!is_big_file(TELEGRAM_BIG_FILE_THRESHOLD_BYTES));
    assert!(is_big_file(TELEGRAM_BIG_FILE_THRESHOLD_BYTES + 1));
    assert_eq!(MAX_PHASE1_FILE_BYTES, 2 * 1024 * 1024 * 1024 - 1);
}

// ---------------------------------------------------------------------------
// Telegram RPC classification / retry policy
// ---------------------------------------------------------------------------

#[test]
fn classify_telegram_rpc_errors_covers_flood_forbidden_topic_auth_and_retryable() {
    let flood = classify_telegram_rpc_error(420, "FLOOD_WAIT", Some(37));
    assert_eq!(flood.code(), "flood_wait");
    assert_eq!(flood.retry_after_secs(), Some(37));
    assert!(matches!(flood, DriveTelegramCopyError::TelegramFloodWait { seconds: 37 }));

    let premium = classify_telegram_rpc_error(420, "FLOOD_PREMIUM_WAIT", Some(9));
    assert_eq!(premium.code(), "premium_flood_wait");
    assert_eq!(premium.retry_after_secs(), Some(9));

    let zero_wait = classify_telegram_rpc_error(420, "FLOOD_WAIT", None);
    assert_eq!(zero_wait.retry_after_secs(), Some(0));

    for name in [
        "CHAT_WRITE_FORBIDDEN",
        "CHAT_SEND_MEDIA_FORBIDDEN",
        "CHAT_ADMIN_REQUIRED",
        "CHAT_FORBIDDEN",
        "CHANNEL_PRIVATE",
        "USER_BANNED_IN_CHANNEL",
    ] {
        let error = classify_telegram_rpc_error(403, name, None);
        assert_eq!(error.code(), "telegram_forbidden", "{name}");
        assert!(!error.is_retryable());
    }

    for name in ["TOPIC_CLOSED", "TOPIC_DELETED", "MESSAGE_THREAD_ID_INVALID"] {
        let error = classify_telegram_rpc_error(400, name, None);
        assert_eq!(error.code(), "telegram_topic_invalid", "{name}");
        assert!(!error.is_retryable());
    }

    assert_eq!(
        classify_telegram_rpc_error(401, "AUTH_KEY_UNREGISTERED", None).code(),
        "telegram_auth"
    );
    assert_eq!(
        classify_telegram_rpc_error(400, "SESSION_REVOKED", None).code(),
        "telegram_auth"
    );

    let retryable = classify_telegram_rpc_error(500, "INTERNAL", None);
    assert_eq!(retryable.code(), "telegram_network");
    assert!(retryable.is_retryable());

    let fatal = classify_telegram_rpc_error(400, "FILE_PARTS_INVALID", None);
    assert_eq!(fatal.code(), "telegram_rpc_error");
    assert!(!fatal.is_retryable());

    // No secret ever enters the error text.
    let secret = classify_telegram_rpc_error(400, "CHAT_WRITE_FORBIDDEN", None);
    assert!(!secret.to_string().contains("tok-secret"));
}

#[test]
fn flood_wait_uses_exact_server_seconds_and_backoff_is_bounded() {
    assert_eq!(flood_wait_duration(7), Duration::from_secs(7));
    assert_eq!(flood_wait_duration(0), Duration::from_secs(0));
    assert_eq!(flood_wait_duration(u64::MAX), Duration::from_secs(u64::MAX));

    let tuning = DriveTelegramCopyTuning {
        max_attempts: 4,
        max_flood_waits: 3,
        backoff_base_ms: 1_000,
        backoff_max_ms: 60_000,
        progress_min_interval_ms: 200,
        ..DriveTelegramCopyTuning::default()
    };
    assert_eq!(backoff_delay_ms(0, Some(7), &tuning), 7_000);
    assert_eq!(backoff_delay_ms(5, Some(120), &tuning), 120_000);
    for attempt in 0..10u32 {
        let delay = backoff_delay_ms(attempt, None, &tuning);
        assert!(delay <= tuning.backoff_max_ms, "attempt {attempt} -> {delay}");
    }
    let small = backoff_delay_ms(0, None, &tuning);
    assert!((800..=1_200).contains(&small), "jittered base: {small}");
}

// ---------------------------------------------------------------------------
// Send permission evaluation
// ---------------------------------------------------------------------------

fn policy(kind: TargetPeerKind) -> ChatSendPolicy {
    ChatSendPolicy {
        kind,
        is_self: false,
        is_creator: false,
        is_broadcast: false,
        is_admin: false,
        admin_post_messages: false,
        has_left: false,
        banned_from_sending: false,
        members_banned_from_sending: false,
        is_forum: false,
    }
}

#[test]
fn send_permission_allows_saved_messages_and_refuses_channels_without_post_right() {
    let mut self_policy = policy(TargetPeerKind::User);
    self_policy.is_self = true;
    assert!(evaluate_send_permission(&self_policy, None).is_ok());
    assert_eq!(
        evaluate_send_permission(&self_policy, Some(5))
            .expect_err("user chat cannot have topic")
            .code(),
        "telegram_topic_invalid"
    );

    let mut broadcast = policy(TargetPeerKind::Channel);
    broadcast.is_broadcast = true;
    let error = evaluate_send_permission(&broadcast, None)
        .expect_err("regular member cannot post in broadcast channel");
    assert_eq!(error.code(), "telegram_forbidden");

    broadcast.is_admin = true;
    assert_eq!(
        evaluate_send_permission(&broadcast, None)
            .expect_err("admin without post_messages cannot post")
            .code(),
        "telegram_forbidden"
    );
    broadcast.admin_post_messages = true;
    assert!(evaluate_send_permission(&broadcast, None).is_ok());

    let mut creator = policy(TargetPeerKind::Channel);
    creator.is_broadcast = true;
    creator.is_creator = true;
    assert!(evaluate_send_permission(&creator, None).is_ok());
}

#[test]
fn send_permission_checks_group_restrictions_left_and_forum_topic() {
    let base = policy(TargetPeerKind::Group);
    assert!(evaluate_send_permission(&base, None).is_ok());
    assert_eq!(
        evaluate_send_permission(&base, Some(10))
            .expect_err("non-forum chat cannot have topic")
            .code(),
        "telegram_topic_invalid"
    );

    let mut forum = policy(TargetPeerKind::Group);
    forum.is_forum = true;
    assert!(evaluate_send_permission(&forum, Some(10)).is_ok());

    let mut left = policy(TargetPeerKind::Group);
    left.has_left = true;
    assert_eq!(
        evaluate_send_permission(&left, None).expect_err("left").code(),
        "telegram_forbidden"
    );

    let mut banned = policy(TargetPeerKind::Group);
    banned.banned_from_sending = true;
    assert_eq!(
        evaluate_send_permission(&banned, None).expect_err("banned").code(),
        "telegram_forbidden"
    );

    let mut members_banned = policy(TargetPeerKind::Group);
    members_banned.members_banned_from_sending = true;
    assert_eq!(
        evaluate_send_permission(&members_banned, None)
            .expect_err("default banned rights")
            .code(),
        "telegram_forbidden"
    );

    let mut admin = members_banned;
    admin.is_admin = true;
    assert!(evaluate_send_permission(&admin, None).is_ok());

    let mut creator = banned;
    creator.is_creator = true;
    assert!(
        evaluate_send_permission(&creator, None).is_err(),
        "explicit ban still blocks even creator"
    );
}

// ---------------------------------------------------------------------------
// TL payload builders
// ---------------------------------------------------------------------------

#[test]
fn build_send_media_request_targets_topic_via_top_msg_id_and_sets_filename() {
    let upload = UploadedFileRef::Small {
        id: 55,
        parts: 2,
        md5_checksum: "abc123".to_string(),
    };
    let request = build_send_media_request(
        tl::enums::InputPeer::PeerSelf,
        "song.mp3",
        "audio/mpeg",
        upload.clone(),
        777,
        Some(42),
    );
    assert_eq!(request.random_id, 777);
    assert_eq!(request.message, "");
    assert!(matches!(request.peer, tl::enums::InputPeer::PeerSelf));

    match request.reply_to {
        Some(tl::enums::InputReplyTo::Message(reply)) => {
            assert_eq!(reply.reply_to_msg_id, 42);
            assert_eq!(reply.top_msg_id, Some(42));
            assert_eq!(reply.reply_to_peer_id, None);
        }
        other => panic!("expected topic reply payload, got {other:?}"),
    }

    let tl::enums::InputMedia::UploadedDocument(document) = request.media else {
        panic!("expected uploaded document media");
    };
    assert_eq!(document.mime_type, "audio/mpeg");
    assert_eq!(document.thumb, None);
    assert!(!document.force_file);
    assert_eq!(
        document.file,
        tl::enums::InputFile::File(tl::types::InputFile {
            id: 55,
            parts: 2,
            name: "song.mp3".to_string(),
            md5_checksum: "abc123".to_string(),
        })
    );
    assert!(document.attributes.iter().any(|attr| matches!(
        attr,
        tl::enums::DocumentAttribute::Filename(name) if name.file_name == "song.mp3"
    )));
    assert!(
        !document
            .attributes
            .iter()
            .any(|attr| matches!(attr, tl::enums::DocumentAttribute::Audio(_))),
        "no thumbnail/duration attrs are invented"
    );
}

#[test]
fn build_send_media_request_without_topic_and_with_big_file() {
    let upload = UploadedFileRef::Big { id: 77, parts: 3 };
    let request = build_send_media_request(
        tl::enums::InputPeer::PeerSelf,
        "movie.mkv",
        "video/x-matroska",
        upload,
        888,
        None,
    );
    assert_eq!(request.reply_to, None);
    let tl::enums::InputMedia::UploadedDocument(document) = request.media else {
        panic!("expected uploaded document media");
    };
    assert_eq!(
        document.file,
        tl::enums::InputFile::Big(tl::types::InputFileBig {
            id: 77,
            parts: 3,
            name: "movie.mkv".to_string(),
        })
    );
    assert_eq!(document.mime_type, "video/x-matroska");
    assert!(document.attributes.iter().any(|attr| matches!(
        attr,
        tl::enums::DocumentAttribute::Filename(name) if name.file_name == "movie.mkv"
    )));
    assert!(document.attributes.iter().any(|attr| matches!(
        attr,
        tl::enums::DocumentAttribute::Video(video)
            if video.supports_streaming && video.duration == 0.0 && video.w == 0 && video.h == 0
    )));
}

#[test]
fn build_send_media_request_adds_video_attribute_for_mp4_and_skips_it_for_audio() {
    let video = build_send_media_request(
        tl::enums::InputPeer::PeerSelf,
        "clip.mp4",
        "application/octet-stream",
        UploadedFileRef::Big { id: 78, parts: 1 },
        889,
        None,
    );
    let tl::enums::InputMedia::UploadedDocument(document) = video.media else {
        panic!("expected uploaded document media");
    };
    assert!(document.attributes.iter().any(|attr| matches!(
        attr,
        tl::enums::DocumentAttribute::Filename(name) if name.file_name == "clip.mp4"
    )));
    assert_eq!(
        document
            .attributes
            .iter()
            .filter(|attr| matches!(attr, tl::enums::DocumentAttribute::Video(_)))
            .count(),
        1
    );

    let audio = build_send_media_request(
        tl::enums::InputPeer::PeerSelf,
        "song.flac",
        "audio/flac",
        UploadedFileRef::Big { id: 79, parts: 1 },
        890,
        None,
    );
    let tl::enums::InputMedia::UploadedDocument(audio_doc) = audio.media else {
        panic!("expected uploaded document media");
    };
    assert!(!audio_doc
        .attributes
        .iter()
        .any(|attr| matches!(attr, tl::enums::DocumentAttribute::Video(_))));
    assert!(!audio_doc
        .attributes
        .iter()
        .any(|attr| matches!(attr, tl::enums::DocumentAttribute::Audio(_))));
}

// ---------------------------------------------------------------------------
// Sent message id extraction
// ---------------------------------------------------------------------------

fn raw_message(id: i32, out: bool) -> tl::enums::Message {
    tl::enums::Message::Message(tl::types::Message {
        out,
        mentioned: false,
        media_unread: false,
        silent: false,
        post: false,
        from_scheduled: false,
        legacy: false,
        edit_hide: false,
        pinned: false,
        noforwards: false,
        invert_media: false,
        offline: false,
        video_processing_pending: false,
        paid_suggested_post_stars: false,
        paid_suggested_post_ton: false,
        id,
        from_id: None,
        from_boosts_applied: None,
        from_rank: None,
        peer_id: tl::enums::Peer::User(tl::types::PeerUser { user_id: 1 }),
        saved_peer_id: None,
        fwd_from: None,
        via_bot_id: None,
        via_business_bot_id: None,
        guestchat_via_from: None,
        reply_to: None,
        date: 0,
        message: String::new(),
        media: None,
        reply_markup: None,
        entities: None,
        views: None,
        forwards: None,
        replies: None,
        edit_date: None,
        post_author: None,
        grouped_id: None,
        reactions: None,
        restriction_reason: None,
        ttl_period: None,
        quick_reply_shortcut_id: None,
        effect: None,
        factcheck: None,
        report_delivery_until_date: None,
        paid_message_stars: None,
        suggested_post: None,
        schedule_repeat_period: None,
        summary_from_language: None,
        rich_message: None,
    })
}

#[test]
fn extract_sent_message_id_supports_short_sent_updates_and_message_id_match() {
    let short = tl::enums::Updates::UpdateShortSentMessage(tl::types::UpdateShortSentMessage {
        out: true,
        id: 321,
        pts: 0,
        pts_count: 0,
        date: 0,
        media: None,
        entities: None,
        ttl_period: None,
    });
    assert_eq!(extract_sent_message_id(&short, 999), Some(321));

    let updates = tl::enums::Updates::Updates(tl::types::Updates {
        updates: vec![tl::enums::Update::MessageId(tl::types::UpdateMessageId {
            id: 654,
            random_id: 111,
        })],
        users: Vec::new(),
        chats: Vec::new(),
        date: 0,
        seq: 0,
    });
    assert_eq!(extract_sent_message_id(&updates, 111), Some(654));
    assert_eq!(
        extract_sent_message_id(&updates, 222),
        None,
        "mismatched random_id must not be accepted"
    );

    let new_message = tl::enums::Updates::Updates(tl::types::Updates {
        updates: vec![tl::enums::Update::NewMessage(tl::types::UpdateNewMessage {
            message: raw_message(777, true),
            pts: 0,
            pts_count: 0,
        })],
        users: Vec::new(),
        chats: Vec::new(),
        date: 0,
        seq: 0,
    });
    assert_eq!(extract_sent_message_id(&new_message, 111), Some(777));

    let inbound_only = tl::enums::Updates::Updates(tl::types::Updates {
        updates: vec![tl::enums::Update::NewMessage(tl::types::UpdateNewMessage {
            message: raw_message(778, false),
            pts: 0,
            pts_count: 0,
        })],
        users: Vec::new(),
        chats: Vec::new(),
        date: 0,
        seq: 0,
    });
    assert_eq!(extract_sent_message_id(&inbound_only, 111), None);

    let zero = tl::enums::Updates::UpdateShortSentMessage(tl::types::UpdateShortSentMessage {
        out: true,
        id: 0,
        pts: 0,
        pts_count: 0,
        date: 0,
        media: None,
        entities: None,
        ttl_period: None,
    });
    assert_eq!(extract_sent_message_id(&zero, 999), None);

    let empty = tl::enums::Updates::Updates(tl::types::Updates {
        updates: Vec::new(),
        users: Vec::new(),
        chats: Vec::new(),
        date: 0,
        seq: 0,
    });
    assert_eq!(extract_sent_message_id(&empty, 999), None);
}

#[test]
fn error_dto_serializes_camel_case_and_never_carries_the_token() {
    let error = DriveTelegramCopyError::TelegramForbidden {
        detail: "CHAT_WRITE_FORBIDDEN".to_string(),
    };
    let dto = DriveTelegramCopyErrorDto::from(&error);
    let json = serde_json::to_value(&dto).expect("serialize dto");
    assert_eq!(json["code"], "telegram_forbidden");
    assert_eq!(
        json["message"],
        "telegram_forbidden: telegram refused the send: CHAT_WRITE_FORBIDDEN"
    );
    assert!(!dto.message.contains("tok-secret"));
    assert!(json.get("retryAfterSecs").is_some());

    let flood = DriveTelegramCopyErrorDto::from(&DriveTelegramCopyError::TelegramFloodWait {
        seconds: 12,
    });
    assert_eq!(flood.retry_after_secs, Some(12));
    assert_eq!(flood.code, "flood_wait");

    let progress = DriveTelegramCopyProgress::Uploading {
        copy_id: "c1".to_string(),
        uploaded: 5,
        total: 10,
        percent: Some(50),
        speed_bytes_per_sec: Some(100),
        paused: false,
        part_index: None,
        part_count: None,
    };
    let json = serde_json::to_value(&progress).expect("serialize progress");
    assert_eq!(json["stage"], "uploading");
    assert_eq!(json["copyId"], "c1");
    assert_eq!(json["speedBytesPerSec"], 100);
}

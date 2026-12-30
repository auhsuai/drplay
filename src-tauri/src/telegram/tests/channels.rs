use super::common::*;
use crate::telegram::config::TelegramConfig;
use crate::telegram::error::{TelegramError, TelegramErrorPayload};
use crate::telegram::types::{
    DialogEntry, DialogPeerKind, TelegramAudioPage, TelegramAudioTrack, TelegramChat,
    TelegramCodeRequestResult, TelegramForumTopic,
};

#[tokio::test]
async fn list_joined_chats_filters_users_and_maps_channels_and_groups() {
    let server = FakeServer::new();
    let (service, root) = make_service("list_chats", enabled_config(), &server);
    login_service(&service).await;
    server.lock().dialogs = vec![
        DialogEntry {
            peer_id: "777".to_string(),
            title: "Some Bot".to_string(),
            kind: DialogPeerKind::User,
            username: Some("bot".to_string()),
            forum: false,
        },
        DialogEntry {
            peer_id: "-1001234567890".to_string(),
            title: "Music Channel".to_string(),
            kind: DialogPeerKind::Channel,
            username: Some(" music_ch ".to_string()),
            forum: false,
        },
        DialogEntry {
            peer_id: "-1009876543210".to_string(),
            title: "Megagroup Chat".to_string(),
            kind: DialogPeerKind::Group,
            username: None,
            forum: false,
        },
        DialogEntry {
            peer_id: "-42".to_string(),
            title: "   ".to_string(),
            kind: DialogPeerKind::Group,
            username: Some("  ".to_string()),
            forum: false,
        },
        DialogEntry {
            peer_id: "-1001111111111".to_string(),
            title: "Tiệm Nhạc Nhỏ DSD".to_string(),
            kind: DialogPeerKind::Group,
            username: None,
            forum: true,
        },
    ];

    let chats = service.list_joined_chats().await.unwrap();
    assert_eq!(chats.len(), 4);
    assert_eq!(chats[0].peer_id, "-1001234567890");
    assert_eq!(chats[0].title, "Music Channel");
    assert_eq!(chats[0].kind, "channel");
    assert_eq!(chats[0].username.as_deref(), Some("music_ch"));
    assert!(!chats[0].forum);
    assert_eq!(chats[1].peer_id, "-1009876543210");
    assert_eq!(chats[1].title, "Megagroup Chat");
    assert_eq!(chats[1].kind, "group");
    assert_eq!(chats[1].username, None);
    assert!(!chats[1].forum);
    assert_eq!(chats[2].peer_id, "-42");
    assert_eq!(chats[2].kind, "group");
    assert_eq!(chats[2].username, None);
    assert!(!chats[2].forum);
    assert!(!chats[2].title.trim().is_empty());
    assert_eq!(chats[3].peer_id, "-1001111111111");
    assert_eq!(chats[3].kind, "group");
    assert!(chats[3].forum);
    assert!(chats.iter().all(|chat| chat.peer_id != "777"));
    assert_eq!(server.lock().dialogs_calls, 1);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn forum_chat_flag_and_forum_topic_dtos_serialize_camel_case() {
    let chat = TelegramChat {
        peer_id: "-1001111111111".to_string(),
        title: "Tiệm Nhạc Nhỏ DSD".to_string(),
        kind: "group".to_string(),
        username: None,
        forum: true,
    };
    let chat_json = serde_json::to_value(&chat).unwrap();
    assert_eq!(chat_json["forum"], true);
    assert_eq!(chat_json["peerId"], "-1001111111111");
    assert!(chat_json.get("peer_id").is_none());

    let topic = TelegramForumTopic {
        id: 2,
        title: "NHẠC TẾT".to_string(),
        icon_color: 16766590,
        icon_emoji_id: Some("5343456789012345678".to_string()),
        closed: true,
        hidden: true,
    };
    let topic_json = serde_json::to_value(&topic).unwrap();
    assert_eq!(topic_json["id"], 2);
    assert_eq!(topic_json["title"], "NHẠC TẾT");
    assert_eq!(topic_json["iconColor"], 16766590);
    assert_eq!(topic_json["iconEmojiId"], "5343456789012345678");
    assert_eq!(topic_json["closed"], true);
    assert_eq!(topic_json["hidden"], true);
    assert!(topic_json.get("icon_color").is_none());
    assert!(topic_json.get("icon_emoji_id").is_none());
}

#[tokio::test]
async fn list_forum_topics_forwards_peer_returns_topics_and_maps_flood_wait() {
    let server = FakeServer::new();
    let (service, root) = make_service("forum_topics", enabled_config(), &server);
    login_service(&service).await;
    server.lock().forum_topics = vec![
        TelegramForumTopic {
            id: 1,
            title: "General".to_string(),
            icon_color: 7322096,
            icon_emoji_id: None,
            closed: false,
            hidden: false,
        },
        TelegramForumTopic {
            id: 2,
            title: "NHẠC TẾT".to_string(),
            icon_color: 16766590,
            icon_emoji_id: Some("5343456789012345678".to_string()),
            closed: true,
            hidden: true,
        },
    ];

    let topics = service.list_forum_topics("-1001111111111").await.unwrap();
    assert_eq!(topics.len(), 2);
    assert_eq!(topics[0].title, "General");
    assert_eq!(topics[1].title, "NHẠC TẾT");
    assert_eq!(
        topics[1].icon_emoji_id.as_deref(),
        Some("5343456789012345678")
    );
    assert!(topics[1].closed);
    assert!(topics[1].hidden);
    assert_eq!(
        server.lock().last_forum_topics_peer.as_deref(),
        Some("-1001111111111")
    );

    server.lock().forum_topics_error = Some(TelegramError::FloodWait {
        retry_after_secs: 23,
    });
    let err = service
        .list_forum_topics("-1001111111111")
        .await
        .unwrap_err();
    assert_eq!(
        err,
        TelegramError::FloodWait {
            retry_after_secs: 23
        }
    );
    let payload = TelegramErrorPayload::from(err);
    assert_eq!(payload.code, "flood_wait");
    assert_eq!(payload.retry_after_secs, Some(23));
    assert_eq!(
        serde_json::to_string(&payload).unwrap(),
        r#"{"code":"flood_wait","retryAfterSecs":23}"#
    );
    assert_eq!(server.lock().forum_topics_calls, 2);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn fetch_audio_page_forwards_cursor_and_returns_page() {
    let server = FakeServer::new();
    let (service, root) = make_service("audio_page", enabled_config(), &server);
    login_service(&service).await;
    let track = TelegramAudioTrack {
        peer_id: "-1001234567890".to_string(),
        message_id: 501,
        title: "Song".to_string(),
        performer: "Artist".to_string(),
        duration_secs: 215,
        file_name: "song.mp3".to_string(),
        file_size: 4_200_000,
        topic_id: None,
        modified_time: 1_700_000_000,
        mime_type: None,
    };
    server.lock().audio_page = TelegramAudioPage {
        tracks: vec![track.clone()],
        next_offset_id: Some(555),
    };

    let page = service
        .fetch_audio_page("-1001234567890", Some(900), None, None)
        .await
        .unwrap();
    assert_eq!(page.tracks, vec![track]);
    assert_eq!(page.next_offset_id, Some(555));
    assert_eq!(
        server.lock().last_audio_call,
        Some(("-1001234567890".to_string(), Some(900), None, None))
    );

    let _ = service
        .fetch_audio_page("-1001234567890", None, Some(500), None)
        .await
        .unwrap();
    assert_eq!(
        server.lock().last_audio_call,
        Some(("-1001234567890".to_string(), None, Some(500), None))
    );
    let _ = std::fs::remove_dir_all(&root);
}

fn test_track(
    peer_id: &str,
    message_id: i32,
    title: &str,
    topic_id: Option<i32>,
) -> TelegramAudioTrack {
    TelegramAudioTrack {
        peer_id: peer_id.to_string(),
        message_id,
        title: title.to_string(),
        performer: "Artist".to_string(),
        duration_secs: 120,
        file_name: format!("{message_id}.mp3"),
        file_size: 1_000,
        topic_id,
        modified_time: 1_700_000_000,
        mime_type: None,
    }
}

#[tokio::test]
async fn per_topic_audio_scan_isolates_topics_and_passes_topic_id() {
    let server = FakeServer::new();
    let (service, root) = make_service("audio_topics", enabled_config(), &server);
    login_service(&service).await;
    let peer = "-1001111111111";
    let general_track = test_track(peer, 101, "General Song", Some(1));
    let tet_track = test_track(peer, 201, "Nhạc Tết Song", Some(2));
    let flat_track = test_track(peer, 301, "Flat Song", None);
    server.lock().audio_topic_pages = vec![
        (
            Some(1),
            TelegramAudioPage {
                tracks: vec![general_track.clone()],
                next_offset_id: Some(101),
            },
        ),
        (
            Some(2),
            TelegramAudioPage {
                tracks: vec![tet_track.clone()],
                next_offset_id: Some(201),
            },
        ),
        (
            None,
            TelegramAudioPage {
                tracks: vec![flat_track.clone()],
                next_offset_id: None,
            },
        ),
    ];

    // General topic (id 1) and a named topic return distinct tracks.
    let general = service
        .fetch_audio_page(peer, Some(900), None, Some(1))
        .await
        .unwrap();
    assert_eq!(general.tracks, vec![general_track.clone()]);
    assert_eq!(general.next_offset_id, Some(101));
    assert_eq!(
        server.lock().last_audio_call,
        Some((peer.to_string(), Some(900), None, Some(1)))
    );

    let tet = service
        .fetch_audio_page(peer, None, None, Some(2))
        .await
        .unwrap();
    assert_eq!(tet.tracks, vec![tet_track.clone()]);
    assert_eq!(tet.next_offset_id, Some(201));
    assert_eq!(
        server.lock().last_audio_call,
        Some((peer.to_string(), None, None, Some(2)))
    );
    assert_ne!(general.tracks[0].message_id, tet.tracks[0].message_id);

    // Non-forum / flat scan keeps topic_id absent.
    let flat = service
        .fetch_audio_page(peer, None, None, None)
        .await
        .unwrap();
    assert_eq!(flat.tracks, vec![flat_track]);
    assert_eq!(
        server.lock().last_audio_call,
        Some((peer.to_string(), None, None, None))
    );
    assert_eq!(flat.tracks[0].topic_id, None);

    let json = serde_json::to_value(&general).unwrap();
    assert_eq!(json["tracks"][0]["topicId"], 1);
    let json = serde_json::to_value(&tet).unwrap();
    assert_eq!(json["tracks"][0]["topicId"], 2);
    let json = serde_json::to_value(&flat).unwrap();
    assert!(json["tracks"][0]["topicId"].is_null());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn channel_commands_return_flood_wait_without_retry() {
    let server = FakeServer::new();
    let (service, root) = make_service("channel_flood", enabled_config(), &server);
    login_service(&service).await;

    server.lock().dialogs_error = Some(TelegramError::FloodWait {
        retry_after_secs: 17,
    });
    let err = service.list_joined_chats().await.unwrap_err();
    assert_eq!(
        err,
        TelegramError::FloodWait {
            retry_after_secs: 17
        }
    );
    let payload = TelegramErrorPayload::from(err);
    assert_eq!(payload.code, "flood_wait");
    assert_eq!(payload.retry_after_secs, Some(17));
    assert_eq!(
        serde_json::to_string(&payload).unwrap(),
        r#"{"code":"flood_wait","retryAfterSecs":17}"#
    );
    assert_eq!(server.lock().dialogs_calls, 1);

    server.lock().audio_error = Some(TelegramError::FloodWait {
        retry_after_secs: 9,
    });
    let err = service
        .fetch_audio_page("-1001234567890", Some(900), None, None)
        .await
        .unwrap_err();
    assert_eq!(
        err,
        TelegramError::FloodWait {
            retry_after_secs: 9
        }
    );
    let payload = TelegramErrorPayload::from(err);
    assert_eq!(payload.code, "flood_wait");
    assert_eq!(payload.retry_after_secs, Some(9));
    assert_eq!(server.lock().audio_calls, 1);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn channel_commands_require_connected_session() {
    let server = FakeServer::new();
    let (service, root) = make_service("channel_signed_out", enabled_config(), &server);
    let err = service.list_joined_chats().await.unwrap_err();
    assert_eq!(err, TelegramError::RestartRequired);
    assert_eq!(
        serde_json::to_string(&TelegramErrorPayload::from(err)).unwrap(),
        r#"{"code":"restart_required"}"#
    );
    let err = service
        .fetch_audio_page("-1001234567890", None, None, None)
        .await
        .unwrap_err();
    assert_eq!(err, TelegramError::RestartRequired);
    assert_eq!(server.lock().dialogs_calls, 0);
    assert_eq!(server.lock().audio_calls, 0);
    assert_eq!(
        service
            .list_forum_topics("-1001234567890")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(server.lock().forum_topics_calls, 0);

    login_service(&service).await;
    let _ = service.logout().await;
    assert_eq!(
        service.list_joined_chats().await.unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(
        service
            .fetch_audio_page("-1001234567890", None, None, None)
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(
        service
            .list_forum_topics("-1001234567890")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );

    let (disabled, disabled_root) = make_service(
        "channel_not_configured",
        TelegramConfig::disabled(),
        &server,
    );
    assert_eq!(
        disabled.list_joined_chats().await.unwrap_err(),
        TelegramError::NotConfigured
    );
    assert_eq!(
        disabled
            .fetch_audio_page("-1001234567890", None, None, None)
            .await
            .unwrap_err(),
        TelegramError::NotConfigured
    );
    assert_eq!(
        disabled
            .list_forum_topics("-1001234567890")
            .await
            .unwrap_err(),
        TelegramError::NotConfigured
    );
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&disabled_root);
}

#[test]
fn channel_wire_types_serialize_camel_case_with_string_peer_id() {
    let page = TelegramAudioPage {
        tracks: vec![TelegramAudioTrack {
            peer_id: "-1001234567890123".to_string(),
            message_id: 501,
            title: "Song".to_string(),
            performer: "Artist".to_string(),
            duration_secs: 215,
            file_name: "song.mp3".to_string(),
            file_size: 4_200_000,
            topic_id: Some(7),
            modified_time: 1_700_000_500,
            mime_type: None,
        }],
        next_offset_id: Some(555),
    };
    let json = serde_json::to_value(&page).unwrap();
    assert_eq!(json["nextOffsetId"], 555);
    let track = &json["tracks"][0];
    assert_eq!(track["peerId"], "-1001234567890123");
    assert!(track["peerId"].is_string());
    assert_eq!(track["messageId"], 501);
    assert_eq!(track["title"], "Song");
    assert_eq!(track["performer"], "Artist");
    assert_eq!(track["durationSecs"], 215);
    assert_eq!(track["fileName"], "song.mp3");
    assert_eq!(track["fileSize"], 4_200_000);
    assert_eq!(track["topicId"], 7);
    assert_eq!(track["modifiedTime"], 1_700_000_500);
    assert!(track.get("peer_id").is_none());
    assert!(track.get("message_id").is_none());
    assert!(track.get("duration_secs").is_none());
    assert!(track.get("file_name").is_none());
    assert!(track.get("file_size").is_none());
    assert!(track.get("topic_id").is_none());
    assert!(track.get("modified_time").is_none());

    let empty = serde_json::to_string(&TelegramAudioPage {
        tracks: Vec::new(),
        next_offset_id: None,
    })
    .unwrap();
    assert_eq!(empty, r#"{"tracks":[],"nextOffsetId":null}"#);
}

#[test]
fn code_request_result_serializes_camel_case() {
    let result = TelegramCodeRequestResult {
        flow_id: "f".to_string(),
        code_type: "email".to_string(),
        code_length: 6,
        timeout_secs: 45,
        next_code_type: Some("sms".to_string()),
        email_pattern: Some("a***@b.c".to_string()),
    };
    let json = serde_json::to_value(&result).unwrap();
    assert_eq!(json["flowId"], "f");
    assert_eq!(json["codeType"], "email");
    assert_eq!(json["codeLength"], 6);
    assert_eq!(json["timeoutSecs"], 45);
    assert_eq!(json["nextCodeType"], "sms");
    assert_eq!(json["emailPattern"], "a***@b.c");
    assert!(json.get("phoneCodeHash").is_none());
}

#[tokio::test]
async fn fetch_manifest_page_forwards_cursors_and_returns_items() {
    let server = FakeServer::new();
    let (service, root) = make_service("manifest_page", enabled_config(), &server);
    login_service(&service).await;
    let item = crate::telegram::library::TelegramManifestItem {
        peer_id: "-1001234567890".to_string(),
        message_id: 77,
        topic_id: Some(7),
        file_name: "movie.mkv.drplay-manifest.json".to_string(),
        modified_time: 1_700_000_000,
        status: "ok".to_string(),
        error_code: None,
        error_detail: None,
        original_name: Some("movie.mkv".to_string()),
        total_size: 30,
        mime_type: Some("video/x-matroska".to_string()),
        sha256: Some("a".repeat(64)),
        manifest_peer_id: Some("self".to_string()),
        manifest_topic_id: Some(7),
        created_at: Some("2026-01-01T00:00:00.000Z".to_string()),
        parts: vec![crate::telegram::library::TelegramManifestPartStatus {
            index: 1,
            file_name: "movie.mkv.001".to_string(),
            size: 30,
            sha256: "b".repeat(64),
            message_id: 76,
            status: "ok".to_string(),
            reason: None,
        }],
        part_message_ids: vec![76],
    };
    server.lock().manifest_page = crate::telegram::library::TelegramManifestPage {
        manifests: vec![item],
        media_tracks: Vec::new(),
        next_offset_id: Some(50),
    };
    let page = service
        .fetch_manifest_page("-1001234567890", Some(900), Some(500), Some(7))
        .await
        .unwrap();
    assert_eq!(page.next_offset_id, Some(50));
    assert_eq!(page.manifests.len(), 1);
    assert_eq!(page.manifests[0].original_name.as_deref(), Some("movie.mkv"));
    assert_eq!(
        server.lock().last_manifest_call,
        Some((
            "-1001234567890".to_string(),
            Some(900),
            Some(500),
            Some(7)
        ))
    );

    server.lock().manifest_error = Some(TelegramError::Network);
    let err = service
        .fetch_manifest_page("-1001234567890", None, None, None)
        .await
        .unwrap_err();
    assert_eq!(err, TelegramError::Network);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn manifest_page_serializes_camel_case() {
    let page = crate::telegram::library::TelegramManifestPage {
        manifests: vec![crate::telegram::library::TelegramManifestItem {
            peer_id: "-1001".to_string(),
            message_id: 2,
            topic_id: None,
            file_name: "m.drplay-manifest.json".to_string(),
            modified_time: 10,
            status: "invalid".to_string(),
            error_code: Some("invalid_json".to_string()),
            error_detail: Some("bad".to_string()),
            original_name: Some("m".to_string()),
            total_size: 0,
            mime_type: None,
            sha256: None,
            manifest_peer_id: None,
            manifest_topic_id: None,
            created_at: None,
            parts: Vec::new(),
            part_message_ids: vec![1],
        }],
        media_tracks: Vec::new(),
        next_offset_id: Some(2),
    };
    let json = serde_json::to_value(&page).unwrap();
    assert_eq!(json["nextOffsetId"], 2);
    let item = &json["manifests"][0];
    assert_eq!(item["peerId"], "-1001");
    assert_eq!(item["messageId"], 2);
    assert_eq!(item["fileName"], "m.drplay-manifest.json");
    assert_eq!(item["errorCode"], "invalid_json");
    assert_eq!(item["partMessageIds"], serde_json::json!([1]));
    assert!(item.get("peer_id").is_none());
}

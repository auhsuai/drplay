use super::common::*;
use crate::telegram::config::TelegramConfig;
use crate::telegram::error::{TelegramError, TelegramErrorPayload};
use crate::telegram::service::TelegramService;
use crate::telegram::types::{TelegramSignInResult, TelegramStatus};

#[tokio::test]
async fn phone_code_two_factor_reaches_connected() {
    let server = FakeServer::new();
    server.set_password("s3cret", Some("pet"));
    let (service, root) = make_service("full_login", enabled_config(), &server);

    let status = service.status();
    assert!(status.available);
    assert!(!status.connected);
    assert!(status.profile.is_none());

    let requested = service.request_code("+1 234-567-8901").await.unwrap();
    assert!(!requested.flow_id.is_empty());
    assert_eq!(requested.code_type, "sms");
    assert_eq!(requested.code_length, 5);
    assert_eq!(requested.timeout_secs, 60);
    assert_eq!(requested.next_code_type.as_deref(), Some("sms"));
    assert!(requested.email_pattern.is_none());
    assert_eq!(server.lock().last_phone.as_deref(), Some("+12345678901"));

    let step = service.sign_in(&requested.flow_id, "12345").await.unwrap();
    match step {
        TelegramSignInResult::PasswordRequired { hint } => {
            assert_eq!(hint.as_deref(), Some("pet"));
        }
        _ => panic!("expected password_required"),
    }

    let profile = expect_connected(
        service
            .check_password(&requested.flow_id, "s3cret")
            .await
            .unwrap(),
    );
    assert_eq!(profile.id, 42);
    assert_eq!(profile.first_name.as_deref(), Some("Ada"));
    assert_eq!(profile.last_name.as_deref(), Some("Lovelace"));
    assert_eq!(profile.full_name, "Ada Lovelace");
    assert_eq!(profile.username.as_deref(), Some("ada"));
    assert_eq!(
        profile.avatar_data_url.as_deref(),
        Some("data:image/jpeg;base64,/9j/2Q==")
    );

    let status = service.status();
    assert!(status.available);
    assert!(status.connected);
    assert_eq!(status.profile, Some(profile));
    assert!(root.join("session.json").exists());
    assert!(root.join("profile.json").exists());
    assert!(root.join("avatar.bin").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn wrong_code_then_correct_code_succeeds() {
    let server = FakeServer::new();
    let (service, root) = make_service("wrong_code", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let err = service
        .sign_in(&requested.flow_id, "00000")
        .await
        .unwrap_err();
    assert_eq!(err, TelegramError::InvalidCode);
    assert_eq!(TelegramErrorPayload::from(err).code, "invalid_code");

    let profile = expect_connected(
        service
            .sign_in(&requested.flow_id, "12345")
            .await
            .unwrap(),
    );
    assert_eq!(profile.full_name, "Ada Lovelace");
    assert!(service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn expired_code_and_resend_update_metadata_and_hash() {
    let server = FakeServer::new();
    server.set_next_code("22222");
    let (service, root) = make_service("resend", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    server.lock().code_expired = true;

    let err = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap_err();
    assert_eq!(err, TelegramError::CodeExpired);

    let resent = service.resend_code(&requested.flow_id).await.unwrap();
    assert_eq!(resent.flow_id, requested.flow_id);
    assert_eq!(resent.code_type, "call");
    assert_eq!(resent.timeout_secs, 30);
    assert_eq!(server.lock().resend_calls, 1);
    assert_eq!(server.lock().last_sign_in_hash.as_deref(), Some("hash-1"));

    let profile = expect_connected(
        service
            .sign_in(&requested.flow_id, "22222")
            .await
            .unwrap(),
    );
    assert_eq!(profile.id, 42);
    assert_eq!(server.lock().last_sign_in_hash.as_deref(), Some("hash-2"));
    assert!(service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn wrong_two_factor_password_then_correct_succeeds() {
    let server = FakeServer::new();
    server.set_password("right", Some("hint"));
    let (service, root) = make_service("two_factor_retry", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();

    let err = service
        .check_password(&requested.flow_id, "wrong")
        .await
        .unwrap_err();
    assert_eq!(
        err,
        TelegramError::PasswordInvalid {
            hint: Some("hint".to_string())
        }
    );
    let payload = TelegramErrorPayload::from(err);
    assert_eq!(payload.code, "password_invalid");
    assert_eq!(payload.hint.as_deref(), Some("hint"));
    assert_eq!(server.lock().token_version, 2);

    let profile = expect_connected(
        service
            .check_password(&requested.flow_id, "right")
            .await
            .unwrap(),
    );
    assert_eq!(profile.id, 42);
    assert!(service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn flood_wait_reports_retry_after_seconds() {
    let server = FakeServer::new();
    server.set_send_code_error(TelegramError::FloodWait {
        retry_after_secs: 17,
    });
    let (service, root) = make_service("flood_send", enabled_config(), &server);
    let err = service.request_code("+12345678901").await.unwrap_err();
    assert_eq!(err, TelegramError::FloodWait { retry_after_secs: 17 });
    let json = serde_json::to_string(&TelegramErrorPayload::from(err)).unwrap();
    assert_eq!(json, r#"{"code":"flood_wait","retryAfterSecs":17}"#);

    let requested = service.request_code("+12345678901").await.unwrap();
    server.set_sign_in_error(TelegramError::FloodWait {
        retry_after_secs: 9,
    });
    let err = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap_err();
    assert_eq!(err, TelegramError::FloodWait { retry_after_secs: 9 });
    // Pending flow survives a flood wait so the user can retry the same code.
    let _ = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap();
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn network_error_maps_to_network() {
    let server = FakeServer::new();
    server.set_send_code_error(TelegramError::Network);
    let (service, root) = make_service("network", enabled_config(), &server);
    let err = service.request_code("+12345678901").await.unwrap_err();
    assert_eq!(err, TelegramError::Network);

    let requested = service.request_code("+12345678901").await.unwrap();
    server.set_sign_in_error(TelegramError::Network);
    let err = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap_err();
    assert_eq!(err, TelegramError::Network);
    assert!(!service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn invalid_phone_is_rejected_before_network() {
    let server = FakeServer::new();
    let (service, root) = make_service("invalid_phone", enabled_config(), &server);
    for bad in [
        "",
        "1234567890",
        "+12",
        "+1234567890123456",
        "+12345abc",
        "++123456789",
        "+123-45 6",
    ] {
        let err = service.request_code(bad).await.unwrap_err();
        assert_eq!(err, TelegramError::InvalidPhone, "input {bad:?}");
        assert_eq!(TelegramErrorPayload::from(err).code, "invalid_phone");
    }
    assert!(server.lock().last_phone.is_none());
    let _ = service.request_code("+12345678901").await.unwrap();
    assert_eq!(server.lock().last_phone.as_deref(), Some("+12345678901"));
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn missing_config_is_gracefully_unavailable() {
    let server = FakeServer::new();
    let (service, root) = make_service("not_configured", TelegramConfig::disabled(), &server);
    let status = service.status();
    assert_eq!(
        status,
        TelegramStatus {
            available: false,
            connected: false,
            profile: None
        }
    );
    let err = service.request_code("+12345678901").await.unwrap_err();
    assert_eq!(err, TelegramError::NotConfigured);
    assert_eq!(
        serde_json::to_string(&TelegramErrorPayload::from(err)).unwrap(),
        r#"{"code":"not_configured"}"#
    );
    assert_eq!(
        service.resend_code("flow").await.unwrap_err(),
        TelegramError::NotConfigured
    );
    assert_eq!(
        service.sign_in("flow", "12345").await.unwrap_err(),
        TelegramError::NotConfigured
    );
    assert_eq!(
        service.check_password("flow", "pw").await.unwrap_err(),
        TelegramError::NotConfigured
    );
    assert_eq!(service.refresh_profile().await, status);
    assert_eq!(service.logout().await, status);
    service.cancel_login("flow").await;
    assert_eq!(server.lock().logout_calls, 0);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn logout_calls_server_and_clears_local_files() {
    let server = FakeServer::new();
    let (service, root) = make_service("logout", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();
    assert!(root.join("session.json").exists());
    assert!(root.join("profile.json").exists());
    assert!(root.join("avatar.bin").exists());

    let status = service.logout().await;
    assert_eq!(server.lock().logout_calls, 1);
    assert_eq!(
        status,
        TelegramStatus {
            available: true,
            connected: false,
            profile: None
        }
    );
    assert!(!root.join("session.json").exists());
    assert!(!root.join("profile.json").exists());
    assert!(!root.join("avatar.bin").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn logout_clears_local_even_when_server_logout_fails() {
    let server = FakeServer::new();
    let (service, root) = make_service("logout_fail", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();
    server.set_logout_error(true);

    let status = service.logout().await;
    assert_eq!(server.lock().logout_calls, 1);
    assert!(!status.connected);
    assert!(status.profile.is_none());
    assert!(!root.join("session.json").exists());
    assert!(!root.join("profile.json").exists());
    assert!(!root.join("avatar.bin").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn restart_restores_session_and_cached_profile() {
    let server = FakeServer::new();
    let (service, root) = make_service("restart", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let profile = expect_connected(
        service
            .sign_in(&requested.flow_id, "12345")
            .await
            .unwrap(),
    );
    drop(service);

    let restored = TelegramService::new(
        enabled_config(),
        root.clone(),
        FakeFactory {
            server: server.clone(),
        },
    );
    let status = restored.status();
    assert!(status.available);
    assert!(status.connected);
    assert_eq!(status.profile, Some(profile));
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn avatar_failure_does_not_block_login() {
    let server = FakeServer::new();
    server.set_avatar_error(true);
    let (service, root) = make_service("avatar_fail", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let profile = expect_connected(
        service
            .sign_in(&requested.flow_id, "12345")
            .await
            .unwrap(),
    );
    assert_eq!(profile.full_name, "Ada Lovelace");
    assert!(profile.avatar_data_url.is_none());
    assert!(service.status().connected);
    assert!(!root.join("avatar.bin").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn profile_fetch_failure_still_completes_login_with_basic_profile() {
    let server = FakeServer::new();
    server.set_profile_fetch_error(true);
    let (service, root) = make_service("profile_fail", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let profile = expect_connected(
        service
            .sign_in(&requested.flow_id, "12345")
            .await
            .unwrap(),
    );
    assert_eq!(profile.id, 42);
    assert_eq!(profile.full_name, "Ada Lovelace");
    assert!(profile.avatar_data_url.is_none());
    assert!(service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn wrong_flow_id_requires_restart() {
    let server = FakeServer::new();
    let (service, root) = make_service("wrong_flow", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    assert_eq!(
        service.resend_code("wrong-flow").await.unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(
        service
            .sign_in("wrong-flow", "12345")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(
        service
            .check_password("wrong-flow", "pw")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(
        service
            .check_password(&requested.flow_id, "pw")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    // The real flow is still alive after rejected foreign flow ids.
    let _ = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap();
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cancel_login_drops_pending_flow() {
    let server = FakeServer::new();
    let (service, root) = make_service("cancel", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    service.cancel_login("other").await;
    service.cancel_login(&requested.flow_id).await;
    assert_eq!(
        service
            .sign_in(&requested.flow_id, "12345")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn new_request_replaces_previous_pending_flow() {
    let server = FakeServer::new();
    let (service, root) = make_service("replace_flow", enabled_config(), &server);
    let first = service.request_code("+12345678901").await.unwrap();
    let second = service.request_code("+12345678902").await.unwrap();
    assert_ne!(first.flow_id, second.flow_id);
    assert_eq!(
        service
            .sign_in(&first.flow_id, "12345")
            .await
            .unwrap_err(),
        TelegramError::RestartRequired
    );
    assert_eq!(server.lock().last_phone.as_deref(), Some("+12345678902"));
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn refresh_profile_updates_cache_and_keeps_status_on_network_error() {
    let server = FakeServer::new();
    let (service, root) = make_service("refresh", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();

    server.lock().profile.first_name = Some("Grace".to_string());
    server.lock().profile.full_name = "Grace Hopper".to_string();
    server.lock().authorized = true;
    let status = service.refresh_profile().await;
    assert!(status.connected);
    assert_eq!(
        status.profile.as_ref().map(|p| p.full_name.as_str()),
        Some("Grace Hopper")
    );

    server.set_is_authorized_error(true);
    let status = service.refresh_profile().await;
    assert!(status.connected);
    assert_eq!(
        status.profile.as_ref().map(|p| p.full_name.as_str()),
        Some("Grace Hopper")
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn refresh_profile_clears_session_when_server_says_unauthorized() {
    let server = FakeServer::new();
    let (service, root) = make_service("refresh_unauth", enabled_config(), &server);
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service.sign_in(&requested.flow_id, "12345").await.unwrap();
    server.lock().authorized = false;

    let status = service.refresh_profile().await;
    assert!(!status.connected);
    assert!(status.profile.is_none());
    assert!(!root.join("session.json").exists());
    assert!(!root.join("profile.json").exists());
    assert!(!root.join("avatar.bin").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn corrupt_session_file_does_not_crash_startup() {
    let server = FakeServer::new();
    let root = temp_root("corrupt_startup");
    std::fs::write(root.join("session.json"), b"{ broken").unwrap();
    let service = TelegramService::new(
        enabled_config(),
        root.clone(),
        FakeFactory {
            server: server.clone(),
        },
    );
    let status = service.status();
    assert!(status.available);
    assert!(!status.connected);
    assert!(status.profile.is_none());
    // A fresh login still works after a corrupt session file.
    let requested = service.request_code("+12345678901").await.unwrap();
    let _ = service
        .sign_in(&requested.flow_id, "12345")
        .await
        .unwrap();
    assert!(service.status().connected);
    let _ = std::fs::remove_dir_all(&root);
}

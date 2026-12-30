use super::common::*;

use crate::telegram::send::{build_manifest, sha256_hex, ManifestPart};

fn multi_part_fixture() -> (Vec<u8>, DriveManifestFixture) {
    let part1 = pattern_bytes(300_000, 3);
    let part2 = pattern_bytes(1_400_000, 41);
    let part3 = pattern_bytes(120_000, 90);
    let mut whole = Vec::new();
    whole.extend_from_slice(&part1);
    whole.extend_from_slice(&part2);
    whole.extend_from_slice(&part3);
    let manifest = build_manifest(
        "movie.mkv",
        whole.len() as u64,
        "video/x-matroska",
        &sha256_hex(&whole),
        "self",
        None,
        1_700_000_000_000,
        vec![
            ManifestPart {
                index: 1,
                file_name: "movie.mkv.001".to_string(),
                size: part1.len() as u64,
                sha256: sha256_hex(&part1),
                message_id: 10,
            },
            ManifestPart {
                index: 2,
                file_name: "movie.mkv.002".to_string(),
                size: part2.len() as u64,
                sha256: sha256_hex(&part2),
                message_id: 11,
            },
            ManifestPart {
                index: 3,
                file_name: "movie.mkv.003".to_string(),
                size: part3.len() as u64,
                sha256: sha256_hex(&part3),
                message_id: 12,
            },
        ],
    );
    (
        whole,
        DriveManifestFixture {
            manifest,
            part1,
            part2,
            part3,
        },
    )
}

struct DriveManifestFixture {
    manifest: crate::telegram::send::DriveTelegramCopyManifest,
    part1: Vec<u8>,
    part2: Vec<u8>,
    part3: Vec<u8>,
}

fn request(dest: &std::path::Path, id: &str) -> TelegramDownloadRequest {
    TelegramDownloadRequest {
        download_id: id.to_string(),
        peer_id: PEER.to_string(),
        message_id: 20,
        manifest_message_id: Some(20),
        dest_path: dest.to_string_lossy().into_owned(),
        expected_size: None,
    }
}

#[tokio::test]
async fn manifest_download_assembles_all_parts_byte_exact() {
    let (whole, fixture) = multi_part_fixture();
    let fake = FakeTransferTransport::new(Vec::new());
    fake.set_message_data(10, fixture.part1.clone());
    fake.set_message_data(11, fixture.part2.clone());
    fake.set_message_data(12, fixture.part3.clone());
    let (_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let root = temp_dir("manifest_download_ok");
    let dest = root.join("movie.mkv");
    let progress = Arc::new(Mutex::new(Vec::<FileDownloadProgress>::new()));
    let sink = Arc::clone(&progress);

    let result = service
        .run_manifest_download(request(&dest, "dl-manifest"), &fixture.manifest, move |event| {
            lock(&sink).push(event)
        })
        .await
        .expect("manifest download succeeds");

    assert_eq!(
        PathBuf::from(&result.path),
        std::fs::canonicalize(&dest).unwrap()
    );
    assert_eq!(result.size, whole.len() as u64);
    assert!(!result.resumed);
    assert_eq!(std::fs::read(&dest).unwrap(), whole);
    assert!(!crate::file_download::part_path_for(&dest).exists());
    let events = lock(&progress).clone();
    assert!(events.iter().any(|event| matches!(
        event,
        FileDownloadProgress::Downloading {
            download_id,
            total: Some(total),
            ..
        } if download_id == "dl-manifest" && *total == whole.len() as u64
    )));
    assert!(matches!(
        events.last(),
        Some(FileDownloadProgress::Verifying { .. })
    ));
}

#[tokio::test]
async fn manifest_download_mid_failure_leaves_no_complete_file() {
    let (whole, fixture) = multi_part_fixture();
    let fake = FakeTransferTransport::new(Vec::new());
    fake.set_message_data(10, fixture.part1.clone());
    fake.set_message_data(11, fixture.part2.clone());
    fake.set_message_data(12, fixture.part3.clone());
    fake.push_message_failure(11, 0, FakeFailure::Fatal);
    let (_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let root = temp_dir("manifest_download_fail");
    let dest = root.join("movie.mkv");

    let error = service
        .run_manifest_download(request(&dest, "dl-manifest-fail"), &fixture.manifest, |_| {})
        .await
        .expect_err("part failure must fail the whole download");
    assert!(!error.code().is_empty());
    assert!(!dest.exists(), "no complete-looking file may remain");
    assert!(
        !crate::file_download::part_path_for(&dest).exists(),
        "the partial temp file is removed on failure"
    );
    assert!(whole.len() > fixture.part1.len());
}

#[tokio::test]
async fn manifest_download_rejects_checksum_mismatch_without_publishing() {
    let (_whole, mut fixture) = multi_part_fixture();
    // Corrupt the whole-file hash while keeping part metadata valid.
    fixture.manifest.sha256 = "0".repeat(64);
    let fake = FakeTransferTransport::new(Vec::new());
    fake.set_message_data(10, fixture.part1.clone());
    fake.set_message_data(11, fixture.part2.clone());
    fake.set_message_data(12, fixture.part3.clone());
    let (_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let root = temp_dir("manifest_download_checksum");
    let dest = root.join("movie.mkv");

    let error = service
        .run_manifest_download(request(&dest, "dl-manifest-bad"), &fixture.manifest, |_| {})
        .await
        .expect_err("checksum mismatch must fail");
    assert_eq!(error.code(), "checksum_mismatch");
    assert!(!dest.exists());
}

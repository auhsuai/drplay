use std::sync::Arc;

use super::common::*;
use super::super::manifest_source::compute_manifest_md5;
use super::super::*;
use crate::file_upload::tests::{fast_tuning, FakeTransport};
use crate::telegram::send::{build_manifest, sha256_hex, DriveTelegramCopyManifest, ManifestPart};
use crate::telegram::transfer::tests::{
    manual_clock, pattern_bytes, temp_dir, FakeTransferTransport,
};

const MANIFEST_MSG: i32 = 20;

fn manifest_fixture() -> (Vec<u8>, DriveTelegramCopyManifest, [Vec<u8>; 3]) {
    let part1 = pattern_bytes(300_000, 5);
    let part2 = pattern_bytes(400_000, 55);
    let part3 = pattern_bytes(260_000, 99);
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
    (whole, manifest, [part1, part2, part3])
}

fn manifest_request(copy_id: &str) -> TelegramCopyRequest {
    let mut request = copy_request(copy_id);
    request.message_id = MANIFEST_MSG;
    request.manifest_message_id = Some(MANIFEST_MSG);
    request
}

#[tokio::test]
async fn manifest_copy_streams_all_parts_as_one_drive_file() {
    let (whole, manifest, [part1, part2, part3]) = manifest_fixture();
    let expected_md5 = md5_hex(&whole);
    let cache_root = temp_dir("copy_manifest_cache");
    let fake = FakeTransferTransport::new(Vec::new());
    fake.set_message_data(10, part1);
    fake.set_message_data(11, part2);
    fake.set_message_data(12, part3);
    let (_slot, clock) = manual_clock(100_000);
    let service = Fixture::service_for(&fake, &cache_root, &clock).await;
    let drive = FakeTransport::new(whole.len() as u64).with_completion_md5(&expected_md5);
    let store = CopySessionStore::new(temp_dir("copy_manifest_store"));
    let mut events = Vec::new();

    let outcome = run_manifest_copy_with_tunings(
        Arc::clone(&service),
        &drive,
        None,
        &store,
        manifest_request("copy-manifest"),
        &manifest,
        &mut |event| events.push(event),
        &fast_tuning(),
        &disk_copy_tuning(),
        &clock,
    )
    .await
    .expect("manifest copy succeeds");

    assert_eq!(
        outcome,
        TelegramCopyOutcome::Uploaded {
            file_id: "drive-file-1".to_string(),
            name: "movie.mkv".to_string(),
            size: whole.len() as u64,
            md5: expected_md5,
        }
    );
    assert_eq!(
        drive.received_bytes(),
        whole,
        "virtual offsets must map exactly across part boundaries"
    );
    assert_eq!(drive.violation(), None);
    let puts = drive.put_calls();
    assert!(puts.len() >= 4, "960 KB at 256 KiB chunks");
    // A Drive chunk starts inside part 1 and crosses into part 2.
    assert!(puts.iter().any(|put| put.start < 300_000 && put.end >= 300_000));
    // And another crosses the part 2 -> part 3 boundary at 700 KB.
    assert!(puts
        .iter()
        .any(|put| put.start < 700_000 && put.end >= 700_000));
    assert!(events.iter().any(|event| matches!(
        event,
        UploadProgress::Finalizing { upload_id } if upload_id == "copy-manifest"
    )));
    service.shutdown();
}

#[tokio::test]
async fn manifest_copy_inspect_hashes_concatenated_bytes_and_flags_identical() {
    let (whole, manifest, [part1, part2, part3]) = manifest_fixture();
    let expected_md5 = md5_hex(&whole);
    let cache_root = temp_dir("copy_manifest_inspect_cache");
    let fake = FakeTransferTransport::new(Vec::new());
    fake.set_message_data(10, part1);
    fake.set_message_data(11, part2);
    fake.set_message_data(12, part3);
    let (_slot, clock) = manual_clock(100_000);
    let service = Fixture::service_for(&fake, &cache_root, &clock).await;
    let drive = FakeTransport::new(whole.len() as u64).with_children(vec![child(
        "existing-1",
        "movie.mkv",
        "video/x-matroska",
        Some(whole.len() as u64),
        Some(expected_md5.as_str()),
        Some("2024-01-02T00:00:00.000Z"),
    )]);
    let request = TelegramCopyInspectRequest {
        peer_id: PEER.to_string(),
        message_id: MANIFEST_MSG,
        manifest_message_id: Some(MANIFEST_MSG),
        parent_id: "folder-1".to_string(),
        token: "tok".to_string(),
    };
    let info = super::super::inspect_manifest_copy_with(&service, &drive, &request, &manifest)
        .await
        .expect("inspect succeeds");
    assert_eq!(info.file_name, "movie.mkv");
    assert_eq!(info.size, whole.len() as u64);
    assert_eq!(info.md5.as_deref(), Some(expected_md5.as_str()));
    assert!(info.conflict.expect("existing child").identical);

    // The shared MD5 helper reads the same concatenated bytes from cache.
    let prepared = crate::telegram::manifest_transfer::prepare_manifest_parts(
        &service,
        PEER,
        &manifest,
        "md5-check",
    )
    .await
    .expect("prepare parts");
    let md5 = compute_manifest_md5(&service, &prepared, whole.len() as u64, Some("md5-check"), None)
        .await
        .expect("md5");
    assert_eq!(md5, expected_md5);
    service.shutdown();
}

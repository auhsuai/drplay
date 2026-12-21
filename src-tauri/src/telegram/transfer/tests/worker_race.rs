use super::common::*;
use super::super::types::{lock, ChunkKey, WorkItem};

fn dummy_upload_request(file_key: &str) -> UploadFileRequest {
    UploadFileRequest {
        dc_id: 2,
        address: "10.0.0.2".to_string(),
        port: 443,
        media_only: false,
        file_key: file_key.to_string(),
        offset: 0,
        limit: 128 * 1024,
        kind: RequestKind::Bulk,
        file_reference: None,
    }
}

#[tokio::test]
async fn late_failure_after_ram_release_does_not_poison_same_copy_id_retry() {
    let data = pattern_bytes(200_000, 3);
    let fake = FakeTransferTransport::new(data);
    let (_slot, clock) = manual_clock(1_000);
    let (service, _cache_root) = make_service(&fake, clock).await;

    let prepared = service
        .prepare_transfer_for_copy(PEER, MSG, "race-copy", 1_000_000)
        .await
        .expect("prepare RAM copy");
    let file_key = prepared.file_key.clone();
    let (cached, file_ref_key) = {
        let st = lock(&service.inner.state);
        let entry = st.files.get(&file_key).cloned().expect("RAM entry");
        (entry.cached, entry.key)
    };
    let work = WorkItem {
        grant_id: 777,
        file_key: file_key.clone(),
        file_ref_key,
        start_index: 0,
        chunk_count: 1,
        cached,
        reference_generation: 0,
        cdn: None,
        request: dummy_upload_request(&file_key),
    };

    service.release_ram_file(&file_key);
    service.fail_request(&work, TransferError::Cancelled);

    {
        let st = lock(&service.inner.state);
        assert!(
            st.failed_chunks.is_empty(),
            "late worker failure after release must not re-insert failed_chunks"
        );
        assert!(!st.files.contains_key(&file_key));
    }

    // Retrying with the same copy_id/scope must not hit stale poison.
    let retry = service
        .prepare_transfer_for_copy(PEER, MSG, "race-copy", 1_000_000)
        .await
        .expect("retry prepare");
    assert_eq!(retry.file_key, file_key);
    {
        let st = lock(&service.inner.state);
        assert!(
            !st.failed_chunks.contains_key(&ChunkKey {
                file_key: file_key.clone(),
                index: 0,
            }),
            "retry with the same RAM key must not see a stale failed chunk"
        );
        assert!(st.files.contains_key(&file_key));
    }
    service.release_ram_file(&file_key);
    service.shutdown();
}

#[tokio::test]
async fn failure_for_live_pending_ram_request_still_records_failed_chunk() {
    let data = pattern_bytes(64_000, 4);
    let fake = FakeTransferTransport::new(data);
    let (_slot, clock) = manual_clock(1_000);
    let (service, _cache_root) = make_service(&fake, clock).await;

    let prepared = service
        .prepare_transfer_for_copy(PEER, MSG, "live-scope", 1_000_000)
        .await
        .expect("prepare RAM copy");
    let file_key = prepared.file_key.clone();
    let (cached, file_ref_key, grant_id, start_index, chunk_count) = {
        let mut st = lock(&service.inner.state);
        service
            .enqueue_chunk(&mut st, &file_key, 0, Priority::P2, RequestKind::Bulk, None)
            .expect("enqueue");
        let entry = st.files.get(&file_key).cloned().expect("RAM entry");
        let pending = st
            .pending_requests
            .values()
            .find(|pending| pending.file_key == file_key)
            .cloned()
            .expect("pending request");
        (
            entry.cached,
            entry.key,
            pending.request_id,
            pending.start_index,
            pending.chunk_count,
        )
    };
    let work = WorkItem {
        grant_id,
        file_key: file_key.clone(),
        file_ref_key,
        start_index,
        chunk_count,
        cached,
        reference_generation: 0,
        cdn: None,
        request: dummy_upload_request(&file_key),
    };

    service.fail_request(&work, TransferError::Cancelled);

    {
        let st = lock(&service.inner.state);
        assert!(
            st.failed_chunks.contains_key(&ChunkKey {
                file_key: file_key.clone(),
                index: start_index,
            }),
            "a live request failure must still record failed_chunks"
        );
        assert!(!st.pending_requests.contains_key(&grant_id));
    }
    service.release_ram_file(&file_key);
    service.shutdown();
}

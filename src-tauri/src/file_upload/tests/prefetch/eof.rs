use super::*;

// ---------------------------------------------------------------------------
// 4/5. No read past the end
// ---------------------------------------------------------------------------

#[tokio::test]
async fn the_last_chunk_arms_no_read_past_the_end() {
    let size = 2 * MIN_CHUNK_SIZE;
    let source = FakeSource::new(size);
    let transport = RecordingTransport::new(size, source.clone());
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let req = fake_request(size);

    let result = upload_with_source(
        &source,
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a two-chunk upload must finish");

    assert_eq!(result.size, size);
    assert_eq!(
        source.offsets(),
        vec![0, MIN_CHUNK_SIZE],
        "a third read for a two-chunk file is a wasted read past EOF"
    );
    assert_eq!(transport.violation(), None);
    assert_eq!(transport.received(), pattern(size as usize));
}

#[tokio::test]
async fn a_single_chunk_file_arms_exactly_one_read() {
    let size = 1_024;
    let source = FakeSource::new(size);
    let transport = RecordingTransport::new(size, source.clone());
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let req = fake_request(size);

    upload_with_source(
        &source,
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect("a one-chunk upload must finish");

    assert_eq!(
        source.offsets(),
        vec![0],
        "there is no chunk after the last one to read ahead"
    );
    assert_eq!(source.aborted(), 0);
    source.wait_until_idle().await;
    assert_eq!(source.live(), 0);
    assert_eq!(transport.received(), pattern(size as usize));
}

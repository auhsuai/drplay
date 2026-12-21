use super::*;

// ---------------------------------------------------------------------------
// 6. RAM: never more than two buffers
// ---------------------------------------------------------------------------

#[tokio::test]
async fn at_most_two_chunk_buffers_are_alive_at_any_moment() {
    let size = 5 * MIN_CHUNK_SIZE;
    let source = FakeSource::with_delay(size, |_| Duration::from_millis(2));
    let transport =
        RecordingTransport::new(size, source.clone()).with_put_duration(Duration::from_millis(15));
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
    .expect("the upload must finish");

    assert!(
        source.max_buffers() >= 2,
        "the test never observed the overlap window, so the bound proves nothing"
    );
    assert!(
        source.max_buffers() <= 2,
        "read-ahead must never hold more than two buffers, saw {}",
        source.max_buffers()
    );
    assert_eq!(transport.received(), pattern(size as usize));
}

// ---------------------------------------------------------------------------
// The real reader hands out the right bytes through the same handle type
// ---------------------------------------------------------------------------

#[tokio::test]
async fn the_real_reader_prefetches_the_exact_bytes() {
    let dir = temp_dir("prefetch-real-reader");
    let size = 3 * MIN_CHUNK_SIZE;
    let path = fixture(&dir, "song.mp3", size);
    let reader = ChunkReader::open(&path).await.expect("fixture opens");
    assert_eq!(reader.len().await.expect("size"), size);
    assert!(!reader
        .prefetch_at(0, MIN_CHUNK_SIZE)
        .expect("arm the first read")
        .is_for(MIN_CHUNK_SIZE, MIN_CHUNK_SIZE));

    let first = reader
        .prefetch_at(0, MIN_CHUNK_SIZE)
        .expect("arm the first read")
        .take()
        .await
        .expect("the first chunk must arrive");
    assert_eq!(first.as_ref(), pattern(MIN_CHUNK_SIZE as usize).as_slice());

    let tail_offset = size - 1_000;
    let tail = reader
        .prefetch_at(tail_offset, 1_000)
        .expect("arm a tail read")
        .take()
        .await
        .expect("the tail must arrive");
    assert_eq!(
        tail.as_ref(),
        &pattern(size as usize)[tail_offset as usize..]
    );

    // Dropping an armed read aborts it instead of leaving it on the disk.
    let abandoned = reader
        .prefetch_at(MIN_CHUNK_SIZE, MIN_CHUNK_SIZE)
        .expect("arm");
    drop(abandoned);
    let _ = std::fs::remove_dir_all(&dir);
}

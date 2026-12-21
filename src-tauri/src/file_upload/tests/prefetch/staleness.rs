use super::*;

// ---------------------------------------------------------------------------
// 2. A 308 that asks for an earlier offset must throw the buffer away
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_308_that_moves_the_offset_backwards_aborts_the_read_ahead() {
    // The regression this test exists for: the server keeps only 100_000 of
    // the first chunk. The engine had already armed the read for 256 KiB;
    // sending that buffer for byte 100_000 would write the wrong 256 KiB and
    // still look like a success.
    let size = 700 * 1_024u64;
    let dir = temp_dir("prefetch-short-308");
    let path = fixture(&dir, "song.mp3", size);
    let source = FakeSource::with_delay(size, |_| Duration::from_millis(100));
    let transport = FakeTransport::new(size).with_script(vec![Step::AcceptPartial(100_000)]);
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let mut req = request(&path, size);
    req.chunk_size = MIN_CHUNK_SIZE;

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
    .expect("a partially accepted chunk must be resumed, not failed");

    let reads = source.reads();
    let stale: Vec<&ReadRecord> = reads
        .iter()
        .filter(|read| read.offset == MIN_CHUNK_SIZE)
        .collect();
    assert_eq!(
        stale.len(),
        1,
        "the read for 256 KiB happened once: {reads:?}"
    );
    assert!(
        !stale[0].completed,
        "the buffer for the abandoned offset must be aborted, not awaited: {reads:?}"
    );
    assert_eq!(
        source.aborted(),
        1,
        "exactly the stale read is aborted: {reads:?}"
    );
    assert_eq!(
        reads.iter().map(|r| r.offset).collect::<Vec<_>>(),
        vec![
            0,
            MIN_CHUNK_SIZE,
            100_000,
            100_000 + MIN_CHUNK_SIZE,
            100_000 + 2 * MIN_CHUNK_SIZE
        ],
        "after the 308 every read starts at the server's offset"
    );
    assert_eq!(
        transport.violation(),
        None,
        "{}",
        transport.violation().unwrap_or_default()
    );
    assert_eq!(
        transport.received_bytes(),
        pattern(size as usize),
        "the assembled file must be byte-identical to the source"
    );
    source.wait_until_idle().await;
    assert_eq!(
        source.live(),
        0,
        "the aborted read must not outlive the upload"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

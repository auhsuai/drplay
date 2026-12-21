use super::*;

// ---------------------------------------------------------------------------
// 1. Overlap: the next read runs before the current put returns
// ---------------------------------------------------------------------------

#[tokio::test]
async fn the_next_chunk_is_read_while_the_current_one_is_on_the_wire() {
    let size = 4 * MIN_CHUNK_SIZE;
    let source = FakeSource::with_delay(size, |_| Duration::from_millis(20));
    let transport = RecordingTransport::new(size, source.clone())
        .with_put_duration(Duration::from_millis(40))
        .with_overlap_probe();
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
    .expect("the read-ahead upload must finish");

    // The probe is the assertion: it only passes when the task reading chunk 1
    // was actually *running* while chunk 0 had not been answered. A sequential
    // engine never reaches that state and records a violation instead.
    assert_eq!(
        transport.violation(),
        None,
        "{}",
        transport.violation().unwrap_or_default()
    );
    assert_eq!(
        source.offsets(),
        vec![0, MIN_CHUNK_SIZE, 2 * MIN_CHUNK_SIZE, 3 * MIN_CHUNK_SIZE],
        "each chunk must be read exactly once, in order"
    );
    assert_eq!(transport.put_calls().len(), 4, "one put per chunk");
    assert_eq!(source.completed(), 4);
    assert_eq!(transport.received(), pattern(size as usize));
}

// ---------------------------------------------------------------------------
// 1b. Read-ahead and resume together: the first read is the server's offset
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_resumed_upload_reads_ahead_from_the_server_offset() {
    // Resuming must not degrade into "read from 0 and throw it away": the first
    // read is the byte the session asked for, and the read-ahead still runs
    // while that chunk is on the wire.
    let size = 4 * MIN_CHUNK_SIZE;
    let held = 100_000u64;
    let source = FakeSource::with_delay(size, |_| Duration::from_millis(20));
    let transport = RecordingTransport::new(size, source.clone())
        .with_held(held)
        .with_put_duration(Duration::from_millis(40))
        .with_overlap_probe();
    let control = Arc::new(UploadControl::new());
    let (_seen, mut record) = recorder();
    let mut req = fake_request(size);
    req.resume_session_uri = Some("https://upload.example/session-resumed".to_string());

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
    .expect("a resumed read-ahead upload must finish");

    let read_offsets = source.offsets();
    assert_eq!(
        read_offsets[0], held,
        "the first read must be the offset the session reported, not 0: {read_offsets:?}"
    );
    assert!(
        read_offsets.iter().all(|offset| *offset >= held),
        "the bytes the session already holds must never be read again: {read_offsets:?}"
    );
    let (offset, byte) = transport
        .first_sent_byte()
        .expect("a resumed upload must send the missing chunks");
    assert_eq!(offset, held, "the first chunk starts at the server offset");
    assert_eq!(
        byte,
        pattern(size as usize)[held as usize],
        "the first byte on the wire must be byte {held} of the source file"
    );
    // The probe already asserted that the next read was running while this
    // chunk was unanswered; a violation here is the sequential pipeline.
    assert_eq!(
        transport.violation(),
        None,
        "{}",
        transport.violation().unwrap_or_default()
    );
    assert_eq!(transport.put_calls()[0].0, held);
    assert_eq!(
        transport.received(),
        pattern(size as usize),
        "the assembled file must be byte-identical to the source"
    );
}

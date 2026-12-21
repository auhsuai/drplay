use super::*;

// ---------------------------------------------------------------------------
// 3. Cancel mid-prefetch: abort, do not wait for the disk
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cancel_aborts_the_read_ahead_instead_of_waiting_for_it() {
    let size = 5 * MIN_CHUNK_SIZE;
    // Every chunk after the first takes 5 s, so waiting for one is unmissable.
    let source = FakeSource::with_delay(size, |offset| {
        if offset == 0 {
            Duration::ZERO
        } else {
            Duration::from_secs(5)
        }
    });
    let control = Arc::new(UploadControl::new());
    let canceller = Arc::clone(&control);
    let transport =
        RecordingTransport::new(size, source.clone()).with_on_first_put(Box::new(move || {
            canceller.cancelled.store(true, Ordering::SeqCst)
        }));
    let (_seen, mut record) = recorder();
    let req = fake_request(size);

    let started = Instant::now();
    let error = upload_with_source(
        &source,
        &transport,
        None,
        &req,
        &control,
        &mut record,
        &fast_tuning(),
    )
    .await
    .expect_err("a cancelled upload must not report success");
    let waited = started.elapsed();

    assert!(matches!(error, UploadError::Cancelled), "{error:?}");
    assert!(
        waited < Duration::from_secs(2),
        "cancel must not wait for the 5 s read, waited {waited:?}"
    );
    assert_eq!(
        source.completed(),
        1,
        "only the chunk already on the wire finished: {:?}",
        source.reads()
    );
    // The abort has to actually reach the runtime, not just be requested.
    source.wait_until_idle().await;
    assert_eq!(
        source.aborted(),
        1,
        "the read armed for the next chunk must be aborted: {:?}",
        source.reads()
    );
    assert_eq!(
        source.live(),
        0,
        "no read task may outlive a cancelled upload"
    );
    assert_eq!(
        transport.received(),
        pattern(MIN_CHUNK_SIZE as usize),
        "only the first chunk reached the server"
    );
}

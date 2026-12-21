use super::common::*;

const PROXY_CAPABILITY: &str = "tg-test-capability";
const PROXY_CLIENT_TIMEOUT: Duration = Duration::from_secs(10);

struct ProxyStubTokens;

impl crate::stream_proxy::TokenSource for ProxyStubTokens {
    fn current(&self) -> Option<String> {
        None
    }

    fn refresh(
        self: Arc<Self>,
        _force: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send>> {
        Box::pin(async { Err("drive token must not be used by a telegram route".to_string()) })
    }
}

struct FakeProxySource {
    service: Arc<TransferService<FakeTransferTransport>>,
    far_seek_calls: Mutex<Vec<(i64, i32, u64)>>,
}

impl crate::stream_proxy::TelegramStreamSource for FakeProxySource {
    fn prepare<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = Result<TelegramTransferMetadata, TransferError>>
                + Send
                + 'a,
        >,
    > {
        Box::pin(async move { self.service.prepare_transfer(peer_id, message_id).await })
    }

    fn next_slice<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
        offset: u64,
        end: u64,
        wait_timeout: Duration,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<Vec<u8>, TransferError>> + Send + 'a>,
    > {
        Box::pin(async move {
            self.service
                .next_stream_slice_wait(peer_id, message_id, offset, end, wait_timeout)
                .await
        })
    }

    fn far_seek<'a>(
        &'a self,
        peer_id: i64,
        message_id: i32,
        new_offset: u64,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<FarSeekOutcome, TransferError>> + Send + 'a>,
    > {
        Box::pin(async move {
            self.far_seek_calls
                .lock()
                .unwrap()
                .push((peer_id, message_id, new_offset));
            self.service.far_seek(peer_id, message_id, new_offset).await
        })
    }
}

type RecordedProxyEvents = Arc<Mutex<Vec<(String, u16)>>>;

fn spawn_fake_proxy(source: Arc<FakeProxySource>) -> (u16, RecordedProxyEvents) {
    let events: RecordedProxyEvents = Arc::new(Mutex::new(Vec::new()));
    let sink: crate::stream_proxy::server::ErrorSink = {
        let events = Arc::clone(&events);
        Arc::new(move |file_id, status| events.lock().unwrap().push((file_id, status)))
    };
    let port = crate::stream_proxy::server::spawn_proxy_with_telegram(
        sink,
        "http://127.0.0.1:9".to_string(),
        Arc::new(ProxyStubTokens),
        Duration::from_secs(2),
        Duration::from_secs(2),
        PROXY_CAPABILITY.to_string(),
        Some(source),
    )
    .expect("proxy with telegram source must start");
    (port, events)
}

async fn telegram_proxy_get(port: u16, suffix: &str, range: Option<&str>) -> reqwest::Response {
    let client = reqwest::Client::new();
    let url = format!("http://127.0.0.1:{port}/stream/{PROXY_CAPABILITY}/{suffix}");
    let mut request = client.get(&url);
    if let Some(range) = range {
        request = request.header(reqwest::header::RANGE, range);
    }
    tokio::time::timeout(PROXY_CLIENT_TIMEOUT, request.send())
        .await
        .expect("client request timed out")
        .expect("client request failed")
}

async fn response_body(response: reqwest::Response) -> Vec<u8> {
    tokio::time::timeout(PROXY_CLIENT_TIMEOUT, response.bytes())
        .await
        .expect("client body timed out")
        .expect("client body failed")
        .to_vec()
}

#[tokio::test]
async fn transfer_stream_slice_wait_wakes_on_chunk_ready_without_polling() {
    let data = pattern_bytes(CHUNK as usize, 21);
    let fake = FakeTransferTransport::new(data.clone());
    fake.close_gate();
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let service = Arc::new(service);
    service.start_worker();

    let waiter_service = Arc::clone(&service);
    let waiter = tokio::spawn(async move {
        waiter_service
            .next_stream_slice_wait(PEER, MSG, 0, CHUNK, Duration::from_secs(2))
            .await
    });
    wait_until(|| fake.upload_requests().len() == 1).await;
    assert!(
        !waiter.is_finished(),
        "slice wait must park on progress notification while the gate is closed"
    );

    fake.open_gate();
    let read = tokio::time::timeout(Duration::from_secs(2), waiter)
        .await
        .expect("slice wait woke within the bounded timeout")
        .expect("waiter task")
        .expect("slice read");
    assert_eq!(read, data);
    assert_eq!(fake.upload_requests().len(), 1);
}

#[tokio::test]
async fn transfer_stream_slice_wait_times_out_as_waiting_when_chunk_is_held() {
    let data = pattern_bytes(CHUNK as usize, 22);
    let fake = FakeTransferTransport::new(data);
    fake.close_gate();
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let service = Arc::new(service);
    service.start_worker();

    let result = service
        .next_stream_slice_wait(PEER, MSG, 0, CHUNK, Duration::from_millis(40))
        .await;
    assert!(
        matches!(result, Err(TransferError::Waiting { .. })),
        "held chunk must surface as Waiting, got {result:?}"
    );
    fake.open_gate();
}

#[tokio::test]
async fn telegram_proxy_range_returns_206_exact_body_and_reuses_cache() {
    let data = pattern_bytes(300_000, 7);
    let fake = FakeTransferTransport::new(data.clone());
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let service = Arc::new(service);
    service.start_worker();
    let source = Arc::new(FakeProxySource {
        service,
        far_seek_calls: Mutex::new(Vec::new()),
    });
    let (port, _events) = spawn_fake_proxy(Arc::clone(&source));
    let path = format!("tg/{PEER}/{MSG}");

    let response = telegram_proxy_get(port, &path, Some("bytes=0-65535")).await;
    assert_eq!(response.status(), 206);
    assert_eq!(
        response.headers().get("content-range").unwrap(),
        "bytes 0-65535/300000"
    );
    assert_eq!(response.headers().get("content-length").unwrap(), "65536");
    assert_eq!(response.headers().get("accept-ranges").unwrap(), "bytes");
    assert_eq!(response.headers().get("content-type").unwrap(), "audio/mpeg");
    assert_eq!(response_body(response).await, data[..65536]);

    let uploads = fake.upload_requests();
    assert_eq!(uploads.len(), 1);
    assert_eq!(uploads[0].offset, 0);
    assert_eq!(uploads[0].kind, RequestKind::Stream);
    assert_eq!(fake.metadata_calls(), 1);

    // A second request inside the already-cached chunk must not touch the transport.
    let cached = telegram_proxy_get(port, &path, Some("bytes=1000-65535")).await;
    assert_eq!(cached.status(), 206);
    assert_eq!(
        cached.headers().get("content-range").unwrap(),
        "bytes 1000-65535/300000"
    );
    assert_eq!(response_body(cached).await, data[1000..65536]);
    assert_eq!(fake.upload_requests().len(), 1, "cached request must not upload");
    assert_eq!(fake.metadata_calls(), 1);
}

#[tokio::test]
async fn telegram_proxy_full_get_returns_200_exact_body_and_empty_file_is_safe() {
    let data = pattern_bytes(200_000, 17);
    let fake = FakeTransferTransport::new(data.clone());
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let service = Arc::new(service);
    service.start_worker();
    let source = Arc::new(FakeProxySource {
        service,
        far_seek_calls: Mutex::new(Vec::new()),
    });
    let (port, _events) = spawn_fake_proxy(source);
    let path = format!("tg/{PEER}/{MSG}");

    let response = telegram_proxy_get(port, &path, None).await;
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers().get("content-length").unwrap(), "200000");
    assert!(response.headers().get("content-range").is_none());
    assert_eq!(response.headers().get("accept-ranges").unwrap(), "bytes");
    assert_eq!(response.headers().get("content-type").unwrap(), "audio/mpeg");
    assert_eq!(response_body(response).await, data);

    let empty_fake = FakeTransferTransport::new(Vec::new());
    let (_empty_clock_slot, empty_clock) = manual_clock(1_000);
    let (empty_service, _empty_cache) = make_service(&empty_fake, empty_clock).await;
    let empty_service = Arc::new(empty_service);
    empty_service.start_worker();
    let empty_source = Arc::new(FakeProxySource {
        service: empty_service,
        far_seek_calls: Mutex::new(Vec::new()),
    });
    let (empty_port, _empty_events) = spawn_fake_proxy(empty_source);

    let empty_response = telegram_proxy_get(empty_port, &path, None).await;
    assert_eq!(empty_response.status(), 200);
    assert_eq!(empty_response.headers().get("content-length").unwrap(), "0");
    assert!(response_body(empty_response).await.is_empty());

    let empty_range = telegram_proxy_get(empty_port, &path, Some("bytes=0-")).await;
    assert_eq!(empty_range.status(), 416);
    assert_eq!(
        empty_range.headers().get("content-range").unwrap(),
        "bytes */0"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn telegram_proxy_far_seek_calls_far_seek_and_serves_exact_seek_bytes() {
    let data = pattern_bytes(1_500_000, 13);
    let fake = FakeTransferTransport::new(data.clone());
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let service = Arc::new(service);
    service.start_worker();
    let source = Arc::new(FakeProxySource {
        service,
        far_seek_calls: Mutex::new(Vec::new()),
    });
    let (port, _events) = spawn_fake_proxy(Arc::clone(&source));
    let path = format!("tg/{PEER}/{MSG}");

    let first = telegram_proxy_get(port, &path, Some("bytes=0-65535")).await;
    assert_eq!(first.status(), 206);
    assert_eq!(response_body(first).await, data[..65536]);
    assert!(source.far_seek_calls.lock().unwrap().is_empty());

    let seek_start: u64 = 1_048_576;
    let seek_end = seek_start + 65_535;
    let range = format!("bytes={seek_start}-{seek_end}");
    let seek = telegram_proxy_get(port, &path, Some(&range)).await;
    assert_eq!(seek.status(), 206);
    assert_eq!(
        seek.headers().get("content-range").unwrap(),
        format!("bytes {seek_start}-{seek_end}/1500000").as_str()
    );
    assert_eq!(
        response_body(seek).await,
        data[seek_start as usize..=seek_end as usize]
    );
    assert_eq!(
        source.far_seek_calls.lock().unwrap().as_slice(),
        &[(PEER, MSG, seek_start)]
    );
    let uploads = fake.upload_requests();
    assert_eq!(uploads.len(), 2, "first chunk + seek chunk only");
    assert_eq!(uploads[1].offset, seek_start);
    assert_eq!(uploads[1].kind, RequestKind::Stream);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn telegram_proxy_body_waits_for_gated_chunk_then_streams_exact_bytes() {
    let data = pattern_bytes(150_000, 29);
    let fake = FakeTransferTransport::new(data.clone());
    let (_clock_slot, clock) = manual_clock(1_000);
    let (service, _cache) = make_service(&fake, clock).await;
    let service = Arc::new(service);
    service.start_worker();
    fake.close_gate();
    let source = Arc::new(FakeProxySource {
        service,
        far_seek_calls: Mutex::new(Vec::new()),
    });
    let (port, _events) = spawn_fake_proxy(source);
    let path = format!("tg/{PEER}/{MSG}");

    let request_path = path.clone();
    let request = tokio::spawn(async move {
        let response = telegram_proxy_get(port, &request_path, Some("bytes=0-131071")).await;
        let status = response.status().as_u16();
        (status, response_body(response).await)
    });
    wait_until(|| fake.upload_requests().len() == 1).await;
    assert!(
        !request.is_finished(),
        "response body must wait for the missing chunk instead of finishing early"
    );
    fake.open_gate();
    let (status, body) = tokio::time::timeout(Duration::from_secs(5), request)
        .await
        .expect("gated body resumed within bounded time")
        .expect("request task");
    assert_eq!(status, 206);
    assert_eq!(body, data[..131_072]);
    assert_eq!(fake.upload_requests().len(), 1);
}

#[test]
fn parse_file_key_and_remaining_transport_error_variants_are_characterized() {
    assert_eq!(
        parse_file_key("tg:12345:77"),
        Some(FileRefKey {
            peer_id: 12345,
            message_id: 77,
        })
    );
    assert_eq!(
        parse_file_key("tg:-100123:0"),
        Some(FileRefKey {
            peer_id: -100123,
            message_id: 0,
        })
    );
    for bad in [
        "",
        "tg:",
        "tg:123",
        "tg:123:77:extra",
        "xx:1:2",
        "tg:abc:2",
        "tg:1:abc",
    ] {
        assert_eq!(parse_file_key(bad), None, "{bad}");
    }
    assert_eq!(
        map_upload_invocation_error(InvocationError::Io(std::io::Error::other("io"))),
        UploadError::Retryable
    );
    assert_eq!(
        map_upload_invocation_error(InvocationError::Session(Box::new(std::io::Error::other(
            "session"
        )))),
        UploadError::Retryable
    );
    assert_eq!(
        map_upload_invocation_error(InvocationError::InvalidDc),
        UploadError::Fatal
    );
    assert_eq!(
        map_cdn_invocation_error(InvocationError::Io(std::io::Error::other("io"))),
        CdnTransportError::Retryable
    );
    assert_eq!(
        map_cdn_invocation_error(InvocationError::InvalidDc),
        CdnTransportError::Protocol("cdn dc unreachable or unauthorized".to_string())
    );
}

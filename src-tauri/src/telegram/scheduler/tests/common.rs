use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};

pub(super) use super::super::config::{
    parse_dc_options_json, select_dc_routes, select_dc_routes_with, AccountBudget, DcOptionInfo,
    RuntimeLimits, SchedulerConfig, DEFAULT_LARGE_QUEUE_MAX_ACTIVE,
    DEFAULT_PREMIUM_SPEEDUP_NOTIFY_PERIOD_SECS, DEFAULT_SMALL_QUEUE_MAX_ACTIVE,
    FREE_MAX_CONNECTIONS_PER_DC, FREE_MAX_IN_FLIGHT_BYTES_PER_DC,
    PREMIUM_MAX_CONNECTIONS_PER_DC, PREMIUM_MAX_IN_FLIGHT_BYTES_PER_DC,
};
pub(super) use super::super::core::{
    ErrorAction, Priority, RequestId, RequestKind, Scheduler, SchedulerError, TransferRequest,
    AIMD_INITIAL_CONNECTIONS, CIRCUIT_BREAKER_COOLDOWN_MS, FAR_SEEK_THRESHOLD_BYTES,
    FLOOD_JITTER_MAX_MS, MAX_REQUEST_ATTEMPTS, PLAYBACK_MIN_RESERVATION_BYTES_PER_SEC,
};
pub(super) use super::super::plan::{
    is_valid_file_request, plan_chunk_requests, validate_part_size, ChunkRequest, PlanError,
    BULK_PART_SIZE_BYTES, FILE_CHUNK_BOUNDARY_BYTES, FILE_OFFSET_ALIGNMENT_BYTES,
    LARGE_FILE_THRESHOLD_BYTES, STREAM_PART_SIZE_BYTES,
};
pub(super) use super::super::transport::{
    BoxFut, TransportError, UploadError, UploadFileRequest, UploadTransport,
};

pub(super) const KIB: u64 = 1024;
pub(super) const MIB: u64 = 1024 * 1024;
pub(super) const JITTER_MS: u64 = 100;

pub(super) fn account_a_options() -> Vec<DcOptionInfo> {
    vec![
        DcOptionInfo {
            id: 2,
            address: "10.0.0.2".into(),
            port: 443,
            media_only: false,
            is_static: true,
        },
        DcOptionInfo {
            id: 2,
            address: "10.0.0.12".into(),
            port: 443,
            media_only: true,
            is_static: false,
        },
        DcOptionInfo {
            id: 4,
            address: "10.0.0.4".into(),
            port: 443,
            media_only: false,
            is_static: true,
        },
    ]
}

pub(super) fn account_b_options() -> Vec<DcOptionInfo> {
    vec![
        DcOptionInfo {
            id: 2,
            address: "10.0.1.2".into(),
            port: 443,
            media_only: false,
            is_static: true,
        },
        DcOptionInfo {
            id: 4,
            address: "10.0.1.4".into(),
            port: 443,
            media_only: false,
            is_static: true,
        },
        DcOptionInfo {
            id: 4,
            address: "10.0.1.14".into(),
            port: 443,
            media_only: true,
            is_static: false,
        },
    ]
}

pub(super) fn config(limits: RuntimeLimits) -> SchedulerConfig {
    SchedulerConfig {
        runtime_limits: limits,
        dc_routes: select_dc_routes(&account_a_options()),
    }
}

pub(super) fn scheduler(limits: RuntimeLimits) -> Scheduler {
    Scheduler::new(config(limits), false, 0).with_jitter(|| JITTER_MS)
}

pub(super) fn premium_scheduler(limits: RuntimeLimits) -> Scheduler {
    Scheduler::new(config(limits), true, 0).with_jitter(|| JITTER_MS)
}

#[allow(clippy::too_many_arguments)] // test helper mirrors TransferRequest's fields 1:1
pub(super) fn request(
    file_key: &str,
    dc_id: i32,
    offset: u64,
    limit: u32,
    priority: Priority,
    kind: RequestKind,
    file_bitrate_bps: u64,
    file_size: u64,
) -> TransferRequest {
    TransferRequest {
        file_key: file_key.to_string(),
        dc_id,
        offset,
        limit,
        priority,
        kind,
        file_bitrate_bps,
        file_size,
    }
}

pub(super) fn bulk(file_key: &str, limit: u32, priority: Priority, file_size: u64) -> TransferRequest {
    request(
        file_key,
        2,
        0,
        limit,
        priority,
        RequestKind::Bulk,
        0,
        file_size,
    )
}

pub(super) fn ramp_aimd(sched: &mut Scheduler, dc_id: i32, target: usize) {
    let mut guard = 0;
    while sched.aimd_connections(dc_id) < target && guard < 32 {
        let id = sched
            .enqueue(
                TransferRequest {
                    file_key: "ramp".into(),
                    dc_id,
                    offset: 0,
                    limit: 4096,
                    priority: Priority::P2,
                    kind: RequestKind::Bulk,
                    file_bitrate_bps: 0,
                    file_size: 4096,
                },
                0,
            )
            .unwrap();
        let grants = sched.poll(0);
        assert!(grants.iter().any(|g| g.id == id), "ramp grant expected");
        sched.on_complete(id, 100, 4096).unwrap();
        guard += 1;
    }
    assert_eq!(sched.aimd_connections(dc_id), target);
}

pub(super) fn three_dc_options() -> Vec<DcOptionInfo> {
    let mut options = account_a_options();
    options.push(DcOptionInfo {
        id: 4,
        address: "10.0.0.14".into(),
        port: 443,
        media_only: true,
        is_static: false,
    });
    options.push(DcOptionInfo {
        id: 1,
        address: "10.0.0.11".into(),
        port: 443,
        media_only: true,
        is_static: false,
    });
    options
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum FakeResponse {
    Bytes(Vec<u8>),
    FloodWait(u64),
    PremiumFloodWait(u64),
    Retryable,
    Fatal,
    FileMigrate(i32),
}

struct FakeState {
    script: VecDeque<FakeResponse>,
    requests: Vec<UploadFileRequest>,
    app_config_json: String,
    dc_config_json: String,
    fail_limits: bool,
    fail_dc_options: bool,
}

#[derive(Clone)]
pub(super) struct FakeUploadClient {
    state: Arc<Mutex<FakeState>>,
}

impl FakeUploadClient {
    pub(super) fn new(app_config_json: &str, dc_config_json: &str) -> Self {
        Self {
            state: Arc::new(Mutex::new(FakeState {
                script: VecDeque::new(),
                requests: Vec::new(),
                app_config_json: app_config_json.to_string(),
                dc_config_json: dc_config_json.to_string(),
                fail_limits: false,
                fail_dc_options: false,
            })),
        }
    }

    fn lock(&self) -> MutexGuard<'_, FakeState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub(super) fn push(&self, response: FakeResponse) {
        self.lock().script.push_back(response);
    }

    pub(super) fn requests(&self) -> Vec<UploadFileRequest> {
        self.lock().requests.clone()
    }

    pub(super) fn set_fail_limits(&self, fail: bool) {
        self.lock().fail_limits = fail;
    }
}

impl UploadTransport for FakeUploadClient {
    fn upload_get_file<'a>(
        &'a self,
        request: UploadFileRequest,
    ) -> BoxFut<'a, Result<Vec<u8>, UploadError>> {
        let state = Arc::clone(&self.state);
        Box::pin(async move {
            let mut data = state.lock().unwrap_or_else(|p| p.into_inner());
            data.requests.push(request);
            match data.script.pop_front().unwrap_or(FakeResponse::Bytes(vec![0u8; 16])) {
                FakeResponse::Bytes(bytes) => Ok(bytes),
                FakeResponse::FloodWait(seconds) => Err(UploadError::FloodWait { seconds }),
                FakeResponse::PremiumFloodWait(seconds) => {
                    Err(UploadError::PremiumFloodWait { seconds })
                }
                FakeResponse::Retryable => Err(UploadError::Retryable),
                FakeResponse::Fatal => Err(UploadError::Fatal),
                FakeResponse::FileMigrate(dc_id) => Err(UploadError::FileMigrate { dc_id }),
            }
        })
    }

    fn fetch_runtime_limits(&self) -> BoxFut<'_, Result<RuntimeLimits, TransportError>> {
        Box::pin(async move {
            let state = self.lock();
            if state.fail_limits {
                return Err(TransportError::Timeout);
            }
            Ok(RuntimeLimits::from_app_config_json(&state.app_config_json))
        })
    }

    fn fetch_dc_options(&self) -> BoxFut<'_, Result<Vec<DcOptionInfo>, TransportError>> {
        Box::pin(async move {
            let state = self.lock();
            if state.fail_dc_options {
                return Err(TransportError::Network);
            }
            Ok(parse_dc_options_json(&state.dc_config_json))
        })
    }
}

pub(super) fn dc_config_json() -> &'static str {
    r#"{"dc_options":[
        {"id":2,"ip_address":"10.0.0.2","port":443,"media_only":false,"static":true},
        {"id":2,"ip_address":"10.0.0.12","port":443,"media_only":true,"static":false},
        {"id":4,"ip_address":"10.0.0.4","port":443,"media_only":false,"static":true},
        {"id":4,"ip_address":"10.0.0.14","port":443,"media_only":true,"static":false}
    ]}"#
}

pub(super) struct Harness {
    pub(super) scheduler: Scheduler,
    pub(super) client: FakeUploadClient,
    pub(super) now_ms: u64,
}

impl Harness {
    pub(super) async fn new(app_config_json: &str, premium: bool) -> Self {
        let client = FakeUploadClient::new(app_config_json, dc_config_json());
        let limits = client.fetch_runtime_limits().await.expect("limits");
        let options = client.fetch_dc_options().await.expect("dc options");
        let config = SchedulerConfig {
            runtime_limits: limits,
            dc_routes: select_dc_routes(&options),
        };
        Self {
            scheduler: Scheduler::new(config, premium, 0).with_jitter(|| JITTER_MS),
            client,
            now_ms: 0,
        }
    }

    /// Polls grants and sends them through the fake transport without feeding
    /// completion callbacks (keeps requests in-flight until `finish`).
    pub(super) async fn dispatch(&mut self) -> Vec<(RequestId, Result<Vec<u8>, UploadError>)> {
        let grants = self.scheduler.poll(self.now_ms);
        let mut results = Vec::new();
        for grant in grants {
            let request = self.scheduler.to_upload_request(&grant);
            let result = self.client.upload_get_file(request).await;
            results.push((grant.id, result));
        }
        results
    }

    pub(super) fn finish(&mut self, results: &[(RequestId, Result<Vec<u8>, UploadError>)], complete_after_ms: u64) {
        let finished_at = self.now_ms + complete_after_ms;
        for (id, result) in results {
            match result {
                Ok(bytes) => {
                    self.scheduler
                        .on_complete(*id, finished_at, bytes.len() as u64)
                        .unwrap();
                }
                Err(err) => {
                    self.scheduler
                        .on_error(*id, finished_at, err.clone())
                        .unwrap();
                }
            }
        }
        self.now_ms = finished_at;
    }

    pub(super) async fn pump(&mut self, complete_after_ms: u64) -> Vec<(RequestId, Result<Vec<u8>, UploadError>)> {
        let results = self.dispatch().await;
        self.finish(&results, complete_after_ms);
        results
    }

    pub(super) async fn ramp_aimd(&mut self, dc_id: i32, target: usize) {
        let mut guard = 0;
        while self.scheduler.aimd_connections(dc_id) < target && guard < 32 {
            self.scheduler
                .enqueue(
                    request("ramp", dc_id, 0, 4096, Priority::P2, RequestKind::Bulk, 0, MIB),
                    self.now_ms,
                )
                .unwrap();
            let results = self.pump(100).await;
            assert_eq!(results.len(), 1, "ramp grant");
            guard += 1;
        }
        assert_eq!(self.scheduler.aimd_connections(dc_id), target);
    }
}

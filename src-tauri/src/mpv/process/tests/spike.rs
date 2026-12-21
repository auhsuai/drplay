use super::*;
use std::path::Path;

/// Real end-to-end spike against the fetched sidecar: spawn mpv, connect
/// the JSON IPC pipe, load a local wav, read `time-pos`, observe property
/// changes, write the sidecar log and quit. Run explicitly:
/// `cargo test mpv:: -- --ignored --nocapture`
/// (requires src-tauri/bin/mpv-x86_64-pc-windows-msvc.exe, i.e. fetch-mpv.mjs).
#[tokio::test]
#[ignore = "spike against the real mpv sidecar binary"]
async fn mpv_real_pipeline_spike() {
    use crate::mpv::ipc::{EventSink, IpcMessage, MpvIpc};
    use serde_json::json;
    use std::sync::Mutex;

    const SPIKE_PROPERTY_WAIT_SECS: u64 = 10;
    const SPIKE_SAMPLE_FILE_CANDIDATES: &[&str] = &[
        r"C:\Windows\Media\Alarm01.wav",
        r"C:\Windows\Media\Windows Ding.wav",
        r"C:\Windows\Media\chimes.wav",
    ];

    let sample_file = SPIKE_SAMPLE_FILE_CANDIDATES
        .iter()
        .find(|candidate| Path::new(candidate).is_file())
        .ok_or_else(|| "no local wav sample found for the spike".to_string())
        .expect("spike needs a local wav sample");

    let log_dir = std::env::temp_dir().join(format!(
        "drplay-mpv-spike-logs-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&log_dir).expect("spike log dir must be creatable");
    let log_file = log_dir.join(MPV_LOG_FILE_NAME);

    let pipe_name = new_pipe_name();
    let spawned = spawn_mpv_resolving(&pipe_name, Some(log_file.as_path()))
        .expect("sidecar must spawn");
    let mut child = spawned.child;
    // Keep the job alive for the spike duration: dropping it would
    // terminate mpv via KILL_ON_JOB_CLOSE before the pipeline runs.
    let _job = spawned.job;
    println!(
        "[spike] spawned mpv (pipe: {pipe_name}, log: {})",
        log_file.display()
    );

    let client = connect_pipe(&pipe_name).await.expect("pipe must connect");
    println!("[spike] pipe connected");

    let received: std::sync::Arc<Mutex<Vec<IpcMessage>>> = Default::default();
    let sink: EventSink = {
        let received = received.clone();
        std::sync::Arc::new(move |message, _epoch, _conn| received.lock().unwrap().push(message))
    };
    let ipc = MpvIpc::new(client, sink);

    for &(observe_id, property) in &[
        (1u64, "time-pos"),
        (2, "duration"),
        (3, "pause"),
        (4, "paused-for-cache"),
        (5, "demuxer-cache-state"),
    ] {
        ipc.send_command(vec![json!("observe_property"), json!(observe_id), json!(property)])
            .await
            .expect("observe_property must succeed");
    }
    println!("[spike] 5 properties observed");

    let load_result = ipc
        .send_command(vec![json!("loadfile"), json!(sample_file), json!("replace")])
        .await
        .map(|data| data.to_string())
        .map_err(|error| error.clone());
    println!("[spike] loadfile {sample_file} -> {load_result:?}");
    load_result.expect("loadfile must succeed");

    // time-pos must start ticking once playback begins.
    let deadline = Instant::now() + Duration::from_secs(SPIKE_PROPERTY_WAIT_SECS);
    let mut time_pos_seen: Option<f64> = None;
    while Instant::now() < deadline {
        if let Ok(value) = ipc
            .send_command(vec![json!("get_property"), json!("time-pos")])
            .await
        {
            if let Some(secs) = value.as_f64() {
                if secs > 0.0 {
                    time_pos_seen = Some(secs);
                    break;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let time_pos = time_pos_seen.expect("time-pos must tick above zero within the wait window");
    println!("[spike] get_property time-pos -> {time_pos}");
    assert!(
        time_pos > 0.0 && time_pos < 60.0,
        "time-pos must tick inside the sample length, got {time_pos}"
    );

    let change_count = received.lock().unwrap().len();
    let names: Vec<String> = received
        .lock()
        .unwrap()
        .iter()
        .filter_map(|message| match message {
            IpcMessage::PropertyChange { name, .. } => Some(name.clone()),
            _ => None,
        })
        .collect();
    println!("[spike] property-change events received: {change_count} ({names:?})");
    assert!(
        change_count > 0,
        "at least one property-change event must arrive over IPC"
    );
    assert!(
        names.iter().any(|name| name == "time-pos"),
        "observed time-pos must produce property-change events"
    );

    let quit_result = ipc.send_command(vec![json!("quit")]).await;
    println!("[spike] quit -> {quit_result:?}");
    quit_result.expect("quit must succeed");
    tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .expect("mpv must exit after quit")
        .expect("child wait must not error");
    println!("[spike] mpv exited cleanly");

    // F2 verification: the sidecar wrote its own log at the requested path
    // (with --no-terminal in effect) — the diagnostics a wedged chain
    // needs (cplayer/demuxer/ao lines) are actually captured.
    let log_text = std::fs::read_to_string(&log_file).expect("sidecar log must exist");
    println!("[spike] sidecar log: {} bytes", log_text.len());
    assert!(
        log_text.len() > 1000,
        "sidecar log must carry the verbose session, got {} bytes",
        log_text.len()
    );
    assert!(
        log_text.contains("[cplayer]"),
        "sidecar log must include cplayer messages"
    );
    assert!(
        log_text.contains(sample_file),
        "sidecar log must record the loaded file"
    );

    std::fs::remove_dir_all(&log_dir).ok();
}

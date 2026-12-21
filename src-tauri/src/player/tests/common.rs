use std::collections::BTreeSet;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::mpv::IpcMessage;

use super::super::ffi;

pub(crate) type Collected = Arc<Mutex<Vec<(IpcMessage, u64, u64)>>>;

/// Engine tests share one process: serialize them so thread counting, process
/// scanning and audio startup stay deterministic (cargo test is parallel by
/// default). The S2 render tests (player::render::tests) take the same lock.
static ENGINE_TEST_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn serial() -> std::sync::MutexGuard<'static, ()> {
    ENGINE_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Skip (loudly) when the DLL is missing; the S1 environment ships it.
pub(crate) fn engine_available() -> bool {
    match ffi::resolve_libmpv_dll() {
        Ok(_) => true,
        Err(resolve_error) => {
            eprintln!("SKIP: libmpv DLL unavailable, integration test not run: {resolve_error}");
            false
        }
    }
}

pub(crate) fn collector() -> (crate::mpv::EventSink, Collected) {
    let collected: Collected = Arc::new(Mutex::new(Vec::new()));
    let sink: crate::mpv::EventSink = {
        let collected = Arc::clone(&collected);
        Arc::new(move |message, epoch, conn| {
            collected.lock().unwrap().push((message, epoch, conn))
        })
    };
    (sink, collected)
}

pub(crate) fn command(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_string()).collect()
}

pub(crate) fn wait_for(
    collected: &Collected,
    timeout: Duration,
    predicate: impl Fn(&(IpcMessage, u64, u64)) -> bool,
) -> Option<(IpcMessage, u64, u64)> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(found) =
            collected.lock().unwrap().iter().find(|entry| predicate(entry)).cloned()
        {
            return Some(found);
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

pub(crate) fn is_event(message: &IpcMessage, name: &str) -> bool {
    matches!(message, IpcMessage::MpvEvent { event, .. } if event == name)
}

pub(crate) fn end_file_fields(message: &IpcMessage) -> Option<(Option<String>, Option<String>)> {
    match message {
        IpcMessage::MpvEvent { event, reason, error } if event == "end-file" => {
            Some((reason.clone(), error.clone()))
        }
        _ => None,
    }
}

pub(crate) fn property_number(message: &IpcMessage, property: &str) -> Option<f64> {
    match message {
        IpcMessage::PropertyChange { name, data } if name == property => data.as_f64(),
        _ => None,
    }
}

pub(crate) fn close_event_count(collected: &Collected) -> usize {
    collected
        .lock()
        .unwrap()
        .iter()
        .filter(|(message, _, _)| matches!(message, IpcMessage::ConnectionClosed { .. }))
        .count()
}

/// Threads of this process whose thread description equals `name` (the
/// engine's `libmpv-events` or the render slice's `libmpv-render`). Counting
/// OUR named threads is immune to the test harness's own threads, unlike a
/// whole-process count (which is polluted by libtest parallelism).
pub(crate) fn named_thread_count(name: &str) -> u32 {
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, THREADENTRY32, TH32CS_SNAPTHREAD,
    };
    use windows_sys::Win32::System::Threading::{
        GetThreadDescription, OpenThread, THREAD_QUERY_LIMITED_INFORMATION,
    };
    let mut count = 0u32;
    // SAFETY: plain read-only snapshot walk; every handle is closed and the
    // description buffer is freed on the path that allocated it.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return 0;
        }
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
        let owner = std::process::id();
        if Thread32First(snapshot, &mut entry) != 0 {
            loop {
                if entry.th32OwnerProcessID == owner {
                    let thread = OpenThread(THREAD_QUERY_LIMITED_INFORMATION, 0, entry.th32ThreadID);
                    if !thread.is_null() {
                        let mut description: *mut u16 = std::ptr::null_mut();
                        if GetThreadDescription(thread, &mut description) >= 0
                            && !description.is_null()
                        {
                            let mut length = 0usize;
                            while *description.add(length) != 0 {
                                length += 1;
                            }
                            let description_text = String::from_utf16_lossy(
                                std::slice::from_raw_parts(description, length),
                            );
                            if description_text == name {
                                count += 1;
                            }
                            LocalFree(description as _);
                        }
                        CloseHandle(thread);
                    }
                }
                if Thread32Next(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
    }
    count
}

/// Poll the named-thread count until it reaches `expected` (thread naming is
/// applied by the new thread itself, so a just-spawned thread may briefly
/// still be nameless).
pub(crate) fn wait_for_named_threads(name: &str, expected: u32, timeout: Duration) -> u32 {
    let deadline = Instant::now() + timeout;
    loop {
        let count = named_thread_count(name);
        if count == expected || Instant::now() >= deadline {
            return count;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

static WINDOW_SCAN_PID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
static WINDOW_VISIBLE_COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
static WINDOW_HIDDEN_COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

unsafe extern "system" fn count_owned_window(
    hwnd: *mut std::ffi::c_void,
    param: isize,
) -> i32 {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowThreadProcessId, IsWindowVisible,
    };
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, &mut pid);
    if pid == WINDOW_SCAN_PID.load(std::sync::atomic::Ordering::SeqCst) {
        if IsWindowVisible(hwnd) != 0 {
            WINDOW_VISIBLE_COUNT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        } else {
            WINDOW_HIDDEN_COUNT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }
    let _ = param;
    1 // continue enumeration
}

/// `(visible, hidden)` top-level windows owned by this process. The S2
/// no-window invariant: the VISIBLE count must never grow while the engine
/// runs (the render anchor window is deliberately HIDDEN and is counted in
/// the second number for transparency).
pub(crate) fn window_visibility_counts() -> (u32, u32) {
    use windows_sys::Win32::UI::WindowsAndMessaging::EnumWindows;
    WINDOW_SCAN_PID.store(std::process::id(), std::sync::atomic::Ordering::SeqCst);
    WINDOW_VISIBLE_COUNT.store(0, std::sync::atomic::Ordering::SeqCst);
    WINDOW_HIDDEN_COUNT.store(0, std::sync::atomic::Ordering::SeqCst);
    // SAFETY: the callback only reads its arguments and bumps statics.
    unsafe { EnumWindows(Some(count_owned_window), 0) };
    (
        WINDOW_VISIBLE_COUNT.load(std::sync::atomic::Ordering::SeqCst),
        WINDOW_HIDDEN_COUNT.load(std::sync::atomic::Ordering::SeqCst),
    )
}

/// PIDs of running `mpv*` processes (the sidecar would be `mpv.exe`).
pub(crate) fn mpv_process_ids() -> BTreeSet<u32> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    let mut found = BTreeSet::new();
    // SAFETY: read-only snapshot walk, dwSize set as required.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return found;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                let name_bytes =
                    entry.szExeFile.split(|unit| *unit == 0).next().unwrap_or(&[]);
                let name = String::from_utf16_lossy(name_bytes).to_ascii_lowercase();
                if name.starts_with("mpv") {
                    found.insert(entry.th32ProcessID);
                }
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
    }
    found
}

/// 3 seconds of 440 Hz PCM16 mono — long enough that the pause lands before
/// eof, short enough to keep the smoke fast (the engine is stopped early).
const TEST_WAV_SECONDS: u32 = 3;

pub(crate) fn write_test_wav(path: &Path) {
    let sample_rate: u32 = 44_100;
    let sample_count = sample_rate * TEST_WAV_SECONDS;
    let mut samples: Vec<u8> = Vec::with_capacity((sample_count * 2) as usize);
    for index in 0..sample_count {
        let t = f64::from(index) / f64::from(sample_rate);
        let sample = (t * 440.0 * std::f64::consts::TAU).sin() * 0.2;
        let pcm = (sample * f64::from(i16::MAX)) as i16;
        samples.extend_from_slice(&pcm.to_le_bytes());
    }
    let data_len = samples.len() as u32;
    let mut file: Vec<u8> = Vec::with_capacity(44 + samples.len());
    file.extend_from_slice(b"RIFF");
    file.extend_from_slice(&(36 + data_len).to_le_bytes());
    file.extend_from_slice(b"WAVE");
    file.extend_from_slice(b"fmt ");
    file.extend_from_slice(&16u32.to_le_bytes()); // PCM header size
    file.extend_from_slice(&1u16.to_le_bytes()); // format = PCM
    file.extend_from_slice(&1u16.to_le_bytes()); // mono
    file.extend_from_slice(&sample_rate.to_le_bytes());
    file.extend_from_slice(&(sample_rate * 2).to_le_bytes()); // byte rate
    file.extend_from_slice(&2u16.to_le_bytes()); // block align
    file.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    file.extend_from_slice(b"data");
    file.extend_from_slice(&data_len.to_le_bytes());
    file.extend_from_slice(&samples);
    std::fs::write(path, file).expect("test WAV fixture must be writable");
}

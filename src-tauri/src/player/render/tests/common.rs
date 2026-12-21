use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::super::{PixelSample, RenderSurface};
use crate::player::engine::Engine;
use crate::player::tests::{collector, command};

/// HEVC Main10 1080p (bench fixture).
pub(super) const FIXTURE_HEVC10: &str =
    r"C:\Users\admin\AppData\Local\Temp\opencode\drplay-bench\fixtures\hevc10-1080p.mkv";
/// HEVC 8-bit 1080p (bench fixture).
pub(super) const FIXTURE_HEVC8: &str =
    r"C:\Users\admin\AppData\Local\Temp\opencode\drplay-bench\fixtures\hevc8-1080p.mkv";
/// H264 4K WEB-DL (real media; the 2160p case of the hwdec matrix).
pub(super) const REAL_H264_4K: &str = r"E:\Mushoku_Tensei_Vietsub\S02\[ToonsHub] Mushoku Tensei_ Jobless Reincarnation - S02E01 (JAP 2160p x264 AAC) [Multi-Subs].mkv";

/// A channel value above this counts as a non-black pixel (8-bit, so 10 is
/// comfortably above measurement/rounding noise but far below any real
/// picture content).
pub(super) const NON_BLACK_CHANNEL_THRESHOLD: u8 = 10;

pub(super) fn media_or_skip(path: &str) -> Option<PathBuf> {
    let candidate = PathBuf::from(path);
    if candidate.is_file() {
        Some(candidate)
    } else {
        eprintln!("SKIP: media fixture missing: {path}");
        None
    }
}

/// A fresh engine with the output muted (fixtures carry audio; a 440 Hz test
/// tone has no business being audible during a test run).
pub(super) fn muted_engine() -> Arc<Engine> {
    let (sink, _collected) = collector();
    let engine = Engine::create(sink).expect("engine must create with a render context");
    engine
        .send_command(&command(&["set_property", "volume", "0"]))
        .expect("volume must be settable");
    engine
}

/// `loadfile replace`, returning the bumped load epoch (sanity-checked by the
/// callers that care).
pub(super) fn load(engine: &Engine, media: &Path) -> u64 {
    let media_path = media.to_string_lossy().into_owned();
    engine
        .send_command(&command(&["loadfile", media_path.as_str(), "replace"]))
        .expect("loadfile must be accepted")
        .load_epoch
}

pub(super) fn wait_for_frames(engine: &Engine, minimum: u64, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        let frames = engine.render_frame_count();
        if frames >= minimum {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "only {frames} frame(s) rendered in {timeout:?}; expected >= {minimum}"
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

pub(super) fn wait_until(timeout: Duration, mut condition: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if condition() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

pub(super) fn wait_for_property_string(engine: &Engine, property: &str, timeout: Duration) -> Option<String> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(value) = engine.get_property(property) {
            if let Some(text) = value.as_str() {
                if !text.is_empty() {
                    return Some(text.to_string());
                }
            }
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

pub(super) fn peak_channel(sample: &PixelSample) -> u8 {
    sample.pixels.iter().copied().max().unwrap_or(0)
}

/// Process-wide CPU time (kernel + user). Informational only — the test
/// process runs other test threads concurrently, so this is an upper bound.
pub(super) fn process_cpu_time() -> Option<Duration> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    let mut creation = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut exit = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut kernel = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut user = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    // SAFETY: the four out-parameters are live locals; GetCurrentProcess is a
    // pseudo-handle that needs no release.
    let ok = unsafe {
        GetProcessTimes(GetCurrentProcess(), &mut creation, &mut exit, &mut kernel, &mut user)
    };
    if ok == 0 {
        return None;
    }
    let to_u64 =
        |time: FILETIME| (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
    Some(Duration::from_nanos((to_u64(kernel) + to_u64(user)).saturating_mul(100)))
}

mod hidden_window {
    use windows_sys::Win32::Foundation::{GetLastError, HWND};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassW, WNDCLASSW, WS_POPUP,
    };

    const CLASS_NAME: &str = "DrPlayS3TestWindow";
    /// Win32 error `ERROR_CLASS_ALREADY_EXISTS` (1410).
    const ERROR_CLASS_ALREADY_EXISTS: u32 = 1410;

    pub(crate) struct HiddenTestWindow {
        hwnd: HWND,
    }

    impl HiddenTestWindow {
        pub(crate) fn create() -> Self {
            let class: Vec<u16> =
                CLASS_NAME.encode_utf16().chain(std::iter::once(0)).collect();
            // SAFETY: same contract as the production anchor window (gl.rs):
            // a NUL-terminated class name, a documentedly hidden popup style,
            // and every returned handle checked before use.
            unsafe {
                let instance = GetModuleHandleW(std::ptr::null());
                assert!(!instance.is_null(), "GetModuleHandleW(NULL) must succeed");
                let window_class = WNDCLASSW {
                    style: 0,
                    lpfnWndProc: Some(DefWindowProcW),
                    cbClsExtra: 0,
                    cbWndExtra: 0,
                    hInstance: instance,
                    hIcon: std::ptr::null_mut(),
                    hCursor: std::ptr::null_mut(),
                    hbrBackground: std::ptr::null_mut(),
                    lpszMenuName: std::ptr::null(),
                    lpszClassName: class.as_ptr(),
                };
                if RegisterClassW(&window_class) == 0 {
                    let error = GetLastError();
                    assert_eq!(
                        error, ERROR_CLASS_ALREADY_EXISTS,
                        "hidden test window class registration failed (win32 error {error})"
                    );
                }
                let hwnd = CreateWindowExW(
                    0,
                    class.as_ptr(),
                    std::ptr::null(),
                    WS_POPUP, // never WS_VISIBLE: the window stays hidden by construction
                    0,
                    0,
                    8,
                    8,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    instance,
                    std::ptr::null(),
                );
                assert!(!hwnd.is_null(), "the hidden test window must be creatable");
                Self { hwnd }
            }
        }

        pub(crate) fn hwnd(&self) -> usize {
            self.hwnd as usize
        }
    }

    impl Drop for HiddenTestWindow {
        fn drop(&mut self) {
            // SAFETY: the window was created by this test on this thread.
            unsafe { DestroyWindow(self.hwnd) };
        }
    }
}
pub(super) use hidden_window::HiddenTestWindow;

/// Engine with the composition pipeline attached to `hwnd` (composition is
/// created on the render thread during `create_with_window`).
pub(super) fn engine_with_window(hwnd: usize) -> Arc<Engine> {
    let (sink, _collected) = collector();
    let engine = Engine::create_with_window(sink, Some(hwnd))
        .expect("engine must create with the composition pipeline");
    engine
        .send_command(&command(&["set_property", "volume", "0"]))
        .expect("volume must be settable");
    engine
}

pub(super) fn wait_for_presented(
    surface: &RenderSurface,
    minimum: u64,
    timeout: Duration,
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        let presented = surface.presented_frame_count();
        if presented >= minimum {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "only {presented} frame(s) presented in {timeout:?}; expected >= {minimum}"
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

pub(super) fn time_pos(engine: &Engine) -> f64 {
    engine
        .get_property("time-pos")
        .ok()
        .and_then(|value| value.as_f64())
        .unwrap_or(0.0)
}

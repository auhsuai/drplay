//! DIP layout model of the composition bridge: base DPI and window DPI scale.

use windows::Win32::Foundation::HWND;
use windows::Win32::UI::HiDpi::GetDpiForWindow;

/// The DIP base DPI every DirectComposition conversion is relative to
/// (`GetDpiForWindow` returns 96 for a 100% monitor).
pub(crate) const DIP_BASE_DPI: f32 = 96.0;

/// The DPI scale of `hwnd` (`GetDpiForWindow / 96`). A failed query (invalid
/// window, pre-1607 OS) logs and assumes 100% instead of producing a NaN.
pub(crate) fn window_dpi_scale(hwnd: HWND) -> f32 {
    // SAFETY: plain user32 query on any handle value; an invalid handle
    // returns 0 instead of failing.
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    if dpi == 0 {
        log::warn!("[player] GetDpiForWindow failed; assuming {DIP_BASE_DPI} DPI");
        return 1.0;
    }
    dpi as f32 / DIP_BASE_DPI
}

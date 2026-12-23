//! Phase 3 S4: theme-synced native WINDOW background behind the WebView2.
//!
//! The Now Playing panel slides with a DOM WAAPI animation; the page is
//! transparent over the video rect (`html.drplay-host-visible`, see App.css)
//! and the fixed DOM backdrop was removed. The uncovered viewport strip during
//! a slide must therefore show the opaque theme color (`--player-bg-solid`),
//! not the black window erase brush the config (`backgroundColor` alpha 0)
//! leaves behind.
//!
//! IMPORTANT: only the WINDOW layer is set (`tauri::Window::set_background_color`,
//! which is window-only). `WebviewWindow::set_background_color` sets BOTH the
//! window and the WebView2 controller background; setting the WebView2 layer
//! opaque would paint over the DComp video visual underneath. The webview
//! background stays alpha 0 (from `tauri.conf.json`).
//!
//! Windows path: tao stores the color in its window state and handles
//! `WM_ERASEBKGND` by filling the client rect with a solid brush of that color
//! (`tao 0.37.1 platform_impl/windows/event_loop.rs`), then invalidates the
//! window. The color is validated in Rust before reaching any API.

use tauri::Manager;

/// Default light `--player-bg-solid` from `src/App.css` (#f3f4f6). Dark is
/// pushed by the frontend as soon as the theme class is applied.
pub(crate) const DEFAULT_BACKDROP_RGB: (u8, u8, u8) = (0xf3, 0xf4, 0xf6);

/// Parse a frontend-supplied opaque color: `#rrggbb` or `rgb(r, g, b)`
/// (whitespace tolerated). Alpha/other formats are deliberately rejected.
pub(crate) fn parse_css_color(input: &str) -> Result<(u8, u8, u8), String> {
    let value = input.trim();
    if let Some(hex) = value.strip_prefix('#') {
        if hex.len() != 6 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("color must be #rrggbb".to_string());
        }
        let red = u8::from_str_radix(&hex[0..2], 16).map_err(|_| "invalid red channel".to_string())?;
        let green =
            u8::from_str_radix(&hex[2..4], 16).map_err(|_| "invalid green channel".to_string())?;
        let blue =
            u8::from_str_radix(&hex[4..6], 16).map_err(|_| "invalid blue channel".to_string())?;
        return Ok((red, green, blue));
    }
    let lower = value.to_ascii_lowercase();
    let Some(inner) = lower
        .strip_prefix("rgb(")
        .and_then(|rest| rest.strip_suffix(')'))
    else {
        return Err("color must be #rrggbb or rgb(r, g, b)".to_string());
    };
    let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
    if parts.len() != 3 {
        return Err("rgb() needs exactly three channels".to_string());
    }
    let mut channels = [0u8; 3];
    for (index, part) in parts.iter().enumerate() {
        if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(format!("invalid rgb channel at index {index}"));
        }
        let channel: u16 = part
            .parse()
            .map_err(|_| format!("invalid rgb channel at index {index}"))?;
        if channel > 255 {
            return Err(format!("rgb channel out of range at index {index}"));
        }
        channels[index] = channel as u8;
    }
    Ok((channels[0], channels[1], channels[2]))
}

/// Apply the color to the main WINDOW only. `window` is the Tauri `Window`
/// (not `WebviewWindow`), so the WebView2 background stays untouched.
fn apply_window_background(window: &tauri::Window, rgb: (u8, u8, u8)) -> Result<(), String> {
    let (red, green, blue) = rgb;
    window
        .set_background_color(Some(tauri::window::Color(red, green, blue, 255)))
        .map_err(|error| format!("window set_background_color failed: {error}"))
}

/// Set the native WINDOW background to the validated theme color. The
/// `tauri::Window` argument (not `WebviewWindow`) is the window-only handle, so
/// the WebView2 controller background stays alpha 0 and the DComp video below
/// remains visible.
#[tauri::command]
pub fn set_video_backdrop_color(
    window: tauri::Window,
    color: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("backdrop color is owned by the main window".to_string());
    }
    let rgb = parse_css_color(&color)?;
    apply_window_background(&window, rgb)
}

/// Startup default so the window erase brush is never the config's black while
/// the frontend boots. The frontend overwrites it with the stored theme in its
/// first layout effect.
pub(crate) fn apply_startup_background(app: &tauri::AppHandle) {
    let Some(webview_window) = app.get_webview_window("main") else {
        log::warn!("[window-backdrop] startup background skipped: main window not found");
        return;
    };
    // `Webview::window()` is the window-only handle (same as the command's
    // injected `tauri::Window`); WebviewWindow::set_background_color would also
    // paint the WebView2 layer opaque.
    let window = webview_window.as_ref().window();
    if let Err(error) = apply_window_background(&window, DEFAULT_BACKDROP_RGB) {
        log::warn!("[window-backdrop] startup background failed: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hex_colors_case_insensitively() {
        assert_eq!(parse_css_color("#f3f4f6"), Ok((0xf3, 0xf4, 0xf6)));
        assert_eq!(parse_css_color("  #121212 "), Ok((0x12, 0x12, 0x12)));
        assert_eq!(parse_css_color("#FFFFFF"), Ok((255, 255, 255)));
        assert_eq!(parse_css_color("#000000"), Ok((0, 0, 0)));
    }

    #[test]
    fn parses_rgb_colors_with_spaces() {
        assert_eq!(parse_css_color("rgb(243, 244, 246)"), Ok((243, 244, 246)));
        assert_eq!(parse_css_color("RGB(18,18,18)"), Ok((18, 18, 18)));
        assert_eq!(parse_css_color("rgb(0, 0, 255)"), Ok((0, 0, 255)));
    }

    #[test]
    fn rejects_invalid_or_unsupported_colors() {
        for bad in [
            "",
            "black",
            "#fff",
            "#gggggg",
            "#f3f4f6ff",
            "rgb(256, 0, 0)",
            "rgb(-1, 0, 0)",
            "rgb(1, 2)",
            "rgb(1, 2, 3, 4)",
            "rgba(0, 0, 0, 1)",
            "rgb(1.5, 2, 3)",
            "rgb(1, 2, x)",
        ] {
            assert!(parse_css_color(bad).is_err(), "must reject {bad:?}");
        }
    }
}

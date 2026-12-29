// URL origin for the app's custom `drplay` Tauri protocol. On Windows/Android
// WebView2 cannot load a raw `drplay://` URL: wry serves the handler at
// `http://drplay.localhost/<route>` (mirrors Tauri's convertFileSrc origin).
// Other platforms serve it at `drplay://localhost/<route>`.
const WINDOWS_ANDROID_UA = /Windows|Android/i;

function usesLocalhostWorkaround(): boolean {
  if (typeof navigator === "undefined") return false;
  return WINDOWS_ANDROID_UA.test(navigator.userAgent);
}

/** Builds `<origin>/<pathAndQuery>` for the Rust `drplay` protocol handler. */
export function drplayProtocolUrl(pathAndQuery: string): string {
  const path = pathAndQuery.replace(/^\/+/, "");
  const origin = usesLocalhostWorkaround()
    ? "http://drplay.localhost"
    : "drplay://localhost";
  return `${origin}/${path}`;
}

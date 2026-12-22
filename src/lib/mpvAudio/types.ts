/** Read-only snapshot of a running engine taken on WebView boot. The caller
 *  pauses it first, then maps `path` to a track and seeds the paused session;
 *  missing/unavailable property reads stay null so the caller can fall back to
 *  the persisted position instead of inventing a value. */
export interface EngineBootSnapshot {
  conn: number;
  path: string | null;
  timePos: number | null;
  duration: number | null;
  pause: boolean | null;
  pausedForCache: boolean | null;
  volume: number | null;
  mute: boolean | null;
  audioDevice: string | null;
  voConfigured: boolean | null;
  idleActive: boolean | null;
}

/** One `stream-proxy-error` payload (R05) as the engine remembers it. Status
 *  memory only — never a display channel: mpv's end-file is the single place
 *  an error surfaces. */
export interface ProxyErrorRecord {
  fileId: string;
  status: number;
}

/** What the armed video-output watchdog belongs to: the track + load attempt
 *  + session epoch it was armed for. Fire-time checks compare against these
 *  so a superseded load can never retry/fail the track that replaced it. */
export interface VideoOutputWatchdogArmed {
  trackId: string;
  attempt: number;
  epoch: number;
}

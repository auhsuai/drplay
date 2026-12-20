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

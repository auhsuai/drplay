import { asNumber, isRecord } from "../mpvProtocol";
import { parseTelegramTrackId } from "../../utils/telegram";

export interface EngineStatus {
  running: boolean;
  conn: number | null;
}

/** Validate the `{running, conn}` reply of `mpv_engine_status`. */
export function parseEngineStatus(raw: unknown): EngineStatus | null {
  if (!isRecord(raw)) return null;
  const running = raw["running"];
  if (typeof running !== "boolean") return null;
  const conn = asNumber(raw["conn"]);
  if (running && conn === null) return null;
  return { running, conn: running ? conn : null };
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Extract the DrPlay track id from the stream-proxy URL mpv loaded:
 * - Drive:    `/stream/{capability}/{trackId}`
 * - Telegram: `/stream/{capability}/tg/{peerId}/{messageId}`
 * Returns null for an empty/unparseable/non-proxy path (caller cold-restores).
 */
export function trackIdFromEnginePath(rawPath: string | null): string | null {
  if (rawPath === null || rawPath.trim() === "") return null;
  let url: URL;
  try {
    url = new URL(rawPath);
  } catch {
    return null;
  }
  const rawSegments = url.pathname.split("/").filter(Boolean);
  if (rawSegments[0] !== "stream" || rawSegments.length < 3) return null;
  if (rawSegments[2] === "tg") {
    if (rawSegments.length < 5) return null;
    const peer = decodeSegment(rawSegments[3] ?? "");
    const message = decodeSegment(rawSegments[4] ?? "");
    if (peer === null || message === null) return null;
    const trackId = `${peer}:${message}`;
    return parseTelegramTrackId(trackId) === null ? null : trackId;
  }
  const trackId = decodeSegment(rawSegments[2] ?? "");
  return trackId === null || trackId === "" ? null : trackId;
}

/** True when the engine has a loaded file that can be mapped/adopted. */
export function isEngineSnapshotActive(snapshot: {
  idleActive: boolean | null;
  path: string | null;
}): boolean {
  return (
    snapshot.idleActive !== true &&
    trackIdFromEnginePath(snapshot.path) !== null
  );
}

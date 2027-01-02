import type { Track } from "../../../types";
import { isSportsRecordingTrack } from "../../../utils/sportsRecordings";
import { getValidToken } from "../../../utils/apiClient";
import {
  getPrefetchedStreamUrl,
  buildStreamUrl,
} from "../../../utils/streamPrefetcher";
import { captureError } from "../../../utils/errorLog";
import { classifyPlayerError } from "../utils";
import {
  buildTelegramStreamMarker,
  isTelegramTrack,
  parseTelegramTrackId,
} from "../../../utils/telegram";
import { telegramManifestPlaybackTarget } from "../../../utils/telegramManifest";
import { isHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { isHhpandaTrack } from "../../../utils/hhpandaRoot";
import { isStpTrack } from "../../../utils/sieutamphimRoot";
import { isSource3Track } from "../../../utils/source3Root";
import { resolveHhpandaPlaybackSource } from "../../../utils/hhpandaPlayback";
import {
  resolveStpPlaybackSource,
  stpPlaybackErrorCode,
} from "../../../utils/sieutamphimPlayback";
import {
  resolveSource3PlaybackSource,
  source3PlaybackErrorCode,
} from "../../../utils/source3Playback";
import { PLAYER_SESSION_MODULE } from "./constants";

export async function resolveSessionStreamUrl(
  track: Track,
  signal: AbortSignal,
  isAborted: () => boolean,
): Promise<string> {
  if (isSportsRecordingTrack(track)) return track.streamUrl;
  if (isSource3Track(track)) {
    if (!isHhpandaGateEnabled()) return "";
    try {
      const source = await resolveSource3PlaybackSource(track, { signal });
      if (isAborted()) return "";
      return source.url;
    } catch (e: unknown) {
      if (isAborted()) return "";
      if (e instanceof Error && e.name === "AbortError") return "";
      void captureError({
        level: "warn",
        source: PLAYER_SESSION_MODULE,
        message: `session-restore-video-source-3-fail: ${source3PlaybackErrorCode(e)}`,
      });
      return "";
    }
  }
  if (isStpTrack(track)) {
    // Gate off: skip quietly (S3 already filters restored STP tracks).
    if (!isHhpandaGateEnabled()) return "";
    try {
      const source = await resolveStpPlaybackSource(track, { signal });
      if (isAborted()) return "";
      return source.url;
    } catch (e: unknown) {
      if (isAborted()) return "";
      if (e instanceof Error && e.name === "AbortError") return "";
      void captureError({
        level: "warn",
        source: PLAYER_SESSION_MODULE,
        message: `session-restore-video-source-2-fail: ${stpPlaybackErrorCode(e)}`,
      });
      return "";
    }
  }
  if (isHhpandaTrack(track)) {
    try {
      const source = await resolveHhpandaPlaybackSource(track, { signal });
      if (isAborted()) return "";
      return source.url;
    } catch (e: unknown) {
      void captureError({
        level: "warn",
        source: PLAYER_SESSION_MODULE,
        message: `session-restore-hhpanda-fail: ${classifyPlayerError(e).message}`,
      });
      return "";
    }
  }
  const telegram = isTelegramTrack(track);
  const manifestTarget = telegramManifestPlaybackTarget(track);
  if (manifestTarget !== null) {
    return (
      getPrefetchedStreamUrl(track.id) ||
      buildTelegramStreamMarker({
        peerId: manifestTarget.peerId,
        messageId: manifestTarget.messageId,
      })
    );
  }
  const telegramTarget = telegram ? parseTelegramTrackId(track.id) : null;
  if (telegram) {
    return telegramTarget !== null
      ? getPrefetchedStreamUrl(track.id) ||
          buildTelegramStreamMarker(telegramTarget)
      : "";
  }
  const freshToken = await getValidToken(false, signal);
  if (isAborted() || !freshToken) return "";
  try {
    let streamUrl = getPrefetchedStreamUrl(track.id) || "";
    if (!streamUrl) {
      streamUrl =
        track.resourceKey !== undefined
          ? buildStreamUrl(track.id, track.originalName, track.resourceKey)
          : buildStreamUrl(track.id, track.originalName);
    }
    return streamUrl;
  } catch (e: unknown) {
    void captureError({
      level: "warn",
      source: PLAYER_SESSION_MODULE,
      message: `session-restore-stream-fail: ${classifyPlayerError(e).message}`,
    });
    return "";
  }
}

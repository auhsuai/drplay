import type { Track } from "../../../types";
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
import { PLAYER_SESSION_MODULE } from "./constants";

export async function resolveSessionStreamUrl(
  track: Track,
  signal: AbortSignal,
  isAborted: () => boolean,
): Promise<string> {
  const telegram = isTelegramTrack(track);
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

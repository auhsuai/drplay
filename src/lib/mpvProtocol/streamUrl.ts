/** Local stream-proxy URL builders (Drive resourceKey + Telegram routes). */

import { normalizeDriveResourceKey } from "../../utils/driveTypes";
import type { Track } from "../../types";
import {
  isTelegramTrack,
  parseTelegramTrackId,
  telegramStreamExtension,
} from "../../utils/telegram";
import { PROXY_ORIGIN, STREAM_PATH } from "./constants";

/** Single source of truth for a track's local stream-proxy URL.
 *
 * The path is `/stream/{capability}/{trackId}`: `capability` is the random
 * per-process segment `stream_proxy_start` returns. It must match the Rust
 * side's `stream_url` construction and is what authorizes the request — the
 * port alone is not a secret. */
export function buildProxyStreamUrl(
  trackId: string,
  port: number,
  capability: string,
  resourceKey?: string,
): string {
  const base = `${PROXY_ORIGIN}:${String(port)}${STREAM_PATH}${capability}/${trackId}`;
  const key = normalizeDriveResourceKey(resourceKey);
  return key === undefined
    ? base
    : `${base}?resourceKey=${encodeURIComponent(key)}`;
}

/** Telegram stream route: `/stream/{capability}/tg/{peerId}/{messageId}`. */
export function buildTelegramProxyStreamUrl(
  peerId: string,
  messageId: number,
  port: number,
  capability: string,
  originalName?: string,
): string {
  const base = `${PROXY_ORIGIN}:${String(port)}${STREAM_PATH}${capability}/tg/${peerId}/${String(messageId)}`;
  const ext = telegramStreamExtension(originalName);
  return ext === undefined ? base : `${base}?ext=${ext}`;
}

/** Source-aware local stream URL: Telegram uses the tg route, Drive keeps `/stream/{cap}/{id}`. */
export function buildTrackProxyStreamUrl(
  track: Pick<Track, "id" | "originalName" | "resourceKey" | "source">,
  port: number,
  capability: string,
): string {
  if (isTelegramTrack(track)) {
    const target = parseTelegramTrackId(track.id);
    if (target !== null) {
      return buildTelegramProxyStreamUrl(
        target.peerId,
        target.messageId,
        port,
        capability,
        track.originalName,
      );
    }
  }
  return buildProxyStreamUrl(track.id, port, capability, track.resourceKey);
}

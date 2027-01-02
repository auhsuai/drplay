/** Local stream-proxy URL builders (Drive resourceKey + Telegram routes). */

import { normalizeDriveResourceKey } from "../../utils/driveTypes";
import type { Track } from "../../types";
import type { TrackTelegramManifestPart } from "../../types";
import {
  isTelegramTrack,
  parseTelegramTrackId,
  telegramStreamExtension,
} from "../../utils/telegram";
import { telegramManifestPlaybackTarget } from "../../utils/telegramManifest";
import { isHhpandaTrack } from "../../utils/hhpandaRoot";
import { isStpTrack } from "../../utils/sieutamphimRoot";
import { isSource3Track } from "../../utils/source3Root";
import { isSportsTrack } from "../../utils/sportsRoot";
import { isSportsRecordingTrack } from "../../utils/sportsRecordings";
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

/** Virtual multi-part route: `<messageId>-<size>` entries joined by `_`. */
export function serializeTelegramVirtualParts(
  parts: readonly TrackTelegramManifestPart[],
): string {
  return parts
    .map((part) => `${String(part.messageId)}-${String(part.size)}`)
    .join("_");
}

/** Virtual split-copy route: `/stream/{capability}/vf/{peerId}/{partsSpec}`. */
export function buildTelegramVirtualProxyStreamUrl(
  peerId: string,
  parts: readonly TrackTelegramManifestPart[],
  port: number,
  capability: string,
  originalName?: string,
): string {
  const partsSpec = serializeTelegramVirtualParts(parts);
  const base = `${PROXY_ORIGIN}:${String(port)}${STREAM_PATH}${capability}/vf/${peerId}/${partsSpec}`;
  const ext = telegramStreamExtension(originalName);
  return ext === undefined ? base : `${base}?ext=${ext}`;
}

/** Source-aware local stream URL: Telegram uses the tg route, Drive keeps `/stream/{cap}/{id}`. */
export function buildTrackProxyStreamUrl(
  track: Pick<
    Track,
    "id" | "originalName" | "resourceKey" | "source" | "telegramManifest"
  > & {
    hhpanda?: Track["hhpanda"];
    stp?: Track["stp"];
    source3?: Track["source3"];
    sports?: Track["sports"];
    sportsRecording?: Track["sportsRecording"];
    streamUrl?: string | undefined;
  },
  port: number,
  capability: string,
): string {
  // Saved sports recordings are local files played directly by mpv.
  if (isSportsRecordingTrack(track)) return track.streamUrl ?? "";
  // Live sports streams are relayed by the sports/ route session opened by
  // `sports_open_stream`; its URL is already the final localhost URL.
  if (isSportsTrack(track)) return track.streamUrl ?? "";
  // Video source 3 streams are relayed by the v3/ route session opened by
  // `video_source_3_open_stream`; its URL is already the final localhost URL.
  if (isSource3Track(track)) return track.streamUrl ?? "";
  // Source 2 streams are relayed by the v2/ route session opened by
  // `video_source_2_open_stream`; its URL is already the final localhost entry URL.
  if (isStpTrack(track)) return track.streamUrl ?? "";
  // Source 1 streams are relayed by the v1/ route session opened by
  // `video_source_1_open_stream`; its URL is already the final localhost entry URL.
  if (isHhpandaTrack(track)) return track.streamUrl ?? "";
  const manifestTarget = telegramManifestPlaybackTarget(track);
  if (manifestTarget !== null) {
    return buildTelegramVirtualProxyStreamUrl(
      manifestTarget.peerId,
      manifestTarget.parts,
      port,
      capability,
      track.originalName,
    );
  }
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

import { MPV_BOOL, MPV_COMMANDS, MPV_PROPERTY_ARGS } from "../mpvProtocol";

/** Controller-local mpv command builders. The Rust/IPC contract constants and
 *  payload parsers stay in `../mpvProtocol.ts`; this module only shapes the
 *  command arrays the engine sends. */

export function buildSeekCommand(target: number): string[] {
  return [MPV_COMMANDS.seek, String(target), MPV_COMMANDS.absolute];
}

export function buildPausePropertyCommand(paused: boolean): string[] {
  return [
    MPV_COMMANDS.setProperty,
    MPV_PROPERTY_ARGS.pause,
    paused ? MPV_BOOL.yes : MPV_BOOL.no,
  ];
}

export function buildVideoPropertyCommand(video: string): string[] {
  return [MPV_COMMANDS.setProperty, MPV_PROPERTY_ARGS.video, video];
}

export function buildLoadfileCommand(streamUrl: string): string[] {
  return [MPV_COMMANDS.loadfile, streamUrl, MPV_COMMANDS.replace];
}

/**
 * Live sports HLS profile (Slice C5): a 10-15s cache window instead of the
 * 60s movie window, keeping the delayed stream within the ~15s target.
 * `demuxer-lavf-o=live_start_index=-1` is mpv's documented pass-through to
 * FFmpeg's HLS demuxer AVOption (default -3 segments): -1 starts at the last
 * segment, i.e. the live edge. Applied over IPC before the sports loadfile;
 * the VOD defaults below undo it on the next non-sports load.
 */
export const SPORTS_LIVE_CACHE_SECS = 12;
export const SPORTS_LIVE_READAHEAD_SECS = 10;
export const SPORTS_LIVE_MAX_BYTES = "64MiB";
export const SPORTS_LIVE_MAX_BACK_BYTES = "4MiB";
export const SPORTS_LIVE_START_INDEX = -1;

const VOD_CACHE_SECS = "60";
const VOD_READAHEAD_SECS = "30";
const VOD_MAX_BYTES = "256MiB";
const VOD_MAX_BACK_BYTES = "8MiB";

function setProperty(name: string, value: string): string[] {
  return [MPV_COMMANDS.setProperty, name, value];
}

export function buildSportsLiveProfileCommands(): string[][] {
  return [
    setProperty("cache-secs", String(SPORTS_LIVE_CACHE_SECS)),
    setProperty("demuxer-readahead-secs", String(SPORTS_LIVE_READAHEAD_SECS)),
    setProperty("demuxer-max-bytes", SPORTS_LIVE_MAX_BYTES),
    setProperty("demuxer-max-back-bytes", SPORTS_LIVE_MAX_BACK_BYTES),
    setProperty(
      "demuxer-lavf-o",
      `live_start_index=${String(SPORTS_LIVE_START_INDEX)}`,
    ),
  ];
}

export function buildVodProfileRestoreCommands(): string[][] {
  return [
    setProperty("cache-secs", VOD_CACHE_SECS),
    setProperty("demuxer-readahead-secs", VOD_READAHEAD_SECS),
    setProperty("demuxer-max-bytes", VOD_MAX_BYTES),
    setProperty("demuxer-max-back-bytes", VOD_MAX_BACK_BYTES),
    setProperty("demuxer-lavf-o", ""),
  ];
}

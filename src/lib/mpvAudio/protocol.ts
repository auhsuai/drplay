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

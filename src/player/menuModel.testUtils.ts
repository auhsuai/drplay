import type { Track } from "../types";
import { ASPECT_AUTO } from "../lib/mpvControl";
import type { MpvTrack } from "../lib/mpvControl";
import type { VideoMenuSnapshot } from "./menuModel";
import type { NativeMenuEntry, NativeMenuItem } from "../lib/nativeMenu";

export function audioTrack(
  id: number,
  overrides: Partial<MpvTrack> = {},
): MpvTrack {
  return {
    id,
    type: "audio",
    isDefault: false,
    forced: false,
    selected: false,
    external: false,
    ...overrides,
  };
}

export function track(id: string, title: string): Track {
  return { id, title, artist: "Artist", streamUrl: `/drive-stream/${id}` };
}

export function snapshot(
  overrides: Partial<VideoMenuSnapshot> = {},
): VideoMenuSnapshot {
  return {
    isPaused: false,
    isFullscreen: false,
    isMuted: false,
    tracks: [],
    audioTrackId: null,
    subtitleTrackId: null,
    subtitleVisible: false,
    secondarySubtitleId: null,
    devices: [],
    currentDevice: null,
    chapters: [],
    currentChapter: -1,
    speed: 1,
    aspect: ASPECT_AUTO,
    crop: "",
    deinterlace: "no",
    subDelay: 0,
    audioDelay: 0,
    abLoop: { a: null, b: null },
    queue: [],
    currentTrackId: null,
    playMode: "normal",
    videoWidth: null,
    videoHeight: null,
    hhpanda: null,
    stp: null,
    ...overrides,
  };
}

export function flatten(entries: NativeMenuEntry[]): NativeMenuItem[] {
  const flat: NativeMenuItem[] = [];
  for (const entry of entries) {
    if (entry.kind !== "item") continue;
    flat.push(entry);
    if (entry.children !== undefined) flat.push(...flatten(entry.children));
  }
  return flat;
}

export function item(entries: NativeMenuEntry[], id: string): NativeMenuItem {
  const found = flatten(entries).find((entry) => entry.id === id);
  if (!found) throw new Error(`missing menu item ${id}`);
  return found;
}

export function ids(entries: NativeMenuEntry[]): string[] {
  return entries.map((entry) =>
    entry.kind === "separator" ? "---" : entry.id,
  );
}

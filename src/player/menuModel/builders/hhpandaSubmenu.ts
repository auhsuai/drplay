import i18next from "i18next";
import type { NativeMenuEntry } from "../../../lib/nativeMenu";
import type { Track } from "../../../types";
import type {
  HhpandaAudioSource,
  HhpandaPlaybackSource,
} from "../../../utils/hhpandaPlayback";
import {
  hhpandaMenuQualityForPlayback,
  type HhpandaMenuQuality,
} from "../../../utils/hhpandaPlaybackSwitch";
import { getHhpandaPreference } from "../../../utils/hhpandaPreferences";
import { isHhpandaTrack } from "../../../utils/hhpandaRoot";
import { isStpTrack } from "../../../utils/sieutamphimRoot";
import { MENU_IDS, MENU_PREFIXES } from "../constants";
import { menuItem } from "../entries";
import type { VideoMenuSnapshot } from "../snapshot";

const HHPANDA_MENU_QUALITIES: readonly HhpandaMenuQuality[] = ["1080", "4k"];

export interface HhpandaMenuSnapshot {
  /** Audio sources present on the current track, sorted ascending. */
  sources: HhpandaAudioSource[];
  sv: HhpandaAudioSource;
  quality: HhpandaMenuQuality;
  busy: boolean;
}

export interface HhpandaMenuSnapshotInput {
  track: Track | null;
  gateEnabled: boolean;
  playback: HhpandaPlaybackSource | null;
  busy: boolean;
}

export function buildHhpandaMenuSnapshot(
  input: HhpandaMenuSnapshotInput,
): HhpandaMenuSnapshot | null {
  const { track, gateEnabled, playback, busy } = input;
  if (
    !gateEnabled ||
    track === null ||
    isStpTrack(track) ||
    !isHhpandaTrack(track)
  ) {
    return null;
  }
  const rawSources = track.hhpanda?.sources ?? [];
  const available = new Set<HhpandaAudioSource>();
  for (const source of rawSources) {
    const sv: number = source.sv;
    if (sv === 1 || sv === 2) available.add(sv);
  }
  const sources = [...available].sort((a, b) => a - b);
  if (sources.length === 0) return null;
  const live =
    playback !== null && playback.trackId === track.id ? playback : null;
  const first = sources[0] ?? 1;
  if (live !== null) {
    return {
      sources,
      sv: sources.includes(live.sv) ? live.sv : first,
      quality: hhpandaMenuQualityForPlayback(live),
      busy,
    };
  }
  // No live session yet: show the stored show preference (default 4K + sv1).
  const slug = track.hhpanda?.slug;
  const preference =
    typeof slug === "string" && slug.trim() !== ""
      ? getHhpandaPreference(slug.trim())
      : null;
  const sv =
    preference !== null && sources.includes(preference.sv)
      ? preference.sv
      : first;
  return {
    sources,
    sv,
    quality: preference?.quality ?? hhpandaMenuQualityForPlayback(null),
    busy,
  };
}

export function hhpandaSubmenuEntry(
  s: VideoMenuSnapshot,
): NativeMenuEntry | null {
  const hhpanda = s.hhpanda;
  if (hhpanda === null) return null;
  const enabled = !hhpanda.busy;
  const audioChildren: NativeMenuEntry[] = hhpanda.sources.map((sv) =>
    menuItem({
      id: `${MENU_PREFIXES.hhpandaSv}${String(sv)}`,
      label: i18next.t(
        sv === 1
          ? "hhpanda.menu.source_vietsub"
          : "hhpanda.menu.source_thuyet_minh",
      ),
      enabled,
      checked: hhpanda.sv === sv,
    }),
  );
  const qualityChildren: NativeMenuEntry[] = HHPANDA_MENU_QUALITIES.map(
    (quality) =>
      menuItem({
        id: `${MENU_PREFIXES.hhpandaQuality}${quality}`,
        label: i18next.t(
          quality === "4k"
            ? "hhpanda.menu.quality_4k"
            : "hhpanda.menu.quality_1080",
        ),
        enabled,
        checked: hhpanda.quality === quality,
      }),
  );
  return menuItem({
    id: MENU_IDS.hhpandaSource,
    label: i18next.t("hhpanda.menu.source"),
    enabled,
    children: [
      menuItem({
        id: MENU_IDS.hhpandaAudio,
        label: i18next.t("hhpanda.menu.audio"),
        enabled,
        children: audioChildren,
      }),
      menuItem({
        id: MENU_IDS.hhpandaQuality,
        label: i18next.t("hhpanda.menu.quality"),
        enabled,
        children: qualityChildren,
      }),
    ],
  });
}

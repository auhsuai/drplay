import i18next from "i18next";
import type { NativeMenuEntry } from "../../../lib/nativeMenu";
import type { Track } from "../../../types";
import type { StpPlaybackSource } from "../../../utils/sieutamphimPlayback";
import {
  stpMenuQualityForPlayback,
  type StpMenuQuality,
} from "../../../utils/sieutamphimPlaybackSwitch";
import { isStpTrack } from "../../../utils/sieutamphimRoot";
import { MENU_IDS, MENU_PREFIXES } from "../constants";
import { menuItem } from "../entries";
import type { VideoMenuSnapshot } from "../snapshot";

export const STP_MENU_QUALITIES: readonly StpMenuQuality[] = [
  "1080",
  "720",
  "360",
];

const STP_QUALITY_LABEL_KEYS = {
  "1080": "stp.menu.quality_1080",
  "720": "stp.menu.quality_720",
  "360": "stp.menu.quality_360",
} as const satisfies Record<StpMenuQuality, string>;

export interface StpMenuSnapshot {
  quality: StpMenuQuality;
  busy: boolean;
}

export interface StpMenuSnapshotInput {
  track: Track | null;
  gateEnabled: boolean;
  playback: StpPlaybackSource | null;
  busy: boolean;
}

export function buildStpMenuSnapshot(
  input: StpMenuSnapshotInput,
): StpMenuSnapshot | null {
  const { track, gateEnabled, playback, busy } = input;
  if (!gateEnabled || track === null || !isStpTrack(track)) return null;
  const live =
    playback !== null && playback.trackId === track.id ? playback : null;
  return {
    quality: stpMenuQualityForPlayback(live),
    busy,
  };
}

export function stpSubmenuEntry(s: VideoMenuSnapshot): NativeMenuEntry | null {
  const stp = s.stp;
  if (stp === null) return null;
  const enabled = !stp.busy;
  const qualityChildren: NativeMenuEntry[] = STP_MENU_QUALITIES.map((quality) =>
    menuItem({
      id: `${MENU_PREFIXES.stpQuality}${quality}`,
      label: i18next.t(STP_QUALITY_LABEL_KEYS[quality]),
      enabled,
      checked: stp.quality === quality,
    }),
  );
  return menuItem({
    id: MENU_IDS.stpSource,
    label: i18next.t("stp.menu.source"),
    enabled,
    children: [
      menuItem({
        id: MENU_IDS.stpQuality,
        label: i18next.t("stp.menu.quality"),
        enabled,
        children: qualityChildren,
      }),
    ],
  });
}

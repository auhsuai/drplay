import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "./driveConstants";
import { HHPANDA_ROOT_SOURCE } from "./hhpandaGate";
import type { RootCapabilities, RootFolder } from "./rootFolders";
import {
  buildStpRootFolder,
  isStpRoot,
  isStpSyntheticId,
  isStpTrack,
  STP_ROOT_SOURCE,
} from "./sieutamphimRoot";
import {
  buildSportsRootFolder,
  isSportsRoot,
  isSportsSyntheticId,
  isSportsTrack,
  SPORTS_ROOT_SOURCE,
} from "./sportsRoot";
import {
  buildSource3RootFolder,
  isSource3Root,
  isSource3SyntheticId,
  isSource3Track,
  SOURCE3_ROOT_SOURCE,
} from "./source3Root";

// Hidden HHPanda virtual root: injected into the live root list only while the
// gate is enabled, never persisted to localStorage/Drive config.
export const HHPANDA_ROOT_ID = HHPANDA_ROOT_SOURCE;
export const HHPANDA_ROOT_NAME = "Video source 1";
export const HHPANDA_SHOW_FOLDER_PREFIX = "hhpanda-show:";
export const HHPANDA_EPISODE_ID_PREFIX = "hhpanda:";
export const HHPANDA_LEGACY_ID_PREFIX = "hhpanda-";

const MAX_SLUG_LEN = 200;
const MAX_EP_LEN = 64;
const SLUG_OR_EP_PATTERN = /^[A-Za-z0-9_-]+$/;
const EPISODE_ID_PATTERN = /^hhpanda:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/;

// Display/select only in Slice 3; playback and menus arrive in later slices.
export const HHPANDA_CAPABILITIES: RootCapabilities = {
  canDownload: false,
  canEdit: false,
  canAddChildren: false,
  canDelete: false,
};

function isValidSlug(slug: string): boolean {
  return (
    slug.length > 0 &&
    slug.length <= MAX_SLUG_LEN &&
    SLUG_OR_EP_PATTERN.test(slug)
  );
}

function isValidEp(ep: string): boolean {
  return (
    ep.length > 0 && ep.length <= MAX_EP_LEN && SLUG_OR_EP_PATTERN.test(ep)
  );
}

export function buildHhpandaRootFolder(
  name: string = HHPANDA_ROOT_NAME,
): RootFolder {
  return {
    id: HHPANDA_ROOT_ID,
    name,
    source: HHPANDA_ROOT_SOURCE,
    capabilities: { ...HHPANDA_CAPABILITIES },
  };
}

export function isHhpandaRoot(
  root: Pick<RootFolder, "id" | "source"> | undefined,
): boolean {
  if (root === undefined) return false;
  return root.source === HHPANDA_ROOT_SOURCE || root.id === HHPANDA_ROOT_ID;
}

export function hhpandaShowFolderId(slug: string): string {
  return `${HHPANDA_SHOW_FOLDER_PREFIX}${slug}`;
}

export function parseHhpandaShowFolderId(id: string): string | null {
  if (!id.startsWith(HHPANDA_SHOW_FOLDER_PREFIX)) return null;
  const slug = id.slice(HHPANDA_SHOW_FOLDER_PREFIX.length);
  return isValidSlug(slug) ? slug : null;
}

// Format: `hhpanda:<slug>:<ep>`. Both parts are restricted to
// [A-Za-z0-9_-], so the colon separators are unambiguous even when `ep`
// itself contains dashes (tap-1-6, tap-148-5-huyet-lac).
export function hhpandaEpisodeId(slug: string, ep: string): string {
  return `${HHPANDA_EPISODE_ID_PREFIX}${slug}:${ep}`;
}

export function parseHhpandaEpisodeId(
  id: string,
): { slug: string; ep: string } | null {
  const match = EPISODE_ID_PATTERN.exec(id);
  if (match === null) return null;
  const slug = match[1];
  const ep = match[2];
  if (slug === undefined || ep === undefined) return null;
  if (!isValidSlug(slug) || !isValidEp(ep)) return null;
  return { slug, ep };
}

/**
 * True for every synthetic id/root owned by HHPanda, SieuTamPhim OR Sports —
 * never send to Drive. Legacy name kept so every shared guard covers all
 * hidden sources under the common gate.
 */
export function isHhpandaSyntheticId(id: string | null | undefined): boolean {
  if (typeof id !== "string" || id === "") return false;
  return (
    id === HHPANDA_ROOT_ID ||
    id.startsWith(HHPANDA_SHOW_FOLDER_PREFIX) ||
    id.startsWith(HHPANDA_EPISODE_ID_PREFIX) ||
    id.startsWith(HHPANDA_LEGACY_ID_PREFIX) ||
    isStpSyntheticId(id) ||
    isSportsSyntheticId(id) ||
    isSource3SyntheticId(id)
  );
}

export function stripHhpandaRoots(roots: readonly RootFolder[]): RootFolder[] {
  return roots.filter(
    (root) =>
      !isHhpandaRoot(root) &&
      !isStpRoot(root) &&
      !isSportsRoot(root) &&
      !isSource3Root(root),
  );
}

export function withHhpandaRoot(
  roots: readonly RootFolder[],
  gateEnabled: boolean,
  name: string = HHPANDA_ROOT_NAME,
): RootFolder[] {
  const real = stripHhpandaRoots(roots);
  if (!gateEnabled) return real;
  return [
    ...real,
    buildHhpandaRootFolder(name),
    buildStpRootFolder(),
    buildSportsRootFolder(),
    buildSource3RootFolder(),
  ];
}

export interface HhpandaGateFallbackTarget {
  folderId: string;
  folderName: string;
  appRootFolder: string | null;
}

/** Safe landing target after the gate hides HHPanda while inside its tree. */
export function hhpandaGateFallbackTarget(
  roots: readonly RootFolder[],
): HhpandaGateFallbackTarget {
  const real = stripHhpandaRoots(roots);
  if (real.length > 1) {
    return {
      folderId: VIRTUAL_ROOT_ID,
      folderName: VIRTUAL_ROOT_NAME,
      appRootFolder: real[0]?.id ?? null,
    };
  }
  const only = real[0];
  if (only !== undefined) {
    return {
      folderId: only.id,
      folderName: only.name,
      appRootFolder: only.id,
    };
  }
  return {
    folderId: ROOT_FOLDER_ID,
    folderName: MY_DRIVE_TAB,
    appRootFolder: null,
  };
}

export function sanitizeHhpandaHistory<T extends { id: string }>(
  history: readonly T[],
): T[] {
  return history.filter((entry) => !isHhpandaSyntheticId(entry.id));
}

export function isHhpandaTrack(track: {
  id?: string | undefined;
  source?: string | undefined;
  hhpanda?: unknown;
  stp?: unknown;
  sports?: unknown;
  source3?: unknown;
}): boolean {
  return (
    track.source === HHPANDA_ROOT_SOURCE ||
    track.source === STP_ROOT_SOURCE ||
    track.source === SPORTS_ROOT_SOURCE ||
    track.source === SOURCE3_ROOT_SOURCE ||
    track.hhpanda !== undefined ||
    track.stp !== undefined ||
    track.sports !== undefined ||
    track.source3 !== undefined ||
    isStpTrack(track) ||
    isSportsTrack(track) ||
    isSource3Track(track) ||
    (typeof track.id === "string" && isHhpandaSyntheticId(track.id))
  );
}

export function isHhpandaItem(item: {
  id?: string | undefined;
  sourceKind?: string | undefined;
  trackInfo?:
    { id?: string | undefined; source?: string | undefined } | undefined;
}): boolean {
  if (
    item.sourceKind === HHPANDA_ROOT_SOURCE ||
    item.sourceKind === STP_ROOT_SOURCE ||
    item.sourceKind === SPORTS_ROOT_SOURCE ||
    item.sourceKind === SOURCE3_ROOT_SOURCE ||
    item.trackInfo?.source === HHPANDA_ROOT_SOURCE ||
    item.trackInfo?.source === STP_ROOT_SOURCE ||
    item.trackInfo?.source === SPORTS_ROOT_SOURCE ||
    item.trackInfo?.source === SOURCE3_ROOT_SOURCE
  ) {
    return true;
  }
  if (typeof item.id === "string" && isHhpandaSyntheticId(item.id)) return true;
  if (
    typeof item.trackInfo?.id === "string" &&
    isHhpandaSyntheticId(item.trackInfo.id)
  ) {
    return true;
  }
  return false;
}

import type { RootCapabilities, RootFolder } from "./rootFolders";

// Hidden SieuTamPhim virtual root: injected into the live root list only while
// the shared HHPanda gate is enabled, never persisted to localStorage/Drive.
export const STP_ROOT_SOURCE = "sieutamphim";
export const STP_ROOT_ID = STP_ROOT_SOURCE;
export const STP_ROOT_NAME = "SieuTamPhim";
export const STP_SHOW_FOLDER_PREFIX = "stp-show:";
export const STP_EPISODE_ID_PREFIX = "stp:";

const MAX_SLUG_LEN = 200;
const MAX_EP_LEN = 64;
const SLUG_OR_EP_PATTERN = /^[A-Za-z0-9_-]+$/;
const EPISODE_ID_PATTERN = /^stp:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/;

// Display/select only in Slice 3; playback and menus arrive in later slices.
export const STP_CAPABILITIES: RootCapabilities = {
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

export function buildStpRootFolder(name: string = STP_ROOT_NAME): RootFolder {
  return {
    id: STP_ROOT_ID,
    name,
    source: STP_ROOT_SOURCE,
    capabilities: { ...STP_CAPABILITIES },
  };
}

export function isStpRoot(
  root: Pick<RootFolder, "id" | "source"> | undefined,
): boolean {
  if (root === undefined) return false;
  return root.source === STP_ROOT_SOURCE || root.id === STP_ROOT_ID;
}

export function stpShowFolderId(slug: string): string {
  return `${STP_SHOW_FOLDER_PREFIX}${slug}`;
}

export function parseStpShowFolderId(id: string): string | null {
  if (!id.startsWith(STP_SHOW_FOLDER_PREFIX)) return null;
  const slug = id.slice(STP_SHOW_FOLDER_PREFIX.length);
  return isValidSlug(slug) ? slug : null;
}

// Format: `stp:<slug>:<ep>`. Both parts are restricted to [A-Za-z0-9_-], so
// the colon separators are unambiguous.
export function stpEpisodeId(slug: string, ep: string): string {
  return `${STP_EPISODE_ID_PREFIX}${slug}:${ep}`;
}

export function parseStpEpisodeId(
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

/** True for every synthetic id/root owned by SieuTamPhim — never sent to Drive. */
export function isStpSyntheticId(id: string | null | undefined): boolean {
  if (typeof id !== "string" || id === "") return false;
  return (
    id === STP_ROOT_ID ||
    id.startsWith(STP_SHOW_FOLDER_PREFIX) ||
    id.startsWith(STP_EPISODE_ID_PREFIX)
  );
}

export function isStpTrack(track: {
  id?: string | undefined;
  source?: string | undefined;
  stp?: unknown;
}): boolean {
  return (
    track.source === STP_ROOT_SOURCE ||
    track.stp !== undefined ||
    (typeof track.id === "string" && isStpSyntheticId(track.id))
  );
}

export function isStpItem(item: {
  id?: string | undefined;
  sourceKind?: string | undefined;
  trackInfo?:
    { id?: string | undefined; source?: string | undefined } | undefined;
}): boolean {
  if (
    item.sourceKind === STP_ROOT_SOURCE ||
    item.trackInfo?.source === STP_ROOT_SOURCE
  ) {
    return true;
  }
  if (typeof item.id === "string" && isStpSyntheticId(item.id)) return true;
  if (
    typeof item.trackInfo?.id === "string" &&
    isStpSyntheticId(item.trackInfo.id)
  ) {
    return true;
  }
  return false;
}

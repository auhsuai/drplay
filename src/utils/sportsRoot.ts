import * as i18nextModule from "i18next";
import type { RootCapabilities, RootFolder } from "./rootFolders";

// Hidden Sports virtual root: injected into the live root list only while the
// shared HHPanda gate is enabled, never persisted to localStorage/Drive config.
export const SPORTS_ROOT_SOURCE = "sports";
export const SPORTS_ROOT_ID = SPORTS_ROOT_SOURCE;
export const SPORTS_ROOT_NAME = "Thể thao";
export const SPORTS_MATCH_ID_PREFIX = "sports-match:";
export const SPORTS_SOURCE_ID_PREFIX = "sports-src:";

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const SAFE_SOURCE_ID_PATTERN = /^[A-Za-z0-9:_-]+$/;

// Display/select only in B1; source detail (level 2) arrives in B2.
export const SPORTS_CAPABILITIES: RootCapabilities = {
  canDownload: false,
  canEdit: false,
  canAddChildren: false,
  canDelete: false,
};

interface SportsI18nLike {
  isInitialized?: boolean;
  t?: (key: string) => unknown;
}

function getI18nInstance(): SportsI18nLike | undefined {
  try {
    const namespace = i18nextModule as unknown as SportsI18nLike & {
      default?: SportsI18nLike;
    };
    return namespace.default ?? namespace;
  } catch {
    // Test mocks of i18next may omit the default export; use the fallback label.
    return undefined;
  }
}

function defaultSportsRootName(): string {
  const instance = getI18nInstance();
  if (instance?.isInitialized === true && typeof instance.t === "function") {
    const translated = instance.t("sports.root_name");
    if (
      typeof translated === "string" &&
      translated.trim() !== "" &&
      translated !== "sports.root_name"
    ) {
      return translated;
    }
  }
  return SPORTS_ROOT_NAME;
}

export function buildSportsRootFolder(
  name: string = defaultSportsRootName(),
): RootFolder {
  return {
    id: SPORTS_ROOT_ID,
    name,
    source: SPORTS_ROOT_SOURCE,
    capabilities: { ...SPORTS_CAPABILITIES },
  };
}

export function isSportsRoot(
  root: Pick<RootFolder, "id" | "source"> | undefined,
): boolean {
  if (root === undefined) return false;
  return root.source === SPORTS_ROOT_SOURCE || root.id === SPORTS_ROOT_ID;
}

export function sportsMatchFolderId(matchId: string): string {
  return `${SPORTS_MATCH_ID_PREFIX}${matchId}`;
}

export function parseSportsMatchFolderId(id: string): string | null {
  if (!id.startsWith(SPORTS_MATCH_ID_PREFIX)) return null;
  const matchId = id.slice(SPORTS_MATCH_ID_PREFIX.length);
  return SAFE_ID_PATTERN.test(matchId) ? matchId : null;
}

// Source ids from Rust may already contain colons (`<matchId>:footybite:<hash>`);
// only the matchId is validated as a single segment, the rest is kept verbatim.
export function sportsSourceId(matchId: string, sourceId: string): string {
  return `${SPORTS_SOURCE_ID_PREFIX}${matchId}:${sourceId}`;
}

export function parseSportsSourceId(
  id: string,
): { matchId: string; sourceId: string } | null {
  if (!id.startsWith(SPORTS_SOURCE_ID_PREFIX)) return null;
  const rest = id.slice(SPORTS_SOURCE_ID_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  const matchId = rest.slice(0, separator);
  const sourceId = rest.slice(separator + 1);
  if (!SAFE_ID_PATTERN.test(matchId)) return null;
  if (sourceId === "" || !SAFE_SOURCE_ID_PATTERN.test(sourceId)) return null;
  return { matchId, sourceId };
}

/** True for every synthetic id owned by Sports — never send to Drive. */
export function isSportsSyntheticId(id: string | null | undefined): boolean {
  if (typeof id !== "string" || id === "") return false;
  return (
    id === SPORTS_ROOT_ID ||
    id.startsWith(SPORTS_MATCH_ID_PREFIX) ||
    id.startsWith(SPORTS_SOURCE_ID_PREFIX)
  );
}

export function isSportsTrack(track: {
  id?: string | undefined;
  source?: string | undefined;
  sports?: unknown;
}): boolean {
  return (
    track.source === SPORTS_ROOT_SOURCE ||
    track.sports !== undefined ||
    (typeof track.id === "string" && isSportsSyntheticId(track.id))
  );
}

export function isSportsItem(item: {
  id?: string | undefined;
  sourceKind?: string | undefined;
  trackInfo?:
    { id?: string | undefined; source?: string | undefined } | undefined;
}): boolean {
  if (
    item.sourceKind === SPORTS_ROOT_SOURCE ||
    item.trackInfo?.source === SPORTS_ROOT_SOURCE
  ) {
    return true;
  }
  if (typeof item.id === "string" && isSportsSyntheticId(item.id)) return true;
  if (
    typeof item.trackInfo?.id === "string" &&
    isSportsSyntheticId(item.trackInfo.id)
  ) {
    return true;
  }
  return false;
}

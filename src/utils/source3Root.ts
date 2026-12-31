import * as i18nextModule from "i18next";
import type { RootCapabilities, RootFolder } from "./rootFolders";
import {
  isCanonicalSource3EpisodeId,
  isCanonicalSource3ShowId,
} from "./sourceIds";

// Hidden Video source 3 virtual root: injected into the live root list only
// while the shared hidden gate is enabled, never persisted to localStorage or
// Drive config.
export const SOURCE3_ROOT_SOURCE = "source3";
export const SOURCE3_ROOT_ID = SOURCE3_ROOT_SOURCE;
export const SOURCE3_ROOT_NAME = "Video source 3";
export const SOURCE3_SHOW_FOLDER_PREFIX = "source3-show:";
export const SOURCE3_SERVER_FOLDER_PREFIX = "source3-server:";
export const SOURCE3_EPISODE_ID_PREFIX = "source3:";

export const SOURCE3_CAPABILITIES: RootCapabilities = {
  canDownload: false,
  canEdit: false,
  canAddChildren: false,
  canDelete: false,
};

const SERVER_KEY_PATTERN = /^[A-Za-z0-9:_-]{1,80}$/;

function isServerKey(value: string): boolean {
  return SERVER_KEY_PATTERN.test(value);
}

interface Source3I18nLike {
  isInitialized?: boolean;
  t?: (key: string) => unknown;
}

function defaultSource3RootName(): string {
  try {
    const namespace = i18nextModule as unknown as Source3I18nLike & {
      default?: Source3I18nLike;
    };
    const instance = namespace.default ?? namespace;
    if (instance.isInitialized === true && typeof instance.t === "function") {
      const translated = instance.t("drive.source_source3");
      if (
        typeof translated === "string" &&
        translated.trim() !== "" &&
        translated !== "drive.source_source3"
      ) {
        return translated;
      }
    }
  } catch {
    // Test mocks of i18next may omit the default export; use the fallback label.
  }
  return SOURCE3_ROOT_NAME;
}

export function buildSource3RootFolder(
  name: string = defaultSource3RootName(),
): RootFolder {
  return {
    id: SOURCE3_ROOT_ID,
    name,
    source: SOURCE3_ROOT_SOURCE,
    capabilities: { ...SOURCE3_CAPABILITIES },
  };
}

export function isSource3Root(
  root: Pick<RootFolder, "id" | "source"> | undefined,
): boolean {
  if (root === undefined) return false;
  return root.source === SOURCE3_ROOT_SOURCE || root.id === SOURCE3_ROOT_ID;
}

export function source3ShowFolderId(showId: string): string {
  return `${SOURCE3_SHOW_FOLDER_PREFIX}${showId}`;
}

export function parseSource3ShowFolderId(id: string): string | null {
  if (!id.startsWith(SOURCE3_SHOW_FOLDER_PREFIX)) return null;
  const showId = id.slice(SOURCE3_SHOW_FOLDER_PREFIX.length);
  return isCanonicalSource3ShowId(showId) ? showId : null;
}

// Server IDs keep the backend server key verbatim (for example
// `kk:long-tieng`), so the show id is parsed first and the remainder is the
// key. Both parts are validated before navigation or lookup.
export function source3ServerFolderId(
  showId: string,
  serverKey: string,
): string {
  return `${SOURCE3_SERVER_FOLDER_PREFIX}${showId}:${serverKey}`;
}

export function parseSource3ServerFolderId(
  id: string,
): { showId: string; serverKey: string } | null {
  if (!id.startsWith(SOURCE3_SERVER_FOLDER_PREFIX)) return null;
  const rest = id.slice(SOURCE3_SERVER_FOLDER_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const showId = rest.slice(0, sep);
  const serverKey = rest.slice(sep + 1);
  if (
    !isCanonicalSource3ShowId(showId) ||
    !isServerKey(serverKey)
  ) {
    return null;
  }
  return { showId, serverKey };
}

// Format: `source3:<vs3_show>:<ve3_episode>`. Both ids are canonical opaque
// hex ids, so the colon separators are unambiguous.
export function source3EpisodeId(showId: string, episodeId: string): string {
  return `${SOURCE3_EPISODE_ID_PREFIX}${showId}:${episodeId}`;
}

export function parseSource3EpisodeId(
  id: string,
): { showId: string; episodeId: string } | null {
  if (!id.startsWith(SOURCE3_EPISODE_ID_PREFIX)) return null;
  const rest = id.slice(SOURCE3_EPISODE_ID_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const showId = rest.slice(0, sep);
  const episodeId = rest.slice(sep + 1);
  if (
    !isCanonicalSource3ShowId(showId) ||
    !isCanonicalSource3EpisodeId(episodeId)
  ) {
    return null;
  }
  return { showId, episodeId };
}

export function isSource3SyntheticId(id: string | null | undefined): boolean {
  if (typeof id !== "string" || id === "") return false;
  return (
    id === SOURCE3_ROOT_ID ||
    id.startsWith(SOURCE3_SHOW_FOLDER_PREFIX) ||
    id.startsWith(SOURCE3_SERVER_FOLDER_PREFIX) ||
    id.startsWith(SOURCE3_EPISODE_ID_PREFIX)
  );
}

export function isSource3Track(track: {
  id?: string | undefined;
  source?: string | undefined;
  source3?: unknown;
}): boolean {
  return (
    track.source === SOURCE3_ROOT_SOURCE ||
    track.source3 !== undefined ||
    (typeof track.id === "string" && isSource3SyntheticId(track.id))
  );
}

export function isSource3Item(item: {
  id?: string | undefined;
  sourceKind?: string | undefined;
  trackInfo?:
    | { id?: string | undefined; source?: string | undefined }
    | undefined;
}): boolean {
  if (
    item.sourceKind === SOURCE3_ROOT_SOURCE ||
    item.trackInfo?.source === SOURCE3_ROOT_SOURCE
  ) {
    return true;
  }
  if (typeof item.id === "string" && isSource3SyntheticId(item.id)) return true;
  if (
    typeof item.trackInfo?.id === "string" &&
    isSource3SyntheticId(item.trackInfo.id)
  ) {
    return true;
  }
  return false;
}

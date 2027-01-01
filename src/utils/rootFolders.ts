// Ordered list of the user's root folders. Index 0 is the primary root — the
// library scope and the default landing folder. A configured list always has
// at least 1 entry and at most MAX_ROOT_FOLDERS.
export type RootSource =
  | "google"
  | "telegram"
  | "shared"
  | "hhpanda"
  | "sieutamphim"
  | "sports"
  | "source3";

// The subset of Drive file capabilities the library cares about. Fields are
// optional because a source (e.g. Telegram) may not know all of them.
export type RootCapabilities = {
  canDownload?: boolean;
  canEdit?: boolean;
  canAddChildren?: boolean;
  canDelete?: boolean;
};

export type RootFolder = {
  id: string;
  name: string;
  // Absent in legacy data and means "google" (see rootSource).
  source?: RootSource;
  resourceKey?: string;
  // Telegram channel/group peer id, kept as a string (64-bit precision).
  telegramPeerId?: string;
  // Public Telegram username (for t.me links); absent for private chats.
  telegramUsername?: string;
  // True when the Telegram chat is a forum (topics subfolders).
  telegramForum?: boolean;
  capabilities?: RootCapabilities;
};

// Per-list bound for parseRootFolders. The add-tile and commit path also
// enforce this cap across ALL accounts' stored root lists combined (see
// rootFolderQuota.ts).
export const MAX_ROOT_FOLDERS = 20;

/**
 * Fired when cloud sync restored the root-folder list from the settings
 * document. useDriveInit listens so the running app re-reads the restored
 * roots without a relaunch.
 */
export const ROOT_FOLDERS_SYNCED_EVENT = "drplay-root-folders-synced";

const ROOT_SOURCES: readonly RootSource[] = [
  "google",
  "telegram",
  "shared",
  "hhpanda",
  "sieutamphim",
  "sports",
  "source3",
];

function isRootSource(value: unknown): value is RootSource {
  return (
    typeof value === "string" &&
    (ROOT_SOURCES as readonly string[]).includes(value)
  );
}

// Narrow an untyped capabilities payload to the four known boolean fields.
// Non-objects, non-boolean values and unknown keys are dropped; an object with
// no valid boolean becomes undefined (key omitted) instead of an empty shape.
export function parseRootCapabilities(
  value: unknown,
): RootCapabilities | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const capabilities: RootCapabilities = {};
  let hasAny = false;
  if (typeof record.canDownload === "boolean") {
    capabilities.canDownload = record.canDownload;
    hasAny = true;
  }
  if (typeof record.canEdit === "boolean") {
    capabilities.canEdit = record.canEdit;
    hasAny = true;
  }
  if (typeof record.canAddChildren === "boolean") {
    capabilities.canAddChildren = record.canAddChildren;
    hasAny = true;
  }
  if (typeof record.canDelete === "boolean") {
    capabilities.canDelete = record.canDelete;
    hasAny = true;
  }
  return hasAny ? capabilities : undefined;
}

export function rootSource(root: RootFolder): RootSource {
  return root.source ?? "google";
}

export type RootSourceCategory = "google" | "telegram" | "link" | "sports";

const ROOT_SOURCE_CATEGORY: Record<RootSource, RootSourceCategory> = {
  google: "google",
  telegram: "telegram",
  shared: "google",
  hhpanda: "link",
  sieutamphim: "link",
  source3: "link",
  sports: "sports",
};

export function rootSourceCategory(source: RootSource): RootSourceCategory {
  return ROOT_SOURCE_CATEGORY[source];
}

// Runtime validation is mandatory here: the value comes from localStorage or
// an untyped remote JSON payload, so the TypeScript type proves nothing.
// Normalizes id/name by trimming, preserves valid optional source/resourceKey/
// capabilities, and drops invalid optional values individually. Any invalid
// required shape — not an array, out-of-range length, non-object entry,
// blank/missing id or name, duplicate id — returns null (never throws, never
// an empty array).
function parseRootFolder(value: unknown): RootFolder | null {
  if (typeof value !== "object" || value === null) return null;
  const {
    id,
    name,
    source,
    resourceKey,
    telegramPeerId,
    telegramUsername,
    telegramForum,
    capabilities,
  } = value as {
    id?: unknown;
    name?: unknown;
    source?: unknown;
    resourceKey?: unknown;
    telegramPeerId?: unknown;
    telegramUsername?: unknown;
    telegramForum?: unknown;
    capabilities?: unknown;
  };
  if (typeof id !== "string" || typeof name !== "string") return null;
  const trimmedId = id.trim();
  const trimmedName = name.trim();
  if (trimmedId === "" || trimmedName === "") return null;
  const root: RootFolder = { id: trimmedId, name: trimmedName };
  if (isRootSource(source)) root.source = source;
  if (typeof resourceKey === "string") {
    const trimmedKey = resourceKey.trim();
    if (trimmedKey !== "") root.resourceKey = trimmedKey;
  }
  if (typeof telegramPeerId === "string") {
    const trimmedPeerId = telegramPeerId.trim();
    if (trimmedPeerId !== "") root.telegramPeerId = trimmedPeerId;
  }
  if (typeof telegramUsername === "string") {
    const trimmedUsername = telegramUsername.trim().replace(/^@/, "");
    if (trimmedUsername !== "") root.telegramUsername = trimmedUsername;
  }
  if (typeof telegramForum === "boolean") root.telegramForum = telegramForum;
  const parsedCapabilities = parseRootCapabilities(capabilities);
  if (parsedCapabilities !== undefined) root.capabilities = parsedCapabilities;
  return root;
}

export function parseRootFolders(value: unknown): RootFolder[] | null {
  if (!Array.isArray(value)) return null;
  if (value.length < 1 || value.length > MAX_ROOT_FOLDERS) return null;
  const roots: RootFolder[] = [];
  const seenIds = new Set<string>();
  for (const entry of value) {
    const root = parseRootFolder(entry);
    if (root === null || seenIds.has(root.id)) return null;
    seenIds.add(root.id);
    roots.push(root);
  }
  return roots;
}

// Stable identity for the whole ordered root list, used by the race guard.
// Derived from id + source + resourceKey + telegramPeerId only (names can
// change when the verify API refreshes them or the user renames a Telegram
// alias, and capabilities can be refreshed without changing which root the
// list points at), so renames do not invalidate in-flight work.
export function rootsSignature(roots: RootFolder[]): string {
  return JSON.stringify(
    roots.map((root) => [
      root.id,
      rootSource(root),
      root.resourceKey ?? "",
      root.telegramPeerId ?? "",
    ]),
  );
}

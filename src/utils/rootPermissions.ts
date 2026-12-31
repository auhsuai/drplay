import type { DriveItem } from "../types";
import type { RootCapabilities, RootFolder } from "./rootFolders";
import { rootSource } from "./rootFolders";
import { VIRTUAL_ROOT_ID } from "./driveConstants";
import { isHhpandaSyntheticId } from "./hhpandaRoot";

export type SharedCapability = keyof RootCapabilities;

export type ResolvedCapabilities = {
  canDownload: boolean;
  canEdit: boolean;
  canAddChildren: boolean;
  canDelete: boolean;
};

export type FolderPermissions = ResolvedCapabilities & {
  isSharedContext: boolean;
  /** Telegram roots are read-only for writes; download/playback are allowed. */
  isTelegramContext?: boolean;
  /** HHPanda virtual roots are display/select only in Slice 3. */
  isHhpandaContext?: boolean;
};

// Non-shared roots keep the exact pre-existing behavior: every action is
// allowed regardless of any capability fields that happen to be present.
const UNRESTRICTED: FolderPermissions = {
  isSharedContext: false,
  canDownload: true,
  canEdit: true,
  canAddChildren: true,
  canDelete: true,
};

const TELEGRAM_READ_ONLY: FolderPermissions = {
  isSharedContext: false,
  isTelegramContext: true,
  canDownload: true,
  canEdit: false,
  canAddChildren: false,
  canDelete: false,
};

const HHPANDA_READ_ONLY: FolderPermissions = {
  isSharedContext: false,
  isHhpandaContext: true,
  canDownload: false,
  canEdit: false,
  canAddChildren: false,
  canDelete: false,
};

// Shared context is deny-by-default: a flag is allowed ONLY when Drive
// explicitly returned `true`. Missing/undefined/false all mean denied.
export function resolveSharedCapabilities(
  capabilities?: RootCapabilities | null,
): ResolvedCapabilities {
  return {
    canDownload: capabilities?.canDownload === true,
    canEdit: capabilities?.canEdit === true,
    canAddChildren: capabilities?.canAddChildren === true,
    canDelete: capabilities?.canDelete === true,
  };
}

function rootForId(
  id: string,
  rootFolders: readonly RootFolder[],
): RootFolder | undefined {
  return rootFolders.find((root) => root.id === id);
}

// Resolves the shared root that owns the current branch, walking from the
// current folder up through the breadcrumb trail (deepest first). A google /
// telegram (or legacy missing-source) branch root ends the walk as non-shared.
// Single-shared-root installs have no other branch a folder could belong to,
// so an unmatched nested folder still resolves to that shared root (read-only
// unless its own row capabilities say otherwise).
function findBranchRoot(
  currentFolderId: string,
  folderHistory: readonly { id: string; name?: string }[],
  rootFolders: readonly RootFolder[],
): RootFolder | null {
  if (currentFolderId === VIRTUAL_ROOT_ID) return null;
  const trailIds: string[] = [currentFolderId];
  for (let index = folderHistory.length - 1; index >= 0; index -= 1) {
    const entry = folderHistory[index];
    if (entry !== undefined) trailIds.push(entry.id);
  }
  for (const id of trailIds) {
    const root = rootForId(id, rootFolders);
    if (root !== undefined) return root;
  }
  if (rootFolders.length === 1) {
    const onlyRoot = rootFolders[0];
    if (onlyRoot !== undefined) return onlyRoot;
  }
  return null;
}

export function findSharedRoot(
  currentFolderId: string,
  folderHistory: readonly { id: string; name?: string }[],
  rootFolders: readonly RootFolder[],
): RootFolder | null {
  const root = findBranchRoot(currentFolderId, folderHistory, rootFolders);
  return root !== null && rootSource(root) === "shared" ? root : null;
}

export function resolveFolderPermissions(input: {
  currentFolderId: string;
  folderHistory: readonly { id: string; name?: string }[];
  rootFolders: readonly RootFolder[];
  /** Nested current folder's Drive capabilities, when its row is available. */
  currentFolderCapabilities?: RootCapabilities | null | undefined;
}): FolderPermissions {
  if (isHhpandaSyntheticId(input.currentFolderId)) return HHPANDA_READ_ONLY;
  const branchRoot = findBranchRoot(
    input.currentFolderId,
    input.folderHistory,
    input.rootFolders,
  );
  if (branchRoot === null) return UNRESTRICTED;
  const source = rootSource(branchRoot);
  if (source === "telegram") return TELEGRAM_READ_ONLY;
  if (
    source === "hhpanda" ||
    source === "sieutamphim" ||
    source === "sports" ||
    source === "source3"
  ) {
    return HHPANDA_READ_ONLY;
  }
  if (source !== "shared") return UNRESTRICTED;
  const capabilities =
    input.currentFolderId === branchRoot.id
      ? branchRoot.capabilities
      : input.currentFolderCapabilities;
  return {
    isSharedContext: true,
    ...resolveSharedCapabilities(capabilities),
  };
}

// Selection actions in shared context: the folder-level capability must be
// explicitly true AND every selected item that carries its own capabilities
// must allow the capability too. Items without capabilities fall back to the
// folder capability (already required true above).
export function canApplySelectionAction(
  permissions: FolderPermissions,
  capability: SharedCapability,
  selectedIds: ReadonlySet<string>,
  items: readonly DriveItem[],
): boolean {
  // Telegram selection supports bulk download/copy only; move/delete stay off.
  if (permissions.isTelegramContext === true) {
    return capability === "canDownload";
  }
  if (permissions.isHhpandaContext === true) return false;
  if (!permissions.isSharedContext) return true;
  if (!permissions[capability]) return false;
  if (selectedIds.size === 0) return true;
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const id of selectedIds) {
    const capabilities = byId.get(id)?.capabilities;
    if (capabilities !== undefined && !capabilities[capability]) {
      return false;
    }
  }
  return true;
}

// Per-row gating in shared context: the item's own explicit true capability is
// required (row menus and play/download). Outside shared context always true.
export function canActOnSharedItem(
  item: Pick<DriveItem, "capabilities"> | undefined,
  capability: SharedCapability,
  sharedContext: boolean,
): boolean {
  if (!sharedContext) return true;
  return item?.capabilities?.[capability] === true;
}

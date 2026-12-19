import { useLiveQuery } from "dexie-react-hooks";
import { db } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { useActiveAccountId } from "../utils/activeAccount";
import type { RootCapabilities } from "../utils/rootFolders";
import {
  findSharedRoot,
  resolveFolderPermissions,
  type FolderPermissions,
} from "../utils/rootPermissions";

/**
 * Resolves the current folder's shared-context capabilities for the view.
 * Non-shared roots return unrestricted permissions (exact legacy behavior).
 * Inside a shared root, the root's own `capabilities` apply at the root; a
 * nested folder uses its persisted Drive row capabilities when available and
 * otherwise defaults read-only (all capability flags false).
 */
export function useCurrentFolderPermissions(
  currentFolderId: string,
  folderHistory: readonly { id: string; name?: string }[],
): FolderPermissions {
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const accountId = useActiveAccountId();
  const sharedRoot = findSharedRoot(
    currentFolderId,
    folderHistory,
    rootFolders,
  );
  const needsNestedCapabilities =
    sharedRoot !== null && sharedRoot.id !== currentFolderId;
  const nestedCapabilities = useLiveQuery(async () => {
    if (!needsNestedCapabilities) return undefined;
    const row = await db.files.get([accountId, currentFolderId]);
    return row?.capabilities;
  }, [needsNestedCapabilities, accountId, currentFolderId]);
  const currentFolderCapabilities =
    (nestedCapabilities as RootCapabilities | null | undefined) ?? undefined;
  return resolveFolderPermissions({
    currentFolderId,
    folderHistory,
    rootFolders,
    currentFolderCapabilities,
  });
}

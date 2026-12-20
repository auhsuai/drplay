import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDriveStore } from "../store/driveStore";
import { useActiveAccountId } from "../utils/activeAccount";
import { ROOT_FOLDER_ID } from "../utils/driveConstants";
import {
  createDriveAncestryLookups,
  createFolderPathResolver,
} from "../utils/folderAncestry";
import { captureError } from "../utils/errorLog";

const SEARCH_FILE_PATHS_MODULE = "useSearchFilePaths";
const EMPTY_PATHS: ReadonlyMap<string, string> = new Map();

export interface SearchFilePathItem {
  id: string;
  isFolder?: boolean | undefined;
  parentId?: string | undefined;
}

interface PathTarget {
  id: string;
  parentId: string;
}

interface ResolvedPathsState {
  key: string;
  paths: ReadonlyMap<string, string>;
}

function collectTargets(items: readonly SearchFilePathItem[]): PathTarget[] {
  const byId = new Map<string, string>();
  for (const item of items) {
    if (item.isFolder === true) continue;
    const parentId = item.parentId?.trim() ?? "";
    if (parentId === "") continue;
    if (!byId.has(item.id)) byId.set(item.id, parentId);
  }
  return [...byId.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, parentId]) => ({ id, parentId }));
}

/**
 * Resolve the containing-folder path for the file rows of an active search
 * result set. Resolution runs once per result set (async, cached per folder
 * id) and never affects ordering; rows without a resolvable path are simply
 * absent from the returned map. In-flight work is aborted when the result set
 * changes or the component unmounts so stale paths cannot overwrite new ones.
 */
export function useSearchFilePaths(
  items: readonly SearchFilePathItem[],
  enabled: boolean,
  token: string | null,
): ReadonlyMap<string, string> {
  const { t } = useTranslation();
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const appRootFolder = useDriveStore((state) => state.appRootFolder);
  const singleRootLabel = t("drive.my_drive");
  const virtualRootLabel = t("drive.root_folders");
  const accountId = useActiveAccountId();

  const targets = useMemo(
    () => (enabled ? collectTargets(items) : []),
    [enabled, items],
  );
  const targetsKey = useMemo(
    () =>
      targets
        .map((target) => `${target.id}\u0000${target.parentId}`)
        .join("\u0001"),
    [targets],
  );
  const [resolved, setResolved] = useState<ResolvedPathsState>({
    key: "",
    paths: EMPTY_PATHS,
  });

  useEffect(() => {
    if (targets.length === 0) return;
    const controller = new AbortController();
    const resolver = createFolderPathResolver({
      rootFolders,
      legacyRootId: appRootFolder ?? ROOT_FOLDER_ID,
      singleRootLabel,
      virtualRootLabel,
      lookups: createDriveAncestryLookups(() => Promise.resolve(token)),
      ownerEmail: accountId,
      signal: controller.signal,
    });
    void (async () => {
      try {
        const entries = await Promise.all(
          targets.map(async (target) => {
            const path = await resolver.resolveFolderPath(target.parentId);
            return [target.id, path] as const;
          }),
        );
        if (controller.signal.aborted) return;
        const next = new Map<string, string>();
        for (const [id, path] of entries) {
          if (path !== undefined) next.set(id, path);
        }
        setResolved({ key: targetsKey, paths: next });
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        if (
          (err instanceof DOMException || err instanceof Error) &&
          err.name === "AbortError"
        ) {
          return;
        }
        void captureError({
          level: "warn",
          source: SEARCH_FILE_PATHS_MODULE,
          message: `resolve-failed (targets=${String(targets.length)}): ${
            err instanceof Error ? `${err.name}: ${err.message}` : String(err)
          }`,
        });
        setResolved({ key: targetsKey, paths: EMPTY_PATHS });
      }
    })();
    return () => {
      controller.abort();
    };
  }, [
    targets,
    targetsKey,
    rootFolders,
    appRootFolder,
    singleRootLabel,
    virtualRootLabel,
    token,
    accountId,
  ]);

  return targets.length > 0 && resolved.key === targetsKey
    ? resolved.paths
    : EMPTY_PATHS;
}

import { useEffect, useMemo, useState } from "react";
import type {
  DriveFile,
  MetadataCacheRow,
  PlayCountRow,
  TelegramTrackRow,
} from "../db/db";
import { db } from "../db/db";
import { loadRealMetadata } from "../search/searchEngine";
import { buildAvailableFilterValues } from "../search/filterValueAggregation";
import type { AvailableValuesMap } from "../search/filters";
import { useDriveStore } from "../store/driveStore";
import { useActiveAccountId } from "../utils/activeAccount";
import { captureError } from "../utils/errorLog";
import { rootSource } from "../utils/rootFolders";

interface LibraryFilterValuesResult {
  readonly accountId: string;
  readonly rootsKey: string;
  readonly values: AvailableValuesMap;
}

const SOURCE = "useLibraryFilterValues";

async function readRows<T>(table: unknown): Promise<T[]> {
  if (typeof table !== "object" || table === null) return [];
  const toArray = (table as { readonly toArray?: unknown }).toArray;
  if (typeof toArray !== "function") return [];
  const rows: unknown = await (toArray as () => Promise<unknown>).call(table);
  return Array.isArray(rows) ? (rows as T[]) : [];
}

/**
 * Library value suggestions for filter fields, scoped to the active account and
 * configured roots. Loads once per account/root set when a field value is
 * actually being suggested (`field:` typed), so keystrokes never scan tables.
 */
export function useLibraryFilterValues(
  enabled: boolean,
): AvailableValuesMap | undefined {
  const accountId = useActiveAccountId();
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const rootsKey = useMemo(
    () =>
      rootFolders
        .map(
          (root) =>
            `${root.id}:${root.name}:${rootSource(root)}:${root.telegramPeerId ?? ""}`,
        )
        .join("|"),
    [rootFolders],
  );
  const [result, setResult] = useState<LibraryFilterValuesResult | undefined>(
    undefined,
  );

  useEffect(() => {
    if (!enabled || typeof indexedDB === "undefined") return;
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const [files, metaRows, telegramTracks, playCounts] = await Promise.all(
          [
            readRows<DriveFile>(db.files),
            readRows<MetadataCacheRow>(db.metadataCache),
            readRows<TelegramTrackRow>(db.telegramTracks),
            readRows<PlayCountRow>(db.playCounts),
          ],
        );
        const metadata = loadRealMetadata(metaRows, accountId);
        const values = buildAvailableFilterValues({
          accountId,
          files,
          metadata,
          telegramTracks,
          playCounts,
          rootFolders,
        });
        if (!cancelled) {
          setResult({ accountId, rootsKey, values });
        }
      } catch (err: unknown) {
        if (cancelled) return;
        void captureError({
          level: "warn",
          source: SOURCE,
          message: `filter-values-load-failed:${
            err instanceof Error ? err.name : typeof err
          }`,
        });
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [enabled, accountId, rootsKey, rootFolders]);

  if (
    result === undefined ||
    result.accountId !== accountId ||
    result.rootsKey !== rootsKey
  ) {
    return undefined;
  }
  return result.values;
}

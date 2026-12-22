import { useMemo } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useTranslation } from "react-i18next";
import type { DriveFile, TelegramTrackRow } from "../db/db";
import { db } from "../db/db";
import { loadRealMetadata } from "../search/searchEngine";
import { analyzeConditionsOnlyInput } from "../search/filters";
import type { CompiledFilter } from "../search/filters";
import {
  buildDisplayFilterEvaluation,
  filterDriveItemsByDisplayFilter,
  isDisplayFilterActive,
  type DisplayFilterData,
  type DisplayFilterEvaluation,
} from "../search/displayFilter";
import { filterLanguageFromI18n } from "../search/filterQuery";
import type { DriveItem } from "../types";
import { useActiveAccountId } from "../utils/activeAccount";
import { captureError } from "../utils/errorLog";
import { metadataRowPrefix } from "../utils/metadata/cacheKeys";
import type { CachedMetadata } from "../utils/metadata";
import { useDriveStore } from "../store/driveStore";
import { useDisplayFilterQuery } from "./useDisplayFilter";

const SOURCE = "useDisplayFilteredItems";

interface DisplayFilterRawData {
  readonly accountId: string;
  readonly files: readonly DriveFile[];
  readonly metadata: ReadonlyMap<string, CachedMetadata>;
  readonly playCounts: ReadonlyMap<string, number>;
  readonly recentTracks: ReadonlyMap<string, number>;
  readonly telegramTracks: readonly TelegramTrackRow[];
}

function classifyError(err: unknown): string {
  return err instanceof Error ? err.name : "unknown";
}

/**
 * Reads the cached rows the display filter evaluates against. No network:
 * only the local Dexie mirror (files, metadata, history, Telegram index).
 * Returns null after logging on failure so callers safely show the unfiltered
 * listing instead of hiding everything.
 */
async function loadDisplayFilterRawData(
  accountId: string,
): Promise<DisplayFilterRawData | null> {
  try {
    const [files, metadataRows, playCountRows, recentRows, telegramTracks] =
      await Promise.all([
        db.files.where("userEmail").equals(accountId).toArray(),
        db.metadataCache
          .where("key")
          .startsWith(metadataRowPrefix(accountId))
          .toArray(),
        db.playCounts.where("userEmail").equals(accountId).toArray(),
        db.recentTracks.where("userEmail").equals(accountId).toArray(),
        db.telegramTracks.where("accountId").equals(accountId).toArray(),
      ]);
    const metadata = loadRealMetadata(metadataRows, accountId);
    const playCounts = new Map<string, number>();
    for (const row of playCountRows) {
      if (row.userEmail !== accountId) continue;
      if (
        typeof row.id === "string" &&
        row.id !== "" &&
        typeof row.count === "number" &&
        Number.isFinite(row.count) &&
        row.count >= 0
      ) {
        playCounts.set(row.id, row.count);
      }
    }
    const recentTracks = new Map<string, number>();
    for (const row of recentRows) {
      if (row.userEmail !== accountId) continue;
      if (
        typeof row.id === "string" &&
        row.id !== "" &&
        typeof row.createdAt === "number" &&
        Number.isFinite(row.createdAt)
      ) {
        recentTracks.set(row.id, row.createdAt);
      }
    }
    return {
      accountId,
      files,
      metadata,
      playCounts,
      recentTracks,
      telegramTracks,
    };
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `display-filter-context-load-failed:${classifyError(err)}`,
    });
    return null;
  }
}

/**
 * Applies the persistent display filter to a listing or search result set.
 * Evaluates only when the compiled filter has at least one valid condition;
 * while the async local context is pending/failed the unfiltered list is
 * returned, so a first frame never wrongly hides rows.
 */
export function useDisplayFilteredItems(
  items: readonly DriveItem[],
  currentFolderId: string,
): { readonly items: DriveItem[]; readonly filterQuery: string } {
  const translation = useTranslation();
  const language = filterLanguageFromI18n(translation);
  const [query] = useDisplayFilterQuery();
  const accountId = useActiveAccountId();
  const roots = useDriveStore((state) => state.rootFolders);

  const compiled = useMemo<CompiledFilter>(() => {
    const { conditions, errors } = analyzeConditionsOnlyInput(query, language);
    return { language, conditions, errors, input: query };
  }, [query, language]);
  const active = isDisplayFilterActive(compiled);

  const rawData = useLiveQuery(async () => {
    if (!active) return null;
    return loadDisplayFilterRawData(accountId);
  }, [active, accountId]);

  const evaluation = useMemo<DisplayFilterEvaluation | null>(() => {
    if (!active) return null;
    if (rawData === null || rawData === undefined) return null;
    if (rawData.accountId !== accountId) return null;
    const data: DisplayFilterData = { ...rawData, roots };
    return buildDisplayFilterEvaluation(data, compiled, { currentFolderId });
  }, [active, rawData, accountId, roots, compiled, currentFolderId]);

  const filteredItems = useMemo(() => {
    if (evaluation === null) return [...items];
    return filterDriveItemsByDisplayFilter(items, evaluation);
  }, [items, evaluation]);

  return { items: filteredItems, filterQuery: query };
}

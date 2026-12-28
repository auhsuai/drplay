import { createContext, createElement, useContext, useMemo } from "react";
import type { ReactNode } from "react";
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
import type { DriveItem, Track } from "../types";
import { useActiveAccountId } from "../utils/activeAccount";
import { captureError } from "../utils/errorLog";
import { metadataRowPrefix } from "../utils/metadata/cacheKeys";
import type { CachedMetadata } from "../utils/metadata";
import type { RootFolder, RootSource } from "../utils/rootFolders";
import { useDriveStore } from "../store/driveStore";
import { useDisplayFilterQuery } from "./useDisplayFilter";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import { isHhpandaItem, isHhpandaTrack } from "../utils/hhpandaRoot";

const SOURCE = "useDisplayFilteredItems";

interface DisplayFilterRawData {
  readonly accountId: string;
  readonly files: readonly DriveFile[];
  readonly metadata: ReadonlyMap<string, CachedMetadata>;
  readonly playCounts: ReadonlyMap<string, number>;
  readonly recentTracks: ReadonlyMap<string, number>;
  readonly telegramTracks: readonly TelegramTrackRow[];
}

interface DisplayFilterSharedState {
  readonly accountId: string;
  readonly roots: readonly RootFolder[];
  readonly query: string;
  readonly compiled: CompiledFilter;
  readonly active: boolean;
  readonly rawData: DisplayFilterRawData | null | undefined;
  readonly hhpandaGateEnabled: boolean;
}

const DisplayFilterContext = createContext<DisplayFilterSharedState | null>(
  null,
);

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

function useDisplayFilterState(enabled: boolean): DisplayFilterSharedState {
  const translation = useTranslation();
  const language = filterLanguageFromI18n(translation);
  const [query] = useDisplayFilterQuery();
  const accountId = useActiveAccountId();
  const roots = useDriveStore((state) => state.rootFolders);
  const hhpandaGateEnabled = useHhpandaGateEnabled();

  const compiled = useMemo<CompiledFilter>(() => {
    const { conditions, errors } = analyzeConditionsOnlyInput(query, language);
    return { language, conditions, errors, input: query };
  }, [query, language]);
  const active = isDisplayFilterActive(compiled);

  const rawData = useLiveQuery(async () => {
    if (!enabled || !active) return null;
    return loadDisplayFilterRawData(accountId);
  }, [enabled, active, accountId]);

  return useMemo(
    () => ({
      accountId,
      roots,
      query,
      compiled,
      active,
      rawData,
      hhpandaGateEnabled,
    }),
    [accountId, roots, query, compiled, active, rawData, hhpandaGateEnabled],
  );
}

/**
 * Shares one lazy DB snapshot for the persistent display filter across every
 * mounted listing. The DB is only read while an active filter exists.
 */
export function DisplayFilterProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  const state = useDisplayFilterState(true);
  return createElement(
    DisplayFilterContext.Provider,
    { value: state },
    children,
  );
}

function useDisplayFilterContextState(): DisplayFilterSharedState {
  const shared = useContext(DisplayFilterContext);
  const local = useDisplayFilterState(shared === null);
  return shared ?? local;
}

function buildEvaluation(
  state: DisplayFilterSharedState,
  currentFolderId: string,
): DisplayFilterEvaluation | null {
  if (!state.active) return null;
  const rawData = state.rawData;
  if (rawData === null || rawData === undefined) return null;
  if (rawData.accountId !== state.accountId) return null;
  const data: DisplayFilterData = { ...rawData, roots: state.roots };
  return buildDisplayFilterEvaluation(data, state.compiled, {
    currentFolderId,
  });
}

function useEvaluationFromState(
  state: DisplayFilterSharedState,
  currentFolderId: string,
): DisplayFilterEvaluation | null {
  return useMemo(
    () => buildEvaluation(state, currentFolderId),
    [state, currentFolderId],
  );
}

/**
 * Memoized display-filter evaluation for one listing scope. Returns null while
 * the filter is inactive, the local snapshot is pending, or a load failed so
 * callers render the unfiltered list instead of wrongly hiding rows.
 */
export function useDisplayFilterEvaluation(
  currentFolderId: string,
): DisplayFilterEvaluation | null {
  const state = useDisplayFilterContextState();
  return useEvaluationFromState(state, currentFolderId);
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
): {
  readonly items: DriveItem[];
  readonly filterQuery: string;
  readonly filterActive: boolean;
} {
  const state = useDisplayFilterContextState();
  const evaluation = useEvaluationFromState(state, currentFolderId);
  const filteredItems = useMemo(() => {
    const gateVisible = state.hhpandaGateEnabled
      ? items
      : items.filter((item) => !isHhpandaItem(item));
    if (evaluation === null) return [...gateVisible];
    return filterDriveItemsByDisplayFilter(gateVisible, evaluation);
  }, [items, evaluation, state.hhpandaGateEnabled]);
  return {
    items: filteredItems,
    filterQuery: state.query,
    filterActive: state.active,
  };
}

function trackToDriveItem(track: Track): DriveItem {
  return {
    id: track.id,
    title: track.title,
    isFolder: false,
    ...(track.size !== undefined ? { size: track.size } : {}),
    ...(track.createdTime !== undefined
      ? { createdTime: track.createdTime }
      : {}),
    ...(track.md5Checksum !== undefined
      ? { md5Checksum: track.md5Checksum }
      : {}),
    ...(track.modifiedTime !== undefined
      ? { modifiedTime: track.modifiedTime }
      : {}),
    ...(track.parentId !== undefined ? { parentId: track.parentId } : {}),
    ...(track.source !== undefined ? { sourceKind: track.source } : {}),
    trackInfo: track,
  };
}

/** Applies the persistent display filter to a flat list of tracks. */
export function useDisplayFilteredTracks<T extends Track>(
  tracks: readonly T[],
  currentFolderId = "",
): T[] {
  const state = useDisplayFilterContextState();
  const evaluation = useEvaluationFromState(state, currentFolderId);
  return useMemo(() => {
    const gateVisible = state.hhpandaGateEnabled
      ? tracks
      : tracks.filter((track) => !isHhpandaTrack(track));
    if (evaluation === null) return [...gateVisible];
    const wrapped = gateVisible.map((track) => ({
      track,
      item: trackToDriveItem(track),
    }));
    const kept = new Set(
      filterDriveItemsByDisplayFilter(
        wrapped.map((entry) => entry.item),
        evaluation,
      ),
    );
    return wrapped
      .filter((entry) => kept.has(entry.item))
      .map((entry) => entry.track);
  }, [tracks, evaluation, state.hhpandaGateEnabled]);
}

export interface DisplayFilterFolderLike {
  readonly id: string;
  readonly name: string;
  readonly parentId?: string | undefined;
  readonly sourceKind?: RootSource | undefined;
}

/** Applies the persistent display filter to folder listings/pickers. */
export function useDisplayFilteredFolders<T extends DisplayFilterFolderLike>(
  folders: readonly T[],
  currentFolderId = "",
): T[] {
  const state = useDisplayFilterContextState();
  const evaluation = useEvaluationFromState(state, currentFolderId);
  return useMemo(() => {
    const gateVisible = state.hhpandaGateEnabled
      ? folders
      : folders.filter(
          (folder) =>
            !isHhpandaItem({
              id: folder.id,
              sourceKind: folder.sourceKind,
            }),
        );
    if (evaluation === null) return [...gateVisible];
    const wrapped = gateVisible.map((folder) => ({
      folder,
      item: {
        id: folder.id,
        title: folder.name,
        isFolder: true,
        ...(folder.parentId !== undefined ? { parentId: folder.parentId } : {}),
        ...(folder.sourceKind !== undefined
          ? { sourceKind: folder.sourceKind }
          : {}),
      } satisfies DriveItem,
    }));
    const kept = new Set(
      filterDriveItemsByDisplayFilter(
        wrapped.map((entry) => entry.item),
        evaluation,
      ),
    );
    return wrapped
      .filter((entry) => kept.has(entry.item))
      .map((entry) => entry.folder);
  }, [folders, evaluation, state.hhpandaGateEnabled]);
}

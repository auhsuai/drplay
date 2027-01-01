import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { DriveItem } from "../types";
import type {
  DriveFile,
  HhpandaEpisodeRow,
  HhpandaShowRow,
  Source3EpisodeRow,
  Source3ServerRow,
  Source3ShowRow,
  SportsFixtureRow,
  StpEpisodeRow,
  StpShowRow,
  TelegramManifestRow,
  TelegramTopicRow,
  TelegramTrackRow,
} from "../db/db";
import { db } from "../db/db";
import { useLiveQuery } from "dexie-react-hooks";
import { useHhpandaGateEnabled } from "./useHhpandaGateEnabled";
import {
  clearHhpandaEpisodesNew,
  countHhpandaNewEpisodesByShow,
  getHhpandaShow,
  getHhpandaSyncState,
  HHPANDA_SHOWS_SCOPE,
  hhpandaShowScope,
  listHhpandaShowEpisodes,
  listHhpandaShows,
} from "../utils/hhpandaIndex";
import { cacheHhpandaCoversForShows } from "../utils/hhpandaCovers";
import { cacheStpCoversForShows } from "../utils/sieutamphimCovers";
import { cacheSource3CoversForShows } from "../utils/source3Covers";
import {
  getSource3Show,
  getSource3SyncState,
  listSource3ServerEpisodes,
  listSource3Servers,
  listSource3Shows,
  source3ShowScope,
  SOURCE3_SHOWS_SCOPE,
} from "../utils/source3Index";
import {
  source3EpisodeDisplays,
  source3EpisodeToDriveItem,
  source3ServerToDriveItem,
  source3ShowToDriveItem,
} from "../utils/source3Mapping";
import {
  parseSource3ServerFolderId,
  parseSource3ShowFolderId,
  SOURCE3_ROOT_ID,
} from "../utils/source3Root";
import {
  clearStpEpisodesNew,
  countStpNewEpisodesByShow,
  getStpShow,
  getStpSyncState,
  listStpShowEpisodes,
  listStpShows,
  STP_SHOWS_SCOPE,
  stpShowScope,
} from "../utils/sieutamphimIndex";
import {
  groupStpEpisodeRows,
  stpEpisodeToDriveItem,
  stpShowToDriveItem,
} from "../utils/sieutamphimMapping";
import { parseStpShowFolderId, STP_ROOT_ID } from "../utils/sieutamphimRoot";
import {
  parseSportsMatchFolderId,
  parseSportsSourceId,
  SPORTS_ROOT_ID,
} from "../utils/sportsRoot";
import { sportsFixtureToDriveItem } from "../utils/sportsMapping";
import { visibleSportsFixturesNow } from "../utils/sportsFixtures";
import {
  getSportsSyncState,
  listSportsFixtures,
  SPORTS_FIXTURES_SCOPE,
} from "../utils/sportsIndex";
import {
  getSportsSort,
  sortSportsFixtures,
  subscribeSportsSort,
  type SportsSortKey,
} from "../utils/sportsSort";
import {
  groupHhpandaEpisodeRows,
  hhpandaEpisodeToDriveItem,
  hhpandaShowToDriveItem,
} from "../utils/hhpandaMapping";
import {
  HHPANDA_ROOT_ID,
  isHhpandaSyntheticId,
  parseHhpandaShowFolderId,
  withHhpandaRoot,
} from "../utils/hhpandaRoot";
import { metadataCache } from "../utils/metadata";
import { stripAudioExtension } from "../utils/pathUtils";
import { normalizeDriveResourceKey } from "../utils/driveTypes";
// stripAudioExtension still used by Drive row mapping below.
import { useActiveAccountId } from "../utils/activeAccount";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import { rootSource } from "../utils/rootFolders";
import {
  getTelegramTopic,
  listTelegramTopicTracks,
  listTelegramTopics,
  listTelegramTracks,
} from "../utils/telegramIndex";
import {
  isTelegramPartFileName,
  manifestSummary,
  mapTelegramManifestRow,
} from "../utils/telegramManifest";
import {
  listTelegramManifests,
  listTelegramTopicManifests,
} from "../utils/telegramManifestIndex";
import {
  mapTelegramTrackRow,
  parseTelegramTopicFolderId,
  TELEGRAM_TRACK_CAPABILITIES,
  telegramRootId,
  telegramTopicFolderId,
  telegramTopicTitle,
} from "../utils/telegramTrackMapping";
import { SORT_COLLATOR } from "../utils/naturalSortCollator";
import { EMPTY_PINNED_IDS, pinGroupRank } from "../utils/pinSort";
import { usePinnedIds } from "./usePinnedIds";
import { useDriveStore } from "../store/driveStore";

// Map.get carries the true nullability (CachedMetadata | undefined) so the
// optional chain below is checked by the compiler instead of by comment.
const cachedTitle = (id: string): string | undefined =>
  metadataCache.get(id)?.title;

const EMPTY_DRIVE_FILES: DriveFile[] = [];

const getServerSportsSort = (): SportsSortKey => "time";

// Telegram rows map onto the same DriveItem + Track shape the list renders;
// the shared mapper keeps listing and search result metadata identical.
function telegramTrackToDriveItem(
  row: TelegramTrackRow,
  _peerId: string,
  parentId: string,
  parentName: string,
  telegramUsername?: string | null,
): DriveItem {
  const display = mapTelegramTrackRow(row, telegramUsername);
  return {
    id: display.id,
    title: display.title,
    isFolder: false,
    ...(display.size !== undefined ? { size: display.size } : {}),
    ...(display.modifiedTime !== undefined
      ? { modifiedTime: display.modifiedTime }
      : {}),
    parentId,
    sourceKind: "telegram",
    capabilities: { ...TELEGRAM_TRACK_CAPABILITIES },
    trackInfo: {
      id: display.id,
      title: display.title,
      artist: display.artist,
      streamUrl: "",
      source: "telegram",
      ...(display.size !== undefined ? { size: display.size } : {}),
      durationSecs: display.durationSecs,
      originalName: display.originalName,
      ...(display.telegramUsername !== undefined
        ? { telegramUsername: display.telegramUsername }
        : {}),
      ...(display.topicId !== undefined ? { topicId: display.topicId } : {}),
      ...(display.modifiedTime !== undefined
        ? { modifiedTime: display.modifiedTime }
        : {}),
      parentId,
      parentName,
    },
  };
}

function telegramManifestToDriveItem(
  row: TelegramManifestRow,
  parentId: string,
  parentName: string,
  telegramUsername?: string | null,
): DriveItem {
  const display = mapTelegramManifestRow(row);
  const summary = manifestSummary(row);
  const username = telegramUsername?.trim();
  return {
    id: display.id,
    title: display.title,
    isFolder: false,
    ...(display.size !== undefined ? { size: display.size } : {}),
    ...(display.modifiedTime !== undefined
      ? { modifiedTime: display.modifiedTime }
      : {}),
    parentId,
    sourceKind: "telegram",
    capabilities: { ...TELEGRAM_TRACK_CAPABILITIES },
    trackInfo: {
      id: display.id,
      title: display.title,
      artist: display.artist,
      streamUrl: "",
      source: "telegram",
      ...(display.size !== undefined ? { size: display.size } : {}),
      originalName: display.originalName,
      ...(username !== undefined && username !== ""
        ? { telegramUsername: username }
        : {}),
      ...(display.topicId !== undefined ? { topicId: display.topicId } : {}),
      ...(display.modifiedTime !== undefined
        ? { modifiedTime: display.modifiedTime }
        : {}),
      parentId,
      parentName,
      telegramManifest: summary,
    },
  };
}

// Pure sort extracted from the listing memo so it is unit-testable and the
// sort memo only re-runs on [items, sortOption]. Comparator logic is frozen
// from the original switch — including the asymmetry that the name/default
// cases use cachedTitle(a.id) || a.title while the modifiedTime/size
// tie-breaks use the RAW title (a.title), which must NOT be "unified".
export function sortDriveItems(
  items: DriveItem[],
  sortOption: string,
  collator: Intl.Collator,
  cachedTitle: (id: string) => string | undefined,
  pinnedIds: ReadonlySet<string> = EMPTY_PINNED_IDS,
): DriveItem[] {
  // Copy-on-sort: output order is identical to the original in-place
  // restItems.sort() but the input array is never mutated.
  return [...items].sort((a, b) => {
    // Primary order: pinned folder > folder > pinned file > file. The rank
    // already encodes folders-first, so the switch below only orders items
    // that share the same folder/pin group.
    const rankA = pinGroupRank(a, pinnedIds);
    const rankB = pinGroupRank(b, pinnedIds);
    if (rankA !== rankB) return rankA - rankB;

    switch (sortOption) {
      case "name desc": {
        const titleA = cachedTitle(a.id) || a.title;
        const titleB = cachedTitle(b.id) || b.title;
        return collator.compare(titleB, titleA);
      }
      case "modifiedTime": {
        const timeA = a.modifiedTime ? new Date(a.modifiedTime).getTime() : 0;
        const timeB = b.modifiedTime ? new Date(b.modifiedTime).getTime() : 0;
        if (timeA === timeB) return collator.compare(a.title, b.title);
        return timeA - timeB;
      }
      case "modifiedTime desc": {
        const timeA = a.modifiedTime ? new Date(a.modifiedTime).getTime() : 0;
        const timeB = b.modifiedTime ? new Date(b.modifiedTime).getTime() : 0;
        if (timeA === timeB) return collator.compare(a.title, b.title);
        return timeB - timeA;
      }
      case "size": {
        const diff = (a.size || 0) - (b.size || 0);
        if (diff === 0) return collator.compare(a.title, b.title);
        return diff;
      }
      case "size desc": {
        const diff = (b.size || 0) - (a.size || 0);
        if (diff === 0) return collator.compare(a.title, b.title);
        return diff;
      }
      // "name" + every unknown option (name_natural, …) — cached title wins.
      default: {
        const titleA = cachedTitle(a.id) || a.title;
        const titleB = cachedTitle(b.id) || b.title;
        return collator.compare(titleA, titleB);
      }
    }
  });
}

export function useDriveListing({
  currentFolderId,
  currentFolderName,
  sortOption,
}: {
  currentFolderId: string;
  currentFolderName: string;
  sortOption: string;
}): {
  items: DriveItem[];
  dbFiles: DriveFile[] | undefined;
  /** True while the mirror has not answered for this account+folder yet, i.e.
   * `dbFiles === undefined` for an answer that is still owed. The view needs
   * this SECOND bit because `items = []` means both "not known yet" and
   * "genuinely empty", and painting the empty-folder copy over the former is
   * the intermittent "No playable files in this folder." defect. */
  isListingPending: boolean;
} {
  const stripExt = (name: string, isFolder: boolean) =>
    isFolder ? name : stripAudioExtension(name);

  // The virtual root is a synthetic list of the configured roots — not a
  // Drive folder, so it must never reach Dexie (the sentinel is not a real
  // file id). The store's live root list is the single source of that data.
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const folderHistory = useDriveStore((state) => state.folderHistory);
  const isVirtualRoot = currentFolderId === VIRTUAL_ROOT_ID;
  const hhpandaGateEnabled = useHhpandaGateEnabled();
  const currentRoot = rootFolders.find((root) => root.id === currentFolderId);
  const hhpandaShowSlug = hhpandaGateEnabled
    ? parseHhpandaShowFolderId(currentFolderId)
    : null;
  const isHhpandaRoot =
    hhpandaGateEnabled &&
    (currentFolderId === HHPANDA_ROOT_ID ||
      (currentRoot !== undefined && rootSource(currentRoot) === "hhpanda"));
  const stpShowSlug = hhpandaGateEnabled
    ? parseStpShowFolderId(currentFolderId)
    : null;
  const isStpRoot =
    hhpandaGateEnabled &&
    (currentFolderId === STP_ROOT_ID ||
      (currentRoot !== undefined && rootSource(currentRoot) === "sieutamphim"));
  const source3ShowId = hhpandaGateEnabled
    ? parseSource3ShowFolderId(currentFolderId)
    : null;
  const source3ServerRef = hhpandaGateEnabled
    ? parseSource3ServerFolderId(currentFolderId)
    : null;
  const isSource3Root =
    hhpandaGateEnabled &&
    (currentFolderId === SOURCE3_ROOT_ID ||
      (currentRoot !== undefined && rootSource(currentRoot) === "source3"));
  const sportsSort = useSyncExternalStore(
    subscribeSportsSort,
    getSportsSort,
    getServerSportsSort,
  );
  const isSportsRoot =
    hhpandaGateEnabled &&
    (currentFolderId === SPORTS_ROOT_ID ||
      (currentRoot !== undefined && rootSource(currentRoot) === "sports"));
  // Match/source detail folders render through SportsMatchDetail in
  // MainContentBody; the listing stays empty and never queries Drive with a
  // synthetic id.
  const isSportsPlaceholder =
    parseSportsMatchFolderId(currentFolderId) !== null ||
    parseSportsSourceId(currentFolderId) !== null;
  const isTelegramRoot =
    currentRoot !== undefined && rootSource(currentRoot) === "telegram";
  const isTelegramForumRoot =
    isTelegramRoot && currentRoot.telegramForum === true;
  const telegramPeerId =
    isTelegramRoot &&
    typeof currentRoot.telegramPeerId === "string" &&
    currentRoot.telegramPeerId.length > 0
      ? currentRoot.telegramPeerId
      : undefined;
  const telegramParentName = currentRoot?.name ?? currentFolderName;
  const topicRef = parseTelegramTopicFolderId(currentFolderId);
  const topicRoot =
    topicRef === null
      ? undefined
      : rootFolders.find(
          (root) =>
            rootSource(root) === "telegram" &&
            typeof root.telegramPeerId === "string" &&
            (root.telegramPeerId === topicRef.peerId ||
              root.id === telegramRootId(topicRef.peerId)),
        );
  const isTelegramTopic = topicRef !== null && topicRoot !== undefined;
  const topicPeerId = isTelegramTopic ? topicRef.peerId : null;
  const topicId = isTelegramTopic ? topicRef.topicId : null;
  const telegramUsername =
    currentRoot?.telegramUsername ?? topicRoot?.telegramUsername;
  // Nested folders have no currentRoot; the breadcrumb still carries the
  // branch boundary root, so shared folders keep their source attribution.
  const branchRoot =
    currentRoot ??
    topicRoot ??
    folderHistory
      .map((entry) => rootFolders.find((root) => root.id === entry.id))
      .find((root) => root !== undefined);
  const driveTrackSource =
    branchRoot !== undefined ? rootSource(branchRoot) : "google";
  // One live pins read per listing (never per row); the memoized empty set
  // keeps `pinnedIds` identity stable when nothing is pinned, so adding it to
  // the items memo cannot loop.
  const pinnedIds = usePinnedIds();

  // Reactive owner (same source as useSearchWorker/useDriveExplorer): active
  // library account id (Google email or telegram:<id>). An account switch keeps
  // `currentFolderId` unchanged, so the folder id alone can never re-scope the
  // query — the account must be a dependency too.
  const accountEmail = useActiveAccountId();

  // The query carries the owner it answered for: dexie-react-hooks keeps the
  // previous result in a ref across the dep change, so without this guard the
  // render right after a switch would paint the OLD account's rows for a frame.
  type ListingResult =
    | {
        email: string;
        folderId: string;
        kind: "idle";
        rows: DriveFile[];
      }
    | {
        email: string;
        folderId: string;
        kind: "drive";
        rows: DriveFile[];
      }
    | {
        email: string;
        folderId: string;
        kind: "telegram-flat";
        rows: TelegramTrackRow[];
        manifests: TelegramManifestRow[];
      }
    | {
        email: string;
        folderId: string;
        kind: "telegram-forum";
        rows: TelegramTopicRow[];
      }
    | {
        email: string;
        folderId: string;
        kind: "telegram-topic";
        rows: TelegramTrackRow[];
        manifests: TelegramManifestRow[];
        topic: TelegramTopicRow | undefined;
      }
    | {
        email: string;
        folderId: string;
        kind: "hhpanda-shows";
        rows: HhpandaShowRow[];
        newCounts: Record<string, number>;
        synced: boolean;
      }
    | {
        email: string;
        folderId: string;
        kind: "hhpanda-episodes";
        rows: HhpandaEpisodeRow[];
        show: HhpandaShowRow | undefined;
        synced: boolean;
      }
    | {
        email: string;
        folderId: string;
        kind: "stp-shows";
        rows: StpShowRow[];
        newCounts: Record<string, number>;
        synced: boolean;
      }
    | {
        email: string;
        folderId: string;
        kind: "stp-episodes";
        rows: StpEpisodeRow[];
        show: StpShowRow | undefined;
        synced: boolean;
      }
    | {
        email: string;
        folderId: string;
        kind: "source3-shows";
        rows: Source3ShowRow[];
        synced: boolean;
      }
    | {
        email: string;
        folderId: string;
        kind: "source3-servers";
        rows: Source3ServerRow[];
        show: Source3ShowRow | undefined;
        synced: boolean;
      }
    | {
        email: string;
        folderId: string;
        kind: "source3-episodes";
        rows: Source3EpisodeRow[];
        show: Source3ShowRow | undefined;
        synced: boolean;
      }
    | {
        email: string;
        folderId: string;
        kind: "sports-fixtures";
        rows: SportsFixtureRow[];
        synced: boolean;
      };
  const expectedKind: ListingResult["kind"] =
    !currentFolderId || currentFolderId === VIRTUAL_ROOT_ID
      ? "idle"
      : !hhpandaGateEnabled && isHhpandaSyntheticId(currentFolderId)
        ? "idle"
        : isSportsPlaceholder
          ? "idle"
          : isHhpandaRoot
            ? "hhpanda-shows"
            : hhpandaShowSlug !== null
              ? "hhpanda-episodes"
              : isStpRoot
                ? "stp-shows"
                : stpShowSlug !== null
                  ? "stp-episodes"
                  : isSource3Root
                    ? "source3-shows"
                    : source3ShowId !== null
                      ? "source3-servers"
                      : source3ServerRef !== null
                        ? "source3-episodes"
                        : isSportsRoot
                          ? "sports-fixtures"
                          : isTelegramTopic
                            ? "telegram-topic"
                            : isTelegramRoot
                              ? telegramPeerId === undefined
                                ? "telegram-flat"
                                : isTelegramForumRoot
                                  ? "telegram-forum"
                                  : "telegram-flat"
                              : "drive";
  const result = useLiveQuery<ListingResult | undefined>(async () => {
    if (!currentFolderId || currentFolderId === VIRTUAL_ROOT_ID) {
      return {
        email: accountEmail,
        folderId: currentFolderId,
        kind: "idle",
        rows: [] as DriveFile[],
      };
    }
    if (!hhpandaGateEnabled && isHhpandaSyntheticId(currentFolderId)) {
      return {
        email: accountEmail,
        folderId: currentFolderId,
        kind: "idle",
        rows: [] as DriveFile[],
      };
    }
    if (isSportsPlaceholder) {
      return {
        email: accountEmail,
        folderId: currentFolderId,
        kind: "idle",
        rows: [] as DriveFile[],
      };
    }
    if (isSportsRoot) {
      try {
        const [rows, sync] = await Promise.all([
          listSportsFixtures(accountEmail),
          getSportsSyncState(accountEmail, SPORTS_FIXTURES_SCOPE),
        ]);
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "sports-fixtures",
          rows,
          synced: sync !== null,
        };
      } catch {
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "sports-fixtures",
          rows: [] as SportsFixtureRow[],
          synced: false,
        };
      }
    }
    if (isHhpandaRoot) {
      try {
        const [rows, sync, newCounts] = await Promise.all([
          listHhpandaShows(accountEmail),
          getHhpandaSyncState(accountEmail, HHPANDA_SHOWS_SCOPE),
          countHhpandaNewEpisodesByShow(accountEmail),
        ]);
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "hhpanda-shows",
          rows,
          newCounts,
          synced: sync !== null,
        };
      } catch {
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "hhpanda-shows",
          rows: [] as HhpandaShowRow[],
          newCounts: {},
          synced: false,
        };
      }
    }
    if (hhpandaShowSlug !== null) {
      try {
        const [rows, sync, show] = await Promise.all([
          listHhpandaShowEpisodes(accountEmail, hhpandaShowSlug),
          getHhpandaSyncState(accountEmail, hhpandaShowScope(hhpandaShowSlug)),
          getHhpandaShow(accountEmail, hhpandaShowSlug),
        ]);
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "hhpanda-episodes",
          rows,
          show: show ?? undefined,
          synced: sync !== null,
        };
      } catch {
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "hhpanda-episodes",
          rows: [] as HhpandaEpisodeRow[],
          show: undefined,
          synced: false,
        };
      }
    }
    if (isStpRoot) {
      try {
        const [rows, sync, newCounts] = await Promise.all([
          listStpShows(accountEmail),
          getStpSyncState(accountEmail, STP_SHOWS_SCOPE),
          countStpNewEpisodesByShow(accountEmail),
        ]);
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "stp-shows",
          rows,
          newCounts,
          synced: sync !== null,
        };
      } catch {
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "stp-shows",
          rows: [] as StpShowRow[],
          newCounts: {},
          synced: false,
        };
      }
    }
    if (stpShowSlug !== null) {
      try {
        const [rows, sync, show] = await Promise.all([
          listStpShowEpisodes(accountEmail, stpShowSlug),
          getStpSyncState(accountEmail, stpShowScope(stpShowSlug)),
          getStpShow(accountEmail, stpShowSlug),
        ]);
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "stp-episodes",
          rows,
          show: show ?? undefined,
          synced: sync !== null,
        };
      } catch {
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "stp-episodes",
          rows: [] as StpEpisodeRow[],
          show: undefined,
          synced: false,
        };
      }
    }
    if (isSource3Root) {
      try {
        const [rows, sync] = await Promise.all([
          listSource3Shows(accountEmail),
          getSource3SyncState(accountEmail, SOURCE3_SHOWS_SCOPE),
        ]);
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "source3-shows",
          rows,
          synced: sync !== null,
        };
      } catch {
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "source3-shows",
          rows: [] as Source3ShowRow[],
          synced: false,
        };
      }
    }
    if (source3ShowId !== null) {
      try {
        const [rows, sync, show] = await Promise.all([
          listSource3Servers(accountEmail, source3ShowId),
          getSource3SyncState(accountEmail, source3ShowScope(source3ShowId)),
          getSource3Show(accountEmail, source3ShowId),
        ]);
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "source3-servers",
          rows,
          show: show ?? undefined,
          synced: sync !== null,
        };
      } catch {
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "source3-servers",
          rows: [] as Source3ServerRow[],
          show: undefined,
          synced: false,
        };
      }
    }
    if (source3ServerRef !== null) {
      try {
        const [rows, sync, show] = await Promise.all([
          listSource3ServerEpisodes(
            accountEmail,
            source3ServerRef.showId,
            source3ServerRef.serverKey,
          ),
          getSource3SyncState(
            accountEmail,
            source3ShowScope(source3ServerRef.showId),
          ),
          getSource3Show(accountEmail, source3ServerRef.showId),
        ]);
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "source3-episodes",
          rows,
          show: show ?? undefined,
          synced: sync !== null,
        };
      } catch {
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "source3-episodes",
          rows: [] as Source3EpisodeRow[],
          show: undefined,
          synced: false,
        };
      }
    }
    if (isTelegramTopic && topicPeerId !== null && topicId !== null) {
      const [rows, topic, manifests] = await Promise.all([
        listTelegramTopicTracks(accountEmail, topicPeerId, topicId),
        getTelegramTopic(accountEmail, topicPeerId, topicId),
        listTelegramTopicManifests(accountEmail, topicPeerId, topicId),
      ]);
      return {
        email: accountEmail,
        folderId: currentFolderId,
        kind: "telegram-topic",
        rows,
        manifests,
        topic: topic ?? undefined,
      };
    }
    if (isTelegramRoot) {
      if (telegramPeerId === undefined) {
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "telegram-flat",
          rows: [] as TelegramTrackRow[],
          manifests: [] as TelegramManifestRow[],
        };
      }
      if (isTelegramForumRoot) {
        const rows = await listTelegramTopics(accountEmail, telegramPeerId);
        return {
          email: accountEmail,
          folderId: currentFolderId,
          kind: "telegram-forum",
          rows,
        };
      }
      const [rows, allManifests] = await Promise.all([
        listTelegramTracks(accountEmail, telegramPeerId),
        listTelegramManifests(accountEmail, telegramPeerId),
      ]);
      const manifests = allManifests.filter((row) => row.topicId === null);
      return {
        email: accountEmail,
        folderId: currentFolderId,
        kind: "telegram-flat",
        rows,
        manifests,
      };
    }
    // Per-user scoping (schema v10): only the signed-in account's rows.
    const rows = await db.files
      .where("[userEmail+parentId]")
      .equals([accountEmail, currentFolderId])
      .toArray();
    return {
      email: accountEmail,
      folderId: currentFolderId,
      kind: "drive",
      rows,
    };
  }, [
    currentFolderId,
    accountEmail,
    expectedKind,
    isTelegramRoot,
    isTelegramForumRoot,
    isTelegramTopic,
    topicPeerId,
    topicId,
    telegramPeerId,
    isHhpandaRoot,
    hhpandaShowSlug,
    isStpRoot,
    stpShowSlug,
    isSource3Root,
    source3ShowId,
    source3ServerRef,
    isSportsRoot,
    isSportsPlaceholder,
    hhpandaGateEnabled,
  ]);

  // A result answered for another account/folder/source is exposed as
  // `undefined`, which the items memo already maps to [] (the same
  // empty/skeleton contract as before).
  const settled =
    result !== undefined &&
    result.email === accountEmail &&
    result.folderId === currentFolderId &&
    result.kind === expectedKind
      ? result
      : undefined;
  const dbFiles =
    settled === undefined
      ? undefined
      : settled.kind === "drive"
        ? settled.rows
        : EMPTY_DRIVE_FILES;

  // "The mirror still owes us an answer" — distinct from "the answer is zero
  // rows". `undefined` alone cannot carry that on the virtual root (which never
  // reaches Dexie and is complete on the first frame), hence the explicit flag.
  const hhpandaAwaitingFirstSync =
    settled !== undefined &&
    (settled.kind === "hhpanda-shows" ||
      settled.kind === "hhpanda-episodes" ||
      settled.kind === "stp-shows" ||
      settled.kind === "stp-episodes" ||
      settled.kind === "source3-shows" ||
      settled.kind === "source3-servers" ||
      settled.kind === "source3-episodes") &&
    settled.rows.length === 0 &&
    !settled.synced;
  const isListingPending =
    !isVirtualRoot && (settled === undefined || hhpandaAwaitingFirstSync);

  // Opening an HHPanda show folder marks the episodes that were on screen as
  // seen — once per folder visit, using that first snapshot. An episode added
  // concurrently (not in the snapshot, or arriving while the folder stays
  // open) keeps its badge until the user reopens the folder.
  const hhpandaSeenVisitRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      !hhpandaGateEnabled ||
      hhpandaShowSlug === null ||
      settled?.kind !== "hhpanda-episodes"
    ) {
      hhpandaSeenVisitRef.current = null;
      return;
    }
    const visitKey = `${accountEmail}|${hhpandaShowSlug}`;
    if (hhpandaSeenVisitRef.current === visitKey) return;
    hhpandaSeenVisitRef.current = visitKey;
    const snapshot = settled.rows
      .filter((row) => row.isNew === true)
      .map((row) => ({ ep: row.ep, sv: row.sv }));
    if (snapshot.length === 0) return;
    void clearHhpandaEpisodesNew(accountEmail, hhpandaShowSlug, snapshot).catch(
      () => {
        // Already logged by hhpandaIndex; the list keeps working.
      },
    );
  }, [accountEmail, hhpandaGateEnabled, hhpandaShowSlug, settled]);

  // Same seen-on-open contract for SieuTamPhim show folders: the snapshot of
  // flagged episodes on screen when the folder opens is cleared once; a newer
  // episode arriving concurrently keeps its badge until the folder is reopened.
  const stpSeenVisitRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      !hhpandaGateEnabled ||
      stpShowSlug === null ||
      settled?.kind !== "stp-episodes"
    ) {
      stpSeenVisitRef.current = null;
      return;
    }
    const visitKey = `${accountEmail}|${stpShowSlug}`;
    if (stpSeenVisitRef.current === visitKey) return;
    stpSeenVisitRef.current = visitKey;
    const snapshot = settled.rows
      .filter((row) => row.isNew === true)
      .map((row) => ({ ep: row.ep }));
    if (snapshot.length === 0) return;
    void clearStpEpisodesNew(accountEmail, stpShowSlug, snapshot).catch(() => {
      // Already logged by sieutamphimIndex; the list keeps working.
    });
  }, [accountEmail, hhpandaGateEnabled, stpShowSlug, settled]);

  // Root listing background fill: download permanent local covers for shows
  // that have a thumbnail but no coverPath yet (bounded queue + dedupe in
  // hhpandaCovers); each persisted coverPath re-emits the live query above and
  // the row switches from the folder icon to <img>.
  useEffect(() => {
    if (
      !hhpandaGateEnabled ||
      !isHhpandaRoot ||
      settled?.kind !== "hhpanda-shows" ||
      settled.rows.length === 0
    ) {
      return;
    }
    void cacheHhpandaCoversForShows(accountEmail, settled.rows);
  }, [accountEmail, hhpandaGateEnabled, isHhpandaRoot, settled]);

  // STP root/show background fill: one queue pass per listing snapshot (keyed
  // by folder + slug list) so each persisted coverPath live-query re-emit does
  // not re-walk thousands of already-attempted rows.
  const stpCoverQueueKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!hhpandaGateEnabled) {
      stpCoverQueueKeyRef.current = null;
      return;
    }
    let rows: StpShowRow[];
    let folderKey: string;
    if (settled?.kind === "stp-shows" && settled.rows.length > 0) {
      rows = settled.rows;
      folderKey = `shows:${currentFolderId}`;
    } else if (settled?.kind === "stp-episodes" && settled.show !== undefined) {
      rows = [settled.show];
      folderKey = `show:${currentFolderId}:${settled.show.slug}`;
    } else {
      stpCoverQueueKeyRef.current = null;
      return;
    }
    const key = `${accountEmail}|${folderKey}|${rows.map((row) => row.slug).join(",")}`;
    if (stpCoverQueueKeyRef.current === key) return;
    stpCoverQueueKeyRef.current = key;
    void cacheStpCoversForShows(accountEmail, rows);
  }, [accountEmail, hhpandaGateEnabled, currentFolderId, settled]);

  // Source 3 root/show/server background cover fill, keyed by folder + slug
  // list so a persisted coverPath re-emit does not rewalk the same rows.
  const source3CoverQueueKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!hhpandaGateEnabled) {
      source3CoverQueueKeyRef.current = null;
      return;
    }
    let rows: Source3ShowRow[];
    let folderKey: string;
    if (settled?.kind === "source3-shows" && settled.rows.length > 0) {
      rows = settled.rows;
      folderKey = `shows:${currentFolderId}`;
    } else if (
      (settled?.kind === "source3-servers" ||
        settled?.kind === "source3-episodes") &&
      settled.show !== undefined
    ) {
      rows = [settled.show];
      folderKey = `show:${currentFolderId}:${settled.show.slug}`;
    } else {
      source3CoverQueueKeyRef.current = null;
      return;
    }
    const key = `${accountEmail}|${folderKey}|${rows.map((row) => row.slug).join(",")}`;
    if (source3CoverQueueKeyRef.current === key) return;
    source3CoverQueueKeyRef.current = key;
    void cacheSource3CoversForShows(accountEmail, rows);
  }, [accountEmail, hhpandaGateEnabled, currentFolderId, settled]);

  // Items memo: maps rows to DriveItems; the O(n log n) sort runs below on
  // the same memo so a dbFiles change re-maps + re-sorts once.
  const items = useMemo(() => {
    if (isVirtualRoot) {
      // One folder row per configured root, in the SAME sort order as a real
      // listing (folders-first, then the active sort option). parentId is the
      // virtual sentinel so opening a root pushes the virtual node into the
      // breadcrumb trail (useDriveNavigation).
      const rootItems: DriveItem[] = withHhpandaRoot(
        rootFolders,
        hhpandaGateEnabled,
      ).map((root) => ({
        id: root.id,
        title: root.name,
        isFolder: true,
        parentId: VIRTUAL_ROOT_ID,
        sourceKind: rootSource(root),
        ...(root.capabilities !== undefined
          ? { capabilities: root.capabilities }
          : {}),
        ...(root.resourceKey !== undefined
          ? { resourceKey: root.resourceKey }
          : {}),
      }));
      return sortDriveItems(
        rootItems,
        sortOption,
        SORT_COLLATOR,
        cachedTitle,
        pinnedIds,
      );
    }
    if (isHhpandaRoot) {
      if (settled?.kind !== "hhpanda-shows") return [];
      const showItems = settled.rows.map((row) =>
        hhpandaShowToDriveItem(row, settled.newCounts[row.slug] ?? 0),
      );
      return sortDriveItems(
        showItems,
        sortOption,
        SORT_COLLATOR,
        cachedTitle,
        pinnedIds,
      );
    }
    if (hhpandaShowSlug !== null) {
      if (settled?.kind !== "hhpanda-episodes") return [];
      const showTitle =
        settled.show?.title.trim() || currentFolderName || hhpandaShowSlug;
      return groupHhpandaEpisodeRows(settled.rows).map((display) =>
        hhpandaEpisodeToDriveItem(display, currentFolderId, showTitle),
      );
    }
    if (isStpRoot) {
      if (settled?.kind !== "stp-shows") return [];
      const showItems = settled.rows.map((row) =>
        stpShowToDriveItem(row, settled.newCounts[row.slug] ?? 0),
      );
      return sortDriveItems(
        showItems,
        sortOption,
        SORT_COLLATOR,
        cachedTitle,
        pinnedIds,
      );
    }
    if (stpShowSlug !== null) {
      if (settled?.kind !== "stp-episodes") return [];
      const showTitle =
        settled.show?.title.trim() || currentFolderName || stpShowSlug;
      return groupStpEpisodeRows(settled.rows).map((display) =>
        stpEpisodeToDriveItem(display, currentFolderId, showTitle),
      );
    }
    if (isSource3Root) {
      if (settled?.kind !== "source3-shows") return [];
      const showItems = settled.rows.map((row) => source3ShowToDriveItem(row));
      return sortDriveItems(
        showItems,
        sortOption,
        SORT_COLLATOR,
        cachedTitle,
        pinnedIds,
      );
    }
    if (source3ShowId !== null) {
      if (settled?.kind !== "source3-servers") return [];
      const serverItems = settled.rows.map((row) =>
        source3ServerToDriveItem(row),
      );
      return sortDriveItems(
        serverItems,
        sortOption,
        SORT_COLLATOR,
        cachedTitle,
        pinnedIds,
      );
    }
    if (source3ServerRef !== null) {
      if (settled?.kind !== "source3-episodes") return [];
      const showTitle = settled.show?.title.trim() || undefined;
      return source3EpisodeDisplays(settled.rows).map((display) =>
        source3EpisodeToDriveItem(
          display,
          currentFolderId,
          currentFolderName,
          showTitle,
        ),
      );
    }
    if (isSportsRoot) {
      if (settled?.kind !== "sports-fixtures") return [];
      const visible = visibleSportsFixturesNow(settled.rows);
      return sortSportsFixtures(visible, sportsSort, SORT_COLLATOR).map((row) =>
        sportsFixtureToDriveItem(row),
      );
    }
    if (isTelegramTopic) {
      if (
        topicPeerId === null ||
        topicId === null ||
        settled?.kind !== "telegram-topic"
      ) {
        return [];
      }
      const topicTitle = telegramTopicTitle(topicId, settled.topic?.title);
      const topicItems: DriveItem[] = settled.rows
        .filter((row) => !isTelegramPartFileName(row.fileName))
        .map((row) =>
          telegramTrackToDriveItem(
            row,
            topicPeerId,
            currentFolderId,
            topicTitle,
            telegramUsername,
          ),
        );
      for (const manifest of settled.manifests) {
        topicItems.push(
          telegramManifestToDriveItem(
            manifest,
            currentFolderId,
            topicTitle,
            telegramUsername,
          ),
        );
      }
      return sortDriveItems(
        topicItems,
        sortOption,
        SORT_COLLATOR,
        cachedTitle,
        pinnedIds,
      );
    }
    if (isTelegramRoot) {
      if (telegramPeerId === undefined) return [];
      if (isTelegramForumRoot) {
        if (settled?.kind !== "telegram-forum") return [];
        const topicItems: DriveItem[] = settled.rows.map((topic) => ({
          id: telegramTopicFolderId(telegramPeerId, topic.topicId),
          title: telegramTopicTitle(topic.topicId, topic.title),
          isFolder: true,
          parentId: currentFolderId,
          sourceKind: "telegram",
        }));
        return sortDriveItems(
          topicItems,
          sortOption,
          SORT_COLLATOR,
          cachedTitle,
          pinnedIds,
        );
      }
      if (settled?.kind !== "telegram-flat") return [];
      const telegramItems: DriveItem[] = settled.rows
        .filter((row) => !isTelegramPartFileName(row.fileName))
        .map((row) =>
          telegramTrackToDriveItem(
            row,
            telegramPeerId,
            currentFolderId,
            telegramParentName,
            telegramUsername,
          ),
        );
      for (const manifest of settled.manifests) {
        telegramItems.push(
          telegramManifestToDriveItem(
            manifest,
            currentFolderId,
            telegramParentName,
            telegramUsername,
          ),
        );
      }
      return sortDriveItems(
        telegramItems,
        sortOption,
        SORT_COLLATOR,
        cachedTitle,
        pinnedIds,
      );
    }
    if (!dbFiles) return [];
    const _items: DriveItem[] = dbFiles.map((file) => {
      const title = stripExt(file.name, file.isFolder);
      const resourceKey = normalizeDriveResourceKey(file.resourceKey);
      return {
        id: file.id,
        title,
        isFolder: file.isFolder,
        size: file.size,
        ...(file.createdTime !== undefined
          ? { createdTime: file.createdTime }
          : {}),
        modifiedTime: file.modifiedTime,
        ...(file.md5Checksum !== undefined
          ? { md5Checksum: file.md5Checksum }
          : {}),
        // Same top-level parent contract as the search mapper: here it always
        // equals the listed folder, so navigation treats it as a drill-down.
        parentId: file.parentId,
        ...(file.capabilities !== undefined
          ? { capabilities: file.capabilities }
          : {}),
        ...(resourceKey !== undefined ? { resourceKey } : {}),
        trackInfo: file.isFolder
          ? undefined
          : {
              id: file.id,
              title,
              artist: "",
              streamUrl: "",
              source: driveTrackSource,
              size: file.size,
              // The row already carries the file VERSION, and the Drive listing
              // asked for it. Carrying it onto the Track is what lets the
              // chapter cache invalidate on a re-encode that keeps the size —
              // no second fetch, no second source of truth.
              modifiedTime: file.modifiedTime,
              ...(file.createdTime !== undefined
                ? { createdTime: file.createdTime }
                : {}),
              ...(file.md5Checksum !== undefined
                ? { md5Checksum: file.md5Checksum }
                : {}),
              originalName: file.name,
              ...(resourceKey !== undefined ? { resourceKey } : {}),
              parentId: file.parentId,
              parentName: currentFolderName,
            },
      };
    });

    return sortDriveItems(
      _items,
      sortOption,
      SORT_COLLATOR,
      cachedTitle,
      pinnedIds,
    );
  }, [
    dbFiles,
    settled,
    currentFolderName,
    currentFolderId,
    sortOption,
    isVirtualRoot,
    isTelegramRoot,
    isTelegramForumRoot,
    isTelegramTopic,
    topicPeerId,
    topicId,
    telegramPeerId,
    telegramParentName,
    telegramUsername,
    rootFolders,
    pinnedIds,
    driveTrackSource,
    hhpandaGateEnabled,
    isHhpandaRoot,
    hhpandaShowSlug,
    isStpRoot,
    stpShowSlug,
    isSource3Root,
    source3ShowId,
    source3ServerRef,
    isSportsRoot,
    sportsSort,
  ]);

  return { items, dbFiles, isListingPending };
}

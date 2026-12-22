import { useMemo } from "react";
import type { DriveItem } from "../types";
import type { DriveFile, TelegramTopicRow, TelegramTrackRow } from "../db/db";
import { db } from "../db/db";
import { useLiveQuery } from "dexie-react-hooks";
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
  const currentRoot = rootFolders.find((root) => root.id === currentFolderId);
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
        topic: TelegramTopicRow | undefined;
      };
  const expectedKind: ListingResult["kind"] =
    !currentFolderId || currentFolderId === VIRTUAL_ROOT_ID
      ? "idle"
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
    if (isTelegramTopic && topicPeerId !== null && topicId !== null) {
      const [rows, topic] = await Promise.all([
        listTelegramTopicTracks(accountEmail, topicPeerId, topicId),
        getTelegramTopic(accountEmail, topicPeerId, topicId),
      ]);
      return {
        email: accountEmail,
        folderId: currentFolderId,
        kind: "telegram-topic",
        rows,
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
      const rows = await listTelegramTracks(accountEmail, telegramPeerId);
      return {
        email: accountEmail,
        folderId: currentFolderId,
        kind: "telegram-flat",
        rows,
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
  const isListingPending = !isVirtualRoot && settled === undefined;

  // Items memo: maps rows to DriveItems; the O(n log n) sort runs below on
  // the same memo so a dbFiles change re-maps + re-sorts once.
  const items = useMemo(() => {
    if (isVirtualRoot) {
      // One folder row per configured root, in the SAME sort order as a real
      // listing (folders-first, then the active sort option). parentId is the
      // virtual sentinel so opening a root pushes the virtual node into the
      // breadcrumb trail (useDriveNavigation).
      const rootItems: DriveItem[] = rootFolders.map((root) => ({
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
    if (isTelegramTopic) {
      if (
        topicPeerId === null ||
        topicId === null ||
        settled?.kind !== "telegram-topic"
      ) {
        return [];
      }
      const topicTitle = telegramTopicTitle(topicId, settled.topic?.title);
      const topicItems = settled.rows.map((row) =>
        telegramTrackToDriveItem(
          row,
          topicPeerId,
          currentFolderId,
          topicTitle,
          telegramUsername,
        ),
      );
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
      const telegramItems = settled.rows.map((row) =>
        telegramTrackToDriveItem(
          row,
          telegramPeerId,
          currentFolderId,
          telegramParentName,
          telegramUsername,
        ),
      );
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
  ]);

  return { items, dbFiles, isListingPending };
}

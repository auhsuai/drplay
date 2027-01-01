import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { db } from "../db/db";
import { classifyDriveError } from "../utils/driveApi";
import {
  ROOT_FOLDER_ID,
  MY_DRIVE_TAB,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
  type TabKey,
} from "../utils/driveConstants";
import { captureError } from "../utils/errorLog";
import { getFileName, getFileParents } from "../utils/driveFiles";
import { ROOT_FOLDER_KEY } from "../utils/storageKeys";
import { getActiveAccountId } from "../utils/activeAccount";
import { readScopedValue } from "../utils/accountScopedStorage";
import { useDriveStore } from "../store/driveStore";
import {
  buildLocateReturnContext,
  setLocateReturnContext,
} from "../utils/locateReturn";
import { parseTelegramTrackId } from "../utils/telegram";
import {
  parseTelegramTopicFolderId,
  telegramTopicFolderId,
  telegramTopicTitle,
} from "../utils/telegramTrackMapping";
import { isHhpandaGateEnabled } from "../utils/hhpandaGate";
import { isSportsSyntheticId } from "../utils/sportsRoot";
import { showInfoToast } from "../utils/simpleToast";
import {
  HHPANDA_ROOT_ID,
  HHPANDA_ROOT_NAME,
  hhpandaShowFolderId,
  isHhpandaSyntheticId,
  parseHhpandaEpisodeId,
  parseHhpandaShowFolderId,
} from "../utils/hhpandaRoot";
import {
  isStpSyntheticId,
  parseStpEpisodeId,
  parseStpShowFolderId,
  STP_ROOT_ID,
  STP_ROOT_NAME,
  stpShowFolderId,
} from "../utils/sieutamphimRoot";
import {
  isSource3SyntheticId,
  parseSource3EpisodeId,
  parseSource3ServerFolderId,
  parseSource3ShowFolderId,
  SOURCE3_ROOT_ID,
  SOURCE3_ROOT_NAME,
  source3ServerFolderId,
  source3ShowFolderId,
} from "../utils/source3Root";

function positiveTopicId(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value > 0
    ? value
    : null;
}

interface TelegramLocateTables {
  telegramTracks?: {
    get: (
      key: [string, string, number],
    ) => Promise<{ topicId?: number | null | undefined } | undefined>;
  };
  telegramTopics?: {
    get: (
      key: [string, string, number],
    ) => Promise<{ title?: string | null | undefined } | undefined>;
  };
}

async function readTelegramTrackTopicId(
  accountId: string,
  peerId: string,
  messageId: number,
): Promise<number | null> {
  const table = (db as unknown as TelegramLocateTables).telegramTracks;
  if (table === undefined) return null;
  const row = await table.get([accountId, peerId, messageId]);
  return positiveTopicId(row?.topicId);
}

async function readTelegramTopicTitle(
  accountId: string,
  peerId: string,
  topicId: number,
): Promise<string> {
  const table = (db as unknown as TelegramLocateTables).telegramTopics;
  if (table === undefined) return telegramTopicTitle(topicId, null);
  const row = await table.get([accountId, peerId, topicId]);
  return telegramTopicTitle(topicId, row?.title);
}

interface HhpandaLocateTables {
  hhpandaShows?: {
    get: (
      key: [string, string],
    ) => Promise<{ title?: string | null | undefined } | undefined>;
  };
}

async function readHhpandaShowTitle(
  accountId: string,
  slug: string,
): Promise<string | null> {
  const table = (db as unknown as HhpandaLocateTables).hhpandaShows;
  if (table === undefined) return null;
  const row = await table.get([accountId, slug]);
  const title = typeof row?.title === "string" ? row.title.trim() : "";
  return title === "" ? null : title;
}

async function readStpShowTitle(
  accountId: string,
  slug: string,
): Promise<string | null> {
  const table = (
    db as unknown as {
      stpShows?: HhpandaLocateTables["hhpandaShows"];
    }
  ).stpShows;
  if (table === undefined) return null;
  const row = await table.get([accountId, slug]);
  const title = typeof row?.title === "string" ? row.title.trim() : "";
  return title === "" ? null : title;
}

async function readSource3ShowTitle(
  accountId: string,
  slug: string,
): Promise<string | null> {
  const table = (
    db as unknown as {
      source3Shows?: HhpandaLocateTables["hhpandaShows"];
    }
  ).source3Shows;
  if (table === undefined) return null;
  const row = await table.get([accountId, slug]);
  const title = typeof row?.title === "string" ? row.title.trim() : "";
  return title === "" ? null : title;
}

interface Source3EpisodeLocateRow {
  serverKey?: string | null | undefined;
  choices?: Array<{ id?: string | null | undefined }> | undefined;
}

interface Source3EpisodeLocateTable {
  where: (index: string) => {
    equals: (value: unknown) => {
      toArray: () => Promise<Source3EpisodeLocateRow[]>;
    };
  };
}

async function readSource3EpisodeServerKey(
  accountId: string,
  showId: string,
  episodeId: string,
): Promise<string | null> {
  const table = (
    db as unknown as {
      source3Episodes?: Source3EpisodeLocateTable;
    }
  ).source3Episodes;
  if (table === undefined) return null;
  const rows = await table
    .where("[accountId+showSlug]")
    .equals([accountId, showId])
    .toArray();
  for (const row of rows) {
    const serverKey = typeof row.serverKey === "string" ? row.serverKey : "";
    if (serverKey === "") continue;
    if (row.choices?.some((choice) => choice.id === episodeId) === true) {
      return serverKey;
    }
  }
  return null;
}

const HISTORY_LIMIT = 20;
const DRIVE_ID_PREFIX = "drive_";
const EVENT_LOCATE_FILE = "locate-file";

// A failed root read never crashes the locate flow; readScopedValue logs the
// failure via captureError and falls back to the Drive root.
function readStoredRootFolder(): string | null {
  return readScopedValue(
    ROOT_FOLDER_KEY,
    getActiveAccountId(),
    "locate-root-read",
    "useLocateFile",
  );
}

export function useLocateFile(
  accessToken: string | null,
  currentFolderId: string,
  setCurrentFolderId: (id: string) => void,
  setCurrentFolderName: (name: string) => void,
  setFolderHistory: (history: { id: string; name: string }[]) => void,
  setActiveTab: (tab: TabKey) => void,
  setIsLoadingTracks: (loading: boolean) => void,
  activeTab: TabKey = MY_DRIVE_TAB,
) {
  const { t } = useTranslation();
  const [highlightedFileId, setHighlightedFileId] = useState<{
    id: string;
    ts: number;
    folderId: string;
  } | null>(null);
  const locateInFlightRef = useRef(false);
  // Read through a ref so capture uses the tab the user launched locate from,
  // even if the locate itself switches to My Drive before it succeeds.
  const activeTabRef = useRef<TabKey>(activeTab);
  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);
  // The locate highlight stays live until the list reports the row landed
  // (then it clears after its post-landing duration or on row-wait timeout).
  const clearHighlightedFile = useCallback(() => {
    setHighlightedFileId(null);
  }, []);

  useEffect(() => {
    let mounted = true;
    const stillMounted = () => mounted;
    // F5: one controller per effect run — cleanup aborts it so an in-flight
    // locate chain (up to ~42 sequential Drive fetches) cannot outlive the
    // listener that started it.
    const abortController = new AbortController();
    const { signal } = abortController;
    // Intentional cancel (unmount / deps change): mirror driveHttp's
    // caller-abort guard — exit fast and quiet instead of logging a failure.
    const isCallerAborted = (err: unknown): boolean =>
      signal.aborted ||
      (err instanceof DOMException && err.name === "AbortError");
    const handleLocateFile = async (ev: Event) => {
      if (locateInFlightRef.current) return;
      // Duck-typed event payload: locate-file is dispatched internally with
      // { fileId }, but a corrupt/malformed event must not crash the listener.
      const detail = (
        ev as CustomEvent<{
          fileId?: unknown;
          parentId?: unknown;
          parentName?: unknown;
          topicId?: unknown;
        } | null>
      ).detail;
      const rawFileId = detail?.fileId;
      if (typeof rawFileId !== "string" || !rawFileId) return;
      let fileId: string = rawFileId;

      if (fileId.startsWith(DRIVE_ID_PREFIX)) {
        fileId = fileId.replace(DRIVE_ID_PREFIX, "");
      }
      // Sports owns no Drive folder to locate into: ignore its synthetic ids
      // silently by design (the menu entry is hidden at the call sites too).
      if (isSportsSyntheticId(fileId)) return;

      // Snapshot the source context now (active tab / folder / history / live
      // My Drive view) but commit it only when this locate actually navigates
      // or highlights — early returns and failures must not leave a stale
      // context behind, and the locate may switch tabs before it finishes.
      const storeState = useDriveStore.getState();
      const locateOrigin = buildLocateReturnContext({
        activeTab: activeTabRef.current,
        currentFolderId,
        currentFolderName: storeState.currentFolderName,
        folderHistory: storeState.folderHistory,
        sortOption: storeState.sortOption,
      });
      const commitLocateOrigin = () => {
        setLocateReturnContext(locateOrigin);
      };

      // HHPanda ids are synthetic: never send them to Drive from locate.
      // They resolve inside the virtual HHPanda tree instead.
      if (isHhpandaSyntheticId(fileId)) {
        if (!isHhpandaGateEnabled()) return;
        if (isSource3SyntheticId(fileId)) {
          const episode = parseSource3EpisodeId(fileId);
          const server = parseSource3ServerFolderId(fileId);
          const show = parseSource3ShowFolderId(fileId);
          const showId = episode?.showId ?? server?.showId ?? show;
          if (showId === null) return;
          const { rootFolders } = useDriveStore.getState();
          const rootName =
            rootFolders.find(
              (entry) =>
                entry.id === SOURCE3_ROOT_ID || entry.source === "source3",
            )?.name ?? SOURCE3_ROOT_NAME;
          const rootHistory: { id: string; name: string }[] =
            rootFolders.length > 1
              ? [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }]
              : [];

          if (show !== null) {
            // Show folder locate stays at the Rophim root.
            commitLocateOrigin();
            if (currentFolderId !== SOURCE3_ROOT_ID) {
              setFolderHistory(rootHistory);
              setCurrentFolderId(SOURCE3_ROOT_ID);
              setCurrentFolderName(rootName);
            }
            setActiveTab(MY_DRIVE_TAB);
            setHighlightedFileId({
              id: fileId,
              ts: Date.now(),
              folderId: SOURCE3_ROOT_ID,
            });
            return;
          }

          const showFolderId = source3ShowFolderId(showId);
          let showTitle: string | null = null;
          try {
            showTitle = await readSource3ShowTitle(
              getActiveAccountId(),
              showId,
            );
          } catch (e: unknown) {
            void captureError({
              level: "warn",
              source: "useLocateFile",
              message: `Video source 3 show title lookup failed: ${
                e instanceof Error ? e.name : typeof e
              }`,
            });
          }
          if (!stillMounted()) return;
          const resolvedShowTitle = showTitle ?? showId;

          if (server !== null) {
            // Server folder locate stays on the show folder.
            commitLocateOrigin();
            if (currentFolderId !== showFolderId) {
              setFolderHistory([
                ...rootHistory,
                { id: SOURCE3_ROOT_ID, name: rootName },
              ]);
              setCurrentFolderId(showFolderId);
              setCurrentFolderName(resolvedShowTitle);
            }
            setActiveTab(MY_DRIVE_TAB);
            setHighlightedFileId({
              id: fileId,
              ts: Date.now(),
              folderId: showFolderId,
            });
            return;
          }

          let serverFolderId: string | null = null;
          if (typeof detail.parentId === "string") {
            const parentServer = parseSource3ServerFolderId(detail.parentId);
            if (parentServer !== null && parentServer.showId === showId) {
              serverFolderId = detail.parentId;
            }
          }
          if (serverFolderId === null && episode !== null) {
            try {
              const serverKey = await readSource3EpisodeServerKey(
                getActiveAccountId(),
                showId,
                episode.episodeId,
              );
              if (serverKey !== null) {
                serverFolderId = source3ServerFolderId(showId, serverKey);
              }
            } catch (e: unknown) {
              void captureError({
                level: "warn",
                source: "useLocateFile",
                message: `Video source 3 episode server lookup failed: ${
                  e instanceof Error ? e.name : typeof e
                }`,
              });
            }
          }
          if (!stillMounted()) return;

          if (serverFolderId === null) {
            commitLocateOrigin();
            if (currentFolderId !== showFolderId) {
              setFolderHistory([
                ...rootHistory,
                { id: SOURCE3_ROOT_ID, name: rootName },
              ]);
              setCurrentFolderId(showFolderId);
              setCurrentFolderName(resolvedShowTitle);
            }
            setActiveTab(MY_DRIVE_TAB);
            setHighlightedFileId({
              id: fileId,
              ts: Date.now(),
              folderId: showFolderId,
            });
            showInfoToast(t("source3.locate_server_missing"));
            return;
          }

          const serverTitle =
            typeof detail.parentName === "string" &&
            detail.parentName.trim() !== ""
              ? detail.parentName.trim()
              : resolvedShowTitle;
          commitLocateOrigin();
          if (currentFolderId !== serverFolderId) {
            setFolderHistory([
              ...rootHistory,
              { id: SOURCE3_ROOT_ID, name: rootName },
              { id: showFolderId, name: resolvedShowTitle },
            ]);
            setCurrentFolderId(serverFolderId);
            setCurrentFolderName(serverTitle);
          }
          setActiveTab(MY_DRIVE_TAB);
          setHighlightedFileId({
            id: fileId,
            ts: Date.now(),
            folderId: serverFolderId,
          });
          return;
        }
        if (isStpSyntheticId(fileId)) {
          const stpEpisode = parseStpEpisodeId(fileId);
          if (stpEpisode !== null) {
            const showFolderId = stpShowFolderId(stpEpisode.slug);
            let showTitle =
              typeof detail.parentName === "string" &&
              detail.parentName.trim() !== ""
                ? detail.parentName.trim()
                : null;
            if (showTitle === null) {
              try {
                showTitle = await readStpShowTitle(
                  getActiveAccountId(),
                  stpEpisode.slug,
                );
              } catch (e: unknown) {
                void captureError({
                  level: "warn",
                  source: "useLocateFile",
                  message: `SieutamPhim show title lookup failed: ${
                    e instanceof Error ? e.name : typeof e
                  }`,
                });
              }
            }
            if (!stillMounted()) return;
            commitLocateOrigin();
            if (currentFolderId !== showFolderId) {
              const { rootFolders } = useDriveStore.getState();
              const rootName =
                rootFolders.find(
                  (entry) =>
                    entry.id === STP_ROOT_ID || entry.source === "sieutamphim",
                )?.name ?? STP_ROOT_NAME;
              setFolderHistory(
                rootFolders.length > 1
                  ? [
                      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
                      { id: STP_ROOT_ID, name: rootName },
                    ]
                  : [{ id: STP_ROOT_ID, name: rootName }],
              );
              setCurrentFolderId(showFolderId);
              setCurrentFolderName(showTitle ?? stpEpisode.slug);
            }
            setActiveTab(MY_DRIVE_TAB);
            setHighlightedFileId({
              id: fileId,
              ts: Date.now(),
              folderId: showFolderId,
            });
            return;
          }
          if (parseStpShowFolderId(fileId) !== null) {
            commitLocateOrigin();
            if (currentFolderId !== STP_ROOT_ID) {
              const { rootFolders } = useDriveStore.getState();
              const rootName =
                rootFolders.find(
                  (entry) =>
                    entry.id === STP_ROOT_ID || entry.source === "sieutamphim",
                )?.name ?? STP_ROOT_NAME;
              setFolderHistory(
                rootFolders.length > 1
                  ? [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }]
                  : [],
              );
              setCurrentFolderId(STP_ROOT_ID);
              setCurrentFolderName(rootName);
            }
            setActiveTab(MY_DRIVE_TAB);
            setHighlightedFileId({
              id: fileId,
              ts: Date.now(),
              folderId: STP_ROOT_ID,
            });
            return;
          }
          return;
        }
        const episode = parseHhpandaEpisodeId(fileId);
        if (episode !== null) {
          const showFolderId = hhpandaShowFolderId(episode.slug);
          let showTitle =
            typeof detail.parentName === "string" &&
            detail.parentName.trim() !== ""
              ? detail.parentName.trim()
              : null;
          if (showTitle === null) {
            try {
              showTitle = await readHhpandaShowTitle(
                getActiveAccountId(),
                episode.slug,
              );
            } catch (e: unknown) {
              void captureError({
                level: "warn",
                source: "useLocateFile",
                message: `video-source-1 show title lookup failed: ${
                  e instanceof Error ? e.name : typeof e
                }`,
              });
            }
          }
          if (!stillMounted()) return;
          commitLocateOrigin();
          if (currentFolderId !== showFolderId) {
            const { rootFolders } = useDriveStore.getState();
            const rootName =
              rootFolders.find(
                (entry) =>
                  entry.id === HHPANDA_ROOT_ID || entry.source === "hhpanda",
              )?.name ?? HHPANDA_ROOT_NAME;
            setFolderHistory(
              rootFolders.length > 1
                ? [
                    { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
                    { id: HHPANDA_ROOT_ID, name: rootName },
                  ]
                : [{ id: HHPANDA_ROOT_ID, name: rootName }],
            );
            setCurrentFolderId(showFolderId);
            setCurrentFolderName(showTitle ?? episode.slug);
          }
          setActiveTab(MY_DRIVE_TAB);
          setHighlightedFileId({
            id: fileId,
            ts: Date.now(),
            folderId: showFolderId,
          });
          return;
        }
        if (parseHhpandaShowFolderId(fileId) !== null) {
          commitLocateOrigin();
          if (currentFolderId !== HHPANDA_ROOT_ID) {
            const { rootFolders } = useDriveStore.getState();
            const rootName =
              rootFolders.find(
                (entry) =>
                  entry.id === HHPANDA_ROOT_ID || entry.source === "hhpanda",
              )?.name ?? HHPANDA_ROOT_NAME;
            setFolderHistory(
              rootFolders.length > 1
                ? [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }]
                : [],
            );
            setCurrentFolderId(HHPANDA_ROOT_ID);
            setCurrentFolderName(rootName);
          }
          setActiveTab(MY_DRIVE_TAB);
          setHighlightedFileId({
            id: fileId,
            ts: Date.now(),
            folderId: HHPANDA_ROOT_ID,
          });
          return;
        }
        return;
      }

      const telegramTarget = parseTelegramTrackId(fileId);
      if (telegramTarget !== null) {
        const { rootFolders } = useDriveStore.getState();
        const detailParentId =
          typeof detail.parentId === "string" ? detail.parentId : "";
        const detailTopicRef = parseTelegramTopicFolderId(detailParentId);
        const root =
          rootFolders.find(
            (entry) =>
              entry.source === "telegram" &&
              entry.telegramPeerId === telegramTarget.peerId,
          ) ??
          (detailParentId !== ""
            ? rootFolders.find((entry) => entry.id === detailParentId)
            : undefined) ??
          rootFolders.find(
            (entry) => entry.id === `telegram-${telegramTarget.peerId}`,
          );
        if (!root) return;
        const isMultiRoot = rootFolders.length > 1;

        let resolvedTopicId: number | null = null;
        if (root.telegramForum === true) {
          if (
            detailTopicRef !== null &&
            detailTopicRef.peerId === telegramTarget.peerId
          ) {
            resolvedTopicId = detailTopicRef.topicId;
          } else {
            const eventTopicId = positiveTopicId(detail.topicId);
            if (eventTopicId !== null) {
              resolvedTopicId = eventTopicId;
            } else {
              try {
                resolvedTopicId = await readTelegramTrackTopicId(
                  getActiveAccountId(),
                  telegramTarget.peerId,
                  telegramTarget.messageId,
                );
              } catch (e: unknown) {
                void captureError({
                  level: "warn",
                  source: "useLocateFile",
                  message: `Telegram track topic lookup failed: ${
                    e instanceof Error ? e.name : typeof e
                  }`,
                });
              }
            }
          }
        }

        if (resolvedTopicId !== null) {
          let topicTitle = telegramTopicTitle(resolvedTopicId, null);
          try {
            topicTitle = await readTelegramTopicTitle(
              getActiveAccountId(),
              telegramTarget.peerId,
              resolvedTopicId,
            );
          } catch (e: unknown) {
            void captureError({
              level: "warn",
              source: "useLocateFile",
              message: `Telegram topic title lookup failed: ${
                e instanceof Error ? e.name : typeof e
              }`,
            });
          }
          const targetFolderId = telegramTopicFolderId(
            telegramTarget.peerId,
            resolvedTopicId,
          );
          commitLocateOrigin();
          if (currentFolderId !== targetFolderId) {
            const history = isMultiRoot
              ? [
                  { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
                  { id: root.id, name: root.name },
                ]
              : [{ id: root.id, name: root.name }];
            setFolderHistory(history);
            setCurrentFolderId(targetFolderId);
            setCurrentFolderName(topicTitle);
          }
          setActiveTab(MY_DRIVE_TAB);
          setHighlightedFileId({
            id: fileId,
            ts: Date.now(),
            folderId: targetFolderId,
          });
          return;
        }

        commitLocateOrigin();
        if (currentFolderId !== root.id) {
          setFolderHistory(
            isMultiRoot
              ? [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }]
              : [],
          );
          setCurrentFolderId(root.id);
          setCurrentFolderName(root.name);
        }
        setActiveTab(MY_DRIVE_TAB);
        setHighlightedFileId({
          id: fileId,
          ts: Date.now(),
          folderId: root.id,
        });
        return;
      }

      if (!accessToken) return;

      const rebuildHistory = async (
        targetFolderId: string,
      ): Promise<{ id: string; name: string }[]> => {
        const { rootFolders } = useDriveStore.getState();
        const isMultiRoot = rootFolders.length > 1;
        const targetRoot = rootFolders.find(
          (root) => root.id === targetFolderId,
        );
        if (targetRoot) {
          return isMultiRoot
            ? [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }]
            : [];
        }

        const rootRaw = readStoredRootFolder();
        const rootId = rootRaw || ROOT_FOLDER_ID;

        let current = targetFolderId;
        const newHistory: { id: string; name: string }[] = [];
        let limit = HISTORY_LIMIT;

        while (current !== rootId && current !== ROOT_FOLDER_ID && limit > 0) {
          limit--;

          let pId: string | undefined;
          // Compound PK (schema v10): [userEmail, id].
          const folderInfo = await db.files.get([
            getActiveAccountId(),
            current,
          ]);

          if (!folderInfo || !folderInfo.parentId) {
            try {
              const parents = await getFileParents(
                accessToken,
                current,
                signal,
              );
              pId = parents?.[0];
            } catch (e: unknown) {
              if (isCallerAborted(e)) throw e;
              void captureError({
                level: "warn",
                source: "useLocateFile",
                message: `Failed to get parents via API: ${classifyDriveError(e)}`,
              });
            }
            if (!pId) break;
          } else {
            pId = folderInfo.parentId;
          }

          if (isMultiRoot) {
            // Any configured root ends the walk with its REAL name; the
            // virtual node sits above it. Checked before the legacy primary
            // boundary so the primary is not mislabelled "My Drive".
            const parentRoot = rootFolders.find((root) => root.id === pId);
            if (parentRoot) {
              newHistory.unshift({ id: parentRoot.id, name: parentRoot.name });
              newHistory.unshift({
                id: VIRTUAL_ROOT_ID,
                name: VIRTUAL_ROOT_NAME,
              });
              break;
            }
          }

          if (pId === rootId || pId === ROOT_FOLDER_ID) {
            newHistory.unshift({ id: pId, name: MY_DRIVE_TAB });
            break;
          }

          const parentInfo = await db.files.get([getActiveAccountId(), pId]);
          if (!parentInfo) {
            try {
              const parentName = await getFileName(accessToken, pId, signal);
              newHistory.unshift({
                id: pId,
                name: parentName ?? t("drive.unknown_folder"),
              });
            } catch (e: unknown) {
              if (isCallerAborted(e)) throw e;
              void captureError({
                level: "warn",
                source: "useLocateFile",
                message: `Parent name fetch failed: ${classifyDriveError(e)}`,
              });
              newHistory.unshift({
                id: pId,
                name: t("drive.unknown_folder"),
              });
            }
          } else {
            newHistory.unshift({ id: parentInfo.id, name: parentInfo.name });
          }
          current = pId;
        }
        return newHistory;
      };

      locateInFlightRef.current = true;
      setIsLoadingTracks(true);
      setActiveTab(MY_DRIVE_TAB);

      try {
        let parentId: string | null = null;
        let folderName = t("drive.unknown_folder");

        try {
          const parents = await getFileParents(accessToken, fileId, signal);
          if (!stillMounted()) return;
          const first = parents?.[0];
          if (first !== undefined) parentId = first;
        } catch (e: unknown) {
          if (isCallerAborted(e)) throw e;
          void captureError({
            level: "warn",
            source: "useLocateFile",
            message: `Locate parent API failed: ${classifyDriveError(e)}`,
          });
        }

        if (!parentId) {
          const fileInfo = await db.files.get([getActiveAccountId(), fileId]);
          if (!mounted) return;
          if (fileInfo && fileInfo.parentId) {
            parentId = fileInfo.parentId;
          }
        }

        if (!parentId) throw new Error("Could not determine parent folder");

        const rootRaw = readStoredRootFolder();
        const rootId = rootRaw || ROOT_FOLDER_ID;
        // Multi-root: a file sitting directly in a configured root shows that
        // root's real name (not the legacy "My Drive" label). Single-root and
        // out-of-root files keep the legacy boundary behavior.
        const { rootFolders } = useDriveStore.getState();
        const isMultiRoot = rootFolders.length > 1;
        const parentRoot = isMultiRoot
          ? rootFolders.find((root) => root.id === parentId)
          : undefined;

        if (parentRoot) {
          folderName = parentRoot.name;
        } else if (parentId === rootId || parentId === ROOT_FOLDER_ID) {
          folderName = MY_DRIVE_TAB;
        } else {
          const parentInfo = await db.files.get([
            getActiveAccountId(),
            parentId,
          ]);
          if (!mounted) return;
          if (parentInfo) {
            folderName = parentInfo.name;
          } else {
            // F4: a cosmetic name lookup must not kill the whole locate —
            // mirror rebuildHistory's degrade contract (warn + unknown_folder
            // fallback), so navigation still completes.
            try {
              const fetchedName = await getFileName(
                accessToken,
                parentId,
                signal,
              );
              if (!stillMounted()) return;
              if (fetchedName !== null) folderName = fetchedName;
            } catch (e: unknown) {
              if (isCallerAborted(e)) throw e;
              void captureError({
                level: "warn",
                source: "useLocateFile",
                message: `Parent name fetch failed: ${classifyDriveError(e)}`,
              });
            }
          }
        }

        if (parentId === currentFolderId) {
          commitLocateOrigin();
          setHighlightedFileId({
            id: fileId,
            ts: Date.now(),
            folderId: parentId,
          });
          return;
        }

        const newHistory = await rebuildHistory(parentId);
        if (!stillMounted()) return;

        commitLocateOrigin();
        setFolderHistory(newHistory);
        setCurrentFolderId(parentId);
        setCurrentFolderName(folderName);
        setHighlightedFileId({
          id: fileId,
          ts: Date.now(),
          folderId: parentId,
        });
      } catch (err: unknown) {
        if (isCallerAborted(err)) return;
        void captureError({
          level: "error",
          source: "useLocateFile",
          message: `Locate file failed: ${classifyDriveError(err)}`,
        });
      } finally {
        locateInFlightRef.current = false;
        if (mounted) setIsLoadingTracks(false);
      }
    };

    const handleLocateListener = (ev: Event) => {
      void handleLocateFile(ev);
    };

    window.addEventListener(EVENT_LOCATE_FILE, handleLocateListener);
    return () => {
      mounted = false;
      abortController.abort();
      window.removeEventListener(EVENT_LOCATE_FILE, handleLocateListener);
    };
  }, [
    accessToken,
    currentFolderId,
    setActiveTab,
    setCurrentFolderId,
    setCurrentFolderName,
    setFolderHistory,
    setIsLoadingTracks,
    t,
  ]);

  return { highlightedFileId, clearHighlightedFile };
}

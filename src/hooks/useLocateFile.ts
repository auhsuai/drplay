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
import { showErrorToast, showInfoToast } from "../utils/simpleToast";
import {
  readDisplayFilterQuery,
  writeDisplayFilterQuery,
} from "../utils/displayFilter";
import {
  isCanonicalSource3EpisodeId,
  isCanonicalSource3ShowId,
  isLegacyFallbackId,
} from "../utils/sourceIds";
import {
  HHPANDA_ROOT_ID,
  HHPANDA_ROOT_NAME,
  hhpandaEpisodeId,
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
  stpEpisodeId,
  stpShowFolderId,
} from "../utils/sieutamphimRoot";
import {
  isSource3SyntheticId,
  parseSource3EpisodeId,
  parseSource3ServerFolderId,
  parseSource3ShowFolderId,
  SOURCE3_ROOT_ID,
  SOURCE3_ROOT_NAME,
  source3EpisodeId,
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

interface Source3ChoiceLocateRow {
  id?: string | null | undefined;
  playable?: boolean | undefined;
  serverKey?: string | null | undefined;
}

interface Source3EpisodeLocateRow {
  serverKey?: string | null | undefined;
  epKey?: string | null | undefined;
  choices?: Source3ChoiceLocateRow[] | undefined;
}

interface EpisodeListTable<T> {
  where: (index: string) => {
    equals: (value: unknown) => {
      toArray: () => Promise<T[]>;
    };
  };
}

async function readShowEpisodeRows<T>(
  table: EpisodeListTable<T> | undefined,
  accountId: string,
  showId: string,
): Promise<T[] | null> {
  if (table === undefined) return null;
  return table
    .where("[accountId+showSlug]")
    .equals([accountId, showId])
    .toArray();
}

async function readSource3EpisodeRows(
  accountId: string,
  showId: string,
): Promise<Source3EpisodeLocateRow[] | null> {
  const table = (
    db as unknown as {
      source3Episodes?: EpisodeListTable<Source3EpisodeLocateRow>;
    }
  ).source3Episodes;
  return readShowEpisodeRows(table, accountId, showId);
}

async function readHhpandaEpisodeRows(
  accountId: string,
  showId: string,
): Promise<Array<{ ep?: string | null | undefined }> | null> {
  const table = (
    db as unknown as {
      hhpandaEpisodes?: EpisodeListTable<{
        ep?: string | null | undefined;
      }>;
    }
  ).hhpandaEpisodes;
  return readShowEpisodeRows(table, accountId, showId);
}

async function readStpEpisodeRows(
  accountId: string,
  showId: string,
): Promise<Array<{ ep?: string | null | undefined }> | null> {
  const table = (
    db as unknown as {
      stpEpisodes?: EpisodeListTable<{ ep?: string | null | undefined }>;
    }
  ).stpEpisodes;
  return readShowEpisodeRows(table, accountId, showId);
}

function episodeNumberKey(ep: string): string | null {
  const match = /\d+/.exec(ep);
  if (match === null) return null;
  const value = Number(match[0]);
  return Number.isFinite(value) ? String(value) : null;
}

function matchEpisodeRow(
  requestedEp: string,
  rows: ReadonlyArray<{ ep?: string | null | undefined }>,
): string | null {
  for (const row of rows) {
    if (typeof row.ep === "string" && row.ep === requestedEp) return row.ep;
  }
  const requestedNumber = episodeNumberKey(requestedEp);
  if (requestedNumber === null) return null;
  for (const row of rows) {
    if (
      typeof row.ep === "string" &&
      episodeNumberKey(row.ep) === requestedNumber
    ) {
      return row.ep;
    }
  }
  return null;
}

interface Source3LocateRef {
  showId: string;
  choiceId: string | null;
  epKey: string | null;
  legacyChoiceId: string | null;
}

function parseSource3LocateRef(fileId: string): Source3LocateRef | null {
  const canonical = parseSource3EpisodeId(fileId);
  if (canonical !== null) {
    return {
      showId: canonical.showId,
      choiceId: canonical.episodeId,
      epKey: null,
      legacyChoiceId: null,
    };
  }
  if (!fileId.startsWith("source3:")) return null;
  const rest = fileId.slice("source3:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const showId = rest.slice(0, sep);
  const tail = rest.slice(sep + 1);
  if (!isCanonicalSource3ShowId(showId) || tail === "") return null;
  if (isLegacyFallbackId(tail)) {
    return { showId, choiceId: null, epKey: null, legacyChoiceId: tail };
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tail)) return null;
  return { showId, choiceId: null, epKey: tail, legacyChoiceId: null };
}

function matchSource3Choice(
  rows: readonly Source3EpisodeLocateRow[],
  ref: Source3LocateRef,
  preferredServerKey: string | null,
): { choiceId: string; serverKey: string } | null {
  if (ref.choiceId !== null) {
    for (const row of rows) {
      const serverKey = typeof row.serverKey === "string" ? row.serverKey : "";
      if (serverKey === "") continue;
      if (row.choices?.some((choice) => choice.id === ref.choiceId) === true) {
        return { choiceId: ref.choiceId, serverKey };
      }
    }
    return null;
  }
  if (ref.legacyChoiceId !== null) {
    for (const row of rows) {
      const serverKey = typeof row.serverKey === "string" ? row.serverKey : "";
      if (serverKey === "") continue;
      if (
        row.choices?.some((choice) => choice.id === ref.legacyChoiceId) === true
      ) {
        return { choiceId: ref.legacyChoiceId, serverKey };
      }
    }
    return null;
  }
  if (ref.epKey === null) return null;
  const requestedNumber = episodeNumberKey(ref.epKey);
  const orderedRows =
    preferredServerKey === null
      ? rows
      : [
          ...rows.filter((row) => row.serverKey === preferredServerKey),
          ...rows.filter((row) => row.serverKey !== preferredServerKey),
        ];
  for (const row of orderedRows) {
    const epKey = typeof row.epKey === "string" ? row.epKey : "";
    if (epKey === "") continue;
    const matches =
      epKey === ref.epKey ||
      (requestedNumber !== null && episodeNumberKey(epKey) === requestedNumber);
    if (!matches) continue;
    const serverKey = typeof row.serverKey === "string" ? row.serverKey : "";
    if (serverKey === "") continue;
    const choice = row.choices?.find(
      (entry) =>
        entry.playable !== false &&
        typeof entry.id === "string" &&
        isCanonicalSource3EpisodeId(entry.id) &&
        (entry.serverKey === undefined ||
          entry.serverKey === null ||
          entry.serverKey === serverKey),
    );
    if (choice?.id !== undefined && choice.id !== null) {
      return { choiceId: choice.id, serverKey };
    }
  }
  return null;
}

function relaxDisplayFilterForLocate(): void {
  if (readDisplayFilterQuery() === "") return;
  writeDisplayFilterQuery("");
}

function readTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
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
  const locateSeqRef = useRef(0);
  const lastHighlightTsRef = useRef(0);
  const unmountedRef = useRef(false);
  const activeLocateControllerRef = useRef<AbortController | null>(null);
  const nextHighlightTs = useCallback((): number => {
    const now = Date.now();
    const next =
      now > lastHighlightTsRef.current ? now : lastHighlightTsRef.current + 1;
    lastHighlightTsRef.current = next;
    return next;
  }, []);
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
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      activeLocateControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    let mounted = true;
    let activeRequest: {
      id: number;
      controller: AbortController;
      committed: boolean;
    } | null = null;
    const handleLocateFile = async (ev: Event) => {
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
      if (typeof rawFileId !== "string" || !rawFileId) {
        showErrorToast(t("locate.invalid_id"));
        return;
      }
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

      const requestId = ++locateSeqRef.current;
      if (activeRequest !== null) activeRequest.controller.abort();
      activeLocateControllerRef.current?.abort();
      const controller = new AbortController();
      activeLocateControllerRef.current = controller;
      const request = { id: requestId, controller, committed: false };
      activeRequest = request;
      const { signal } = controller;
      // Intentional cancel (unmount / deps change / superseded by a newer
      // locate): mirror driveHttp's caller-abort guard — exit fast and quiet
      // instead of logging a failure.
      const isCallerAborted = (err: unknown): boolean =>
        signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError");
      const isCurrent = (): boolean =>
        requestId === locateSeqRef.current && !signal.aborted && mounted;
      const isCurrentAfterCommit = (): boolean =>
        requestId === locateSeqRef.current &&
        !signal.aborted &&
        !unmountedRef.current;
      const beginCommit = () => {
        request.committed = true;
        setLocateReturnContext(locateOrigin);
      };
      const activateHighlight = (targetId: string, folderId: string) => {
        // The user explicitly asked to locate this row: drop the persistent
        // display filter so the target can enter filteredItems and the list's
        // row-wait chain can land on it.
        relaxDisplayFilterForLocate();
        setHighlightedFileId({
          id: targetId,
          ts: nextHighlightTs(),
          folderId,
        });
      };

      let loadingSet = false;
      try {
        // HHPanda ids are synthetic: never send them to Drive from locate.
        // They resolve inside the virtual HHPanda tree instead.
        if (isHhpandaSyntheticId(fileId)) {
          if (!isHhpandaGateEnabled()) {
            showErrorToast(t("locate.source_gate_disabled"));
            return;
          }
          if (isSource3SyntheticId(fileId)) {
            const episode = parseSource3EpisodeId(fileId);
            const server = parseSource3ServerFolderId(fileId);
            const show = parseSource3ShowFolderId(fileId);
            const looseRef =
              episode === null && server === null && show === null
                ? parseSource3LocateRef(fileId)
                : null;
            const showId =
              episode?.showId ??
              server?.showId ??
              show ??
              looseRef?.showId ??
              null;
            if (showId === null) {
              showErrorToast(t("locate.invalid_id"));
              return;
            }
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
              beginCommit();
              if (currentFolderId !== SOURCE3_ROOT_ID) {
                setFolderHistory(rootHistory);
                setCurrentFolderId(SOURCE3_ROOT_ID);
                setCurrentFolderName(rootName);
              }
              setActiveTab(MY_DRIVE_TAB);
              activateHighlight(fileId, SOURCE3_ROOT_ID);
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
              if (!isCurrent() || isCallerAborted(e)) return;
              void captureError({
                level: "warn",
                source: "useLocateFile",
                message: `Video source 3 show title lookup failed: ${
                  e instanceof Error ? e.name : typeof e
                }`,
              });
              showInfoToast(t("locate.title_unavailable"));
            }
            if (!isCurrent()) return;
            const resolvedShowTitle = showTitle ?? showId;

            if (server !== null) {
              // Server folder locate stays on the show folder.
              beginCommit();
              if (currentFolderId !== showFolderId) {
                setFolderHistory([
                  ...rootHistory,
                  { id: SOURCE3_ROOT_ID, name: rootName },
                ]);
                setCurrentFolderId(showFolderId);
                setCurrentFolderName(resolvedShowTitle);
              }
              setActiveTab(MY_DRIVE_TAB);
              activateHighlight(fileId, showFolderId);
              return;
            }

            const ref: Source3LocateRef | null =
              episode !== null
                ? {
                    showId,
                    choiceId: episode.episodeId,
                    epKey: null,
                    legacyChoiceId: null,
                  }
                : looseRef;
            if (ref === null) {
              showErrorToast(t("locate.invalid_id"));
              return;
            }

            const parentServer =
              typeof detail.parentId === "string"
                ? parseSource3ServerFolderId(detail.parentId)
                : null;
            const validParentServer =
              parentServer !== null && parentServer.showId === showId
                ? parentServer
                : null;
            let targetFileId = fileId;
            let matchedServerKey: string | null = null;
            let rows: Source3EpisodeLocateRow[] | null = null;
            try {
              rows = await readSource3EpisodeRows(getActiveAccountId(), showId);
            } catch (e: unknown) {
              if (!isCurrent() || isCallerAborted(e)) return;
              void captureError({
                level: "warn",
                source: "useLocateFile",
                message: `Video source 3 episode list lookup failed: ${
                  e instanceof Error ? e.name : typeof e
                }`,
              });
              showErrorToast(t("locate.episode_check_failed"));
            }
            if (!isCurrent()) return;

            if (rows !== null && rows.length > 0) {
              const match = matchSource3Choice(
                rows,
                ref,
                validParentServer?.serverKey ?? null,
              );
              if (match === null) {
                showErrorToast(t("locate.episode_missing"));
                return;
              }
              targetFileId = source3EpisodeId(showId, match.choiceId);
              matchedServerKey = match.serverKey;
            } else if (ref.choiceId === null) {
              // An epKey/legacy reference cannot map to a current choice
              // without cached show rows.
              showErrorToast(t("locate.episode_missing"));
              return;
            }

            let serverFolderId: string | null =
              validParentServer !== null ? (detail.parentId as string) : null;
            if (serverFolderId === null && matchedServerKey !== null) {
              serverFolderId = source3ServerFolderId(showId, matchedServerKey);
            }

            if (serverFolderId === null) {
              beginCommit();
              if (currentFolderId !== showFolderId) {
                setFolderHistory([
                  ...rootHistory,
                  { id: SOURCE3_ROOT_ID, name: rootName },
                ]);
                setCurrentFolderId(showFolderId);
                setCurrentFolderName(resolvedShowTitle);
              }
              setActiveTab(MY_DRIVE_TAB);
              activateHighlight(targetFileId, showFolderId);
              showInfoToast(t("source3.locate_server_missing"));
              return;
            }

            const serverTitle =
              typeof detail.parentName === "string" &&
              detail.parentName.trim() !== ""
                ? detail.parentName.trim()
                : resolvedShowTitle;
            beginCommit();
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
            activateHighlight(targetFileId, serverFolderId);
            return;
          }
          if (isStpSyntheticId(fileId)) {
            const stpEpisode = parseStpEpisodeId(fileId);
            if (stpEpisode !== null) {
              let targetEp = stpEpisode.ep;
              try {
                const rows = await readStpEpisodeRows(
                  getActiveAccountId(),
                  stpEpisode.slug,
                );
                if (!isCurrent()) return;
                if (rows !== null && rows.length > 0) {
                  const matched = matchEpisodeRow(stpEpisode.ep, rows);
                  if (matched === null) {
                    showErrorToast(t("locate.episode_missing"));
                    return;
                  }
                  targetEp = matched;
                }
              } catch (e: unknown) {
                if (!isCurrent() || isCallerAborted(e)) return;
                void captureError({
                  level: "warn",
                  source: "useLocateFile",
                  message: `SieutamPhim episode list lookup failed: ${
                    e instanceof Error ? e.name : typeof e
                  }`,
                });
                showErrorToast(t("locate.episode_check_failed"));
              }
              if (!isCurrent()) return;
              const targetFileId = stpEpisodeId(stpEpisode.slug, targetEp);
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
                  if (!isCurrent() || isCallerAborted(e)) return;
                  void captureError({
                    level: "warn",
                    source: "useLocateFile",
                    message: `SieutamPhim show title lookup failed: ${
                      e instanceof Error ? e.name : typeof e
                    }`,
                  });
                  showInfoToast(t("locate.title_unavailable"));
                }
              }
              if (!isCurrent()) return;
              beginCommit();
              if (currentFolderId !== showFolderId) {
                const { rootFolders } = useDriveStore.getState();
                const rootName =
                  rootFolders.find(
                    (entry) =>
                      entry.id === STP_ROOT_ID ||
                      entry.source === "sieutamphim",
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
              activateHighlight(targetFileId, showFolderId);
              return;
            }
            if (parseStpShowFolderId(fileId) !== null) {
              beginCommit();
              if (currentFolderId !== STP_ROOT_ID) {
                const { rootFolders } = useDriveStore.getState();
                const rootName =
                  rootFolders.find(
                    (entry) =>
                      entry.id === STP_ROOT_ID ||
                      entry.source === "sieutamphim",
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
              activateHighlight(fileId, STP_ROOT_ID);
              return;
            }
            showErrorToast(t("locate.invalid_id"));
            return;
          }
          const episode = parseHhpandaEpisodeId(fileId);
          if (episode !== null) {
            let targetEp = episode.ep;
            try {
              const rows = await readHhpandaEpisodeRows(
                getActiveAccountId(),
                episode.slug,
              );
              if (!isCurrent()) return;
              if (rows !== null && rows.length > 0) {
                const matched = matchEpisodeRow(episode.ep, rows);
                if (matched === null) {
                  showErrorToast(t("locate.episode_missing"));
                  return;
                }
                targetEp = matched;
              }
            } catch (e: unknown) {
              if (!isCurrent() || isCallerAborted(e)) return;
              void captureError({
                level: "warn",
                source: "useLocateFile",
                message: `video-source-1 episode list lookup failed: ${
                  e instanceof Error ? e.name : typeof e
                }`,
              });
              showErrorToast(t("locate.episode_check_failed"));
            }
            if (!isCurrent()) return;
            const targetFileId = hhpandaEpisodeId(episode.slug, targetEp);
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
                if (!isCurrent() || isCallerAborted(e)) return;
                void captureError({
                  level: "warn",
                  source: "useLocateFile",
                  message: `video-source-1 show title lookup failed: ${
                    e instanceof Error ? e.name : typeof e
                  }`,
                });
                showInfoToast(t("locate.title_unavailable"));
              }
            }
            if (!isCurrent()) return;
            beginCommit();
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
            activateHighlight(targetFileId, showFolderId);
            return;
          }
          if (parseHhpandaShowFolderId(fileId) !== null) {
            beginCommit();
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
            activateHighlight(fileId, HHPANDA_ROOT_ID);
            return;
          }
          showErrorToast(t("locate.invalid_id"));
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
          if (!root) {
            showErrorToast(t("locate.telegram_root_missing"));
            return;
          }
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
                  if (!isCurrent() || isCallerAborted(e)) return;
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
          if (!isCurrent()) return;

          if (root.telegramForum === true && resolvedTopicId === null) {
            showErrorToast(t("locate.telegram_topic_missing"));
            return;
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
              if (!isCurrent() || isCallerAborted(e)) return;
              void captureError({
                level: "warn",
                source: "useLocateFile",
                message: `Telegram topic title lookup failed: ${
                  e instanceof Error ? e.name : typeof e
                }`,
              });
              showInfoToast(t("locate.title_unavailable"));
            }
            if (!isCurrent()) return;
            const targetFolderId = telegramTopicFolderId(
              telegramTarget.peerId,
              resolvedTopicId,
            );
            beginCommit();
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
            activateHighlight(fileId, targetFolderId);
            return;
          }

          beginCommit();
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
          activateHighlight(fileId, root.id);
          return;
        }

        if (!accessToken) {
          showErrorToast(t("locate.drive_unavailable"));
          return;
        }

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

          while (
            current !== rootId &&
            current !== ROOT_FOLDER_ID &&
            limit > 0
          ) {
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
                showInfoToast(t("locate.history_failed"));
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
                newHistory.unshift({
                  id: parentRoot.id,
                  name: parentRoot.name,
                });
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
                showInfoToast(t("locate.parent_name_failed"));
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

        const parentIdFromDetail = readTrimmedString(detail.parentId);
        const parentNameFromDetail = readTrimmedString(detail.parentName);
        let parentId: string | null = parentIdFromDetail || null;
        let fileInfo: { parentId?: string | null | undefined } | undefined;
        if (parentId === null) {
          try {
            fileInfo = await db.files.get([getActiveAccountId(), fileId]);
          } catch (e: unknown) {
            if (!isCurrent() || isCallerAborted(e)) return;
            void captureError({
              level: "warn",
              source: "useLocateFile",
              message: `Locate Dexie file lookup failed: ${
                e instanceof Error ? e.name : typeof e
              }`,
            });
            showInfoToast(t("locate.metadata_failed"));
          }
          if (!isCurrent()) return;
          const dbParent = fileInfo?.parentId;
          if (typeof dbParent === "string" && dbParent !== "") {
            parentId = dbParent;
          }
        }

        if (parentId === null) {
          let parents: string[] | null = null;
          let apiFailed = false;
          try {
            parents = await getFileParents(accessToken, fileId, signal);
          } catch (e: unknown) {
            if (!isCurrent() || isCallerAborted(e)) return;
            apiFailed = true;
            void captureError({
              level: "warn",
              source: "useLocateFile",
              message: `Locate parent API failed: ${classifyDriveError(e)}`,
            });
          }
          if (!isCurrent()) return;
          const firstParent = parents?.find(
            (entry) => typeof entry === "string" && entry !== "",
          );
          if (firstParent !== undefined) {
            parentId = firstParent;
          } else {
            showErrorToast(
              t(
                apiFailed || fileInfo !== undefined
                  ? "locate.parent_unknown"
                  : "locate.file_not_found",
              ),
            );
            return;
          }
        }

        const isSameFolder = parentId === currentFolderId;
        const rootRaw = readStoredRootFolder();
        const rootId = rootRaw || ROOT_FOLDER_ID;
        // Multi-root: a file sitting directly in a configured root shows that
        // root's real name (not the legacy "My Drive" label). Single-root and
        // out-of-root files keep the legacy boundary behavior.
        const { rootFolders } = useDriveStore.getState();
        const isMultiRoot = rootFolders.length > 1;
        let folderName: string | null = null;
        let folderNameKnown = true;
        if (!isSameFolder) {
          if (parentNameFromDetail !== "") {
            folderName = parentNameFromDetail;
          } else if (isMultiRoot) {
            const parentRoot = rootFolders.find((root) => root.id === parentId);
            if (parentRoot) folderName = parentRoot.name;
          }
          if (
            folderName === null &&
            (parentId === rootId || parentId === ROOT_FOLDER_ID)
          ) {
            folderName = MY_DRIVE_TAB;
          }
          if (folderName === null) {
            try {
              const parentInfo = await db.files.get([
                getActiveAccountId(),
                parentId,
              ]);
              if (!isCurrent()) return;
              if (parentInfo) folderName = parentInfo.name;
            } catch (e: unknown) {
              if (!isCurrent() || isCallerAborted(e)) return;
              void captureError({
                level: "warn",
                source: "useLocateFile",
                message: `Locate parent Dexie lookup failed: ${
                  e instanceof Error ? e.name : typeof e
                }`,
              });
              showInfoToast(t("locate.metadata_failed"));
            }
          }
          if (!isCurrent()) return;
          if (folderName === null) {
            folderNameKnown = false;
            folderName = t("drive.unknown_folder");
          }
        }

        const historyPromise = isSameFolder ? null : rebuildHistory(parentId);
        setIsLoadingTracks(true);
        loadingSet = true;
        beginCommit();
        if (!isSameFolder) {
          setCurrentFolderId(parentId);
          setCurrentFolderName(folderName ?? t("drive.unknown_folder"));
        }
        setActiveTab(MY_DRIVE_TAB);
        activateHighlight(fileId, parentId);

        if (historyPromise !== null) {
          void historyPromise
            .then((newHistory) => {
              if (!isCurrentAfterCommit()) return;
              setFolderHistory(newHistory);
            })
            .catch((err: unknown) => {
              if (isCallerAborted(err) || !isCurrentAfterCommit()) return;
              void captureError({
                level: "error",
                source: "useLocateFile",
                message: `Locate history rebuild failed: ${classifyDriveError(err)}`,
              });
              showErrorToast(t("locate.history_failed"));
            });
        }
        if (!isSameFolder && !folderNameKnown) {
          void getFileName(accessToken, parentId, signal)
            .then((fetchedName) => {
              if (fetchedName === null) return;
              if (!isCurrentAfterCommit()) return;
              if (useDriveStore.getState().currentFolderId !== parentId) return;
              setCurrentFolderName(fetchedName);
            })
            .catch((err: unknown) => {
              if (isCallerAborted(err) || !isCurrentAfterCommit()) return;
              void captureError({
                level: "warn",
                source: "useLocateFile",
                message: `Parent name fetch failed: ${classifyDriveError(err)}`,
              });
              showInfoToast(t("locate.parent_name_failed"));
            });
        }
      } catch (err: unknown) {
        if (isCallerAborted(err) || requestId !== locateSeqRef.current) return;
        void captureError({
          level: "error",
          source: "useLocateFile",
          message: `Locate file failed: ${classifyDriveError(err)}`,
        });
        showErrorToast(t("locate.failed"));
      } finally {
        if (activeRequest === request) activeRequest = null;
        if (loadingSet && requestId === locateSeqRef.current && mounted) {
          setIsLoadingTracks(false);
        }
      }
    };

    const handleLocateListener = (ev: Event) => {
      void handleLocateFile(ev);
    };

    window.addEventListener(EVENT_LOCATE_FILE, handleLocateListener);
    return () => {
      mounted = false;
      if (activeRequest !== null && !activeRequest.committed) {
        activeRequest.controller.abort();
      }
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
    nextHighlightTs,
    t,
  ]);

  return { highlightedFileId, clearHighlightedFile };
}

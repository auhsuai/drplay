import { useState, useEffect, useRef } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { getValidToken } from "../utils/apiClient";
import { getEffectiveDownloadPath } from "../utils/downloadPath";
import { sanitizeFilename } from "../utils/sanitizeFilename";
import { stripAudioExtension } from "../utils/pathUtils";
import { parseTelegramManifestTrackId } from "../utils/telegramManifest";
import {
  classifyDownloadError,
  downloadErrorMessage,
  extractDownloadErrorCode,
  fetchMetadataBestEffort,
  toDownloadProgressState,
  type DownloadProgressState,
  type FileDownloadProgressEvent,
} from "../utils/fileDownload";
import { captureError } from "../utils/errorLog";
import { sanitizeString } from "../utils/logRedaction";
import { normalizeDriveResourceKey } from "../utils/driveTypes";
import {
  cancelTelegramDownload,
  isTelegramTrack,
  parseTelegramTrackId,
  pauseTelegramDownload,
  prepareTelegramManifest,
  prepareTelegramTransfer,
  resumeTelegramDownload,
  startTelegramDownload,
  TelegramCommandError,
} from "../utils/telegram";
import type { Track } from "../types";
import type { TFunction } from "i18next";
import { isHhpandaTrack } from "../utils/hhpandaRoot";
import { isHhpandaGateEnabled } from "../utils/hhpandaGate";
import { isStpTrack } from "../utils/sieutamphimRoot";
import { isSource3Track, SOURCE3_ROOT_NAME } from "../utils/source3Root";
import { sourceLabelKey } from "../utils/sourceLabels";
import { buildHhpandaDownloadCandidates } from "../utils/hhpandaPlayback";
import { useMediaDownloadSpeed } from "./useMediaDownloadSpeed";

// Streaming download, Rust-first: the bytes never pass through the
// WebView. The Rust command (`start_file_download`) streams the Drive file
// into `<dest>.part`, resumes it with HTTP Range, verifies size + MD5, and
// renames it into place; progress arrives over a Tauri Channel. The old
// frontend `fetch` + `arrayBuffer()` path buffered the ENTIRE file in RAM
// and is deliberately gone — do not reintroduce it for "simplicity".

export type FileDownloadResult = {
  path: string;
  size: number;
  resumed: boolean;
};

function newDownloadId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

async function assertEnoughFreeSpace(
  dir: string,
  expectedSize: number | undefined,
): Promise<void> {
  if (expectedSize === undefined) return;
  const free = await invoke<number | null>("file_download_free_space", {
    dir,
  }).catch(() => null);
  if (free !== null && free < expectedSize) {
    throw new Error(
      "insufficient_space: not enough free space on the destination drive",
    );
  }
}

// Web video episodes default to "Tập N - Show - Site" so two shows with the
// same episode number never collide in the download folder.
function isWebVideoSource(track: Track): boolean {
  return track.source === "hhpanda" || track.source === "sieutamphim";
}

function webVideoDownloadName(track: Track, t: TFunction): string {
  const showTitle = (track.parentName ?? track.showTitle ?? "").trim();
  return [track.title.trim(), showTitle, t(sourceLabelKey(track.source))]
    .filter((part) => part !== "")
    .join(" - ");
}

// Rophim default name mirrors the backend's canonical fallback
// `Tập N - Tên phim - Rophim`; the backend still owns the final file name
// (destPath stays empty unless the user edits the dialog field).
function source3DownloadName(track: Track): string {
  // Backend canonical order: episode_key (`Tập N`) first, then the episode
  // label (`track.title`) only when epKey is unavailable.
  const title = track.title.trim();
  const epKey =
    typeof track.source3?.epKey === "string" ? track.source3.epKey.trim() : "";
  const episode = epKey !== "" ? `Tập ${epKey}` : title;
  const showTitle =
    typeof track.showTitle === "string" ? track.showTitle.trim() : "";
  return [episode, showTitle, SOURCE3_ROOT_NAME]
    .filter((part) => part !== "")
    .join(" - ");
}

export function useMenuDownload(t: TFunction) {
  const [isDownloadingFile, setIsDownloadingFile] = useState(false);
  const [showDownloadDialog, setShowDownloadDialog] = useState(false);
  const [downloadFileName, setDownloadFileName] = useState("");
  const [downloadMessage, setDownloadMessage] = useState<string | null>(null);
  // Which icon the DownloadToast shows for the message above: the toast
  // used to hardcode a green check for every message, so a failure
  // (e.g. no_space) looked like a success. Success sets "success", any
  // failure message sets "error"; a user cancel stays silent (null).
  const [downloadMessageKind, setDownloadMessageKind] = useState<
    "success" | "error"
  >("success");
  const [downloadTrack, setDownloadTrack] = useState<Track | null>(null);
  const [downloadProgress, setDownloadProgress] =
    useState<DownloadProgressState | null>(null);
  const [downloadPaused, setDownloadPaused] = useState(false);
  // Reactive media download speed preference (Settings can change it mid-session).
  const mediaDownloadSpeed = useMediaDownloadSpeed();

  // The id of the in-flight download: what pause/resume/cancel address.
  // Minted fresh per download (never reused), so a stale cancel for a
  // previous download can never touch the current one.
  const downloadIdRef = useRef<string | null>(null);
  // Sync busy-guard for executeDownload: state updates land only after
  // re-render, so two clicks in the same tick both read isDownloadingFile
  // as false and would start two downloads for one file.
  const isDownloadingRef = useRef(false);
  const isTelegramDownloadRef = useRef(false);

  // Cancel the in-flight download when the component unmounts: the Rust
  // worker keeps the `.part` file, so a later download resumes it instead
  // of restarting.
  useEffect(() => {
    return () => {
      const id = downloadIdRef.current;
      if (id) {
        if (isTelegramDownloadRef.current) {
          void cancelTelegramDownload(id).catch(() => {});
        } else {
          void invoke("cancel_file_download", { downloadId: id }).catch(
            () => {},
          );
        }
      }
    };
  }, []);

  useEffect(() => {
    if (downloadMessage) {
      const timer = setTimeout(() => {
        setDownloadMessage(null);
      }, 5000);
      return () => {
        clearTimeout(timer);
      };
    }
  }, [downloadMessage]);

  const handleDownloadClick = (
    e: React.MouseEvent,
    track: Track | undefined,
    setIsOpen: (o: boolean) => void,
  ) => {
    e.stopPropagation();
    if (!track) return;
    // Reopening the dialog while a download is in flight must NOT reset
    // the in-flight state (name, progress, paused): the dialog is the
    // progress surface for the CURRENT transfer, so only re-show it.
    if (isDownloadingRef.current) {
      setShowDownloadDialog(true);
      setIsOpen(false);
      return;
    }
    // HHPanda / SieuTamPhim / Rophim synthetic tracks only exist behind the
    // shared gate; with the gate off refuse loudly instead of silently doing
    // nothing.
    if (isHhpandaTrack(track) && !isHhpandaGateEnabled()) {
      setDownloadMessage(t("menu.download_failed_media"));
      setDownloadMessageKind("error");
      setIsOpen(false);
      return;
    }
    setDownloadTrack(track);
    const manifestTarget = parseTelegramManifestTrackId(track.id);
    setDownloadFileName(
      manifestTarget !== null
        ? stripAudioExtension(track.originalName?.trim() || track.title)
        : isSource3Track(track)
          ? source3DownloadName(track)
          : isWebVideoSource(track)
            ? webVideoDownloadName(track, t)
            : `${track.title} - ${track.artist || t("common.unknown")}`,
    );
    setDownloadProgress(null);
    setDownloadPaused(false);
    setShowDownloadDialog(true);
    setIsOpen(false);
  };

  const cancelDownload = async () => {
    const id = downloadIdRef.current;
    if (!id) return;
    const telegram = isTelegramDownloadRef.current;
    try {
      if (telegram) {
        await cancelTelegramDownload(id);
      } else {
        await invoke("cancel_file_download", { downloadId: id });
      }
    } catch (err: unknown) {
      void captureError({
        level: "warn",
        source: "useMenuDownload",
        message: `Cancel download failed: ${String(err)}`,
      });
    }
  };

  const pauseDownload = async () => {
    const id = downloadIdRef.current;
    if (!id) return;
    const telegram = isTelegramDownloadRef.current;
    try {
      if (telegram) {
        await pauseTelegramDownload(id);
      } else {
        await invoke("pause_file_download", { downloadId: id });
      }
      setDownloadPaused(true);
    } catch (err: unknown) {
      void captureError({
        level: "warn",
        source: "useMenuDownload",
        message: `Pause download failed: ${String(err)}`,
      });
    }
  };

  const resumeDownload = async () => {
    const id = downloadIdRef.current;
    if (!id) return;
    const telegram = isTelegramDownloadRef.current;
    try {
      if (telegram) {
        await resumeTelegramDownload(id);
      } else {
        await invoke("resume_file_download", { downloadId: id });
      }
      setDownloadPaused(false);
    } catch (err: unknown) {
      void captureError({
        level: "warn",
        source: "useMenuDownload",
        message: `Resume download failed: ${String(err)}`,
      });
    }
  };

  const executeDownload = async () => {
    // Race guard (2nd layer behind the disabled Confirm button): a
    // double-click fires twice in the same tick, before React re-renders —
    // the isDownloadingFile state read below is still stale false for the
    // second click. The ref check-and-set below closes that window (same
    // pattern as useFolderPicker's isLoadingRef).
    if (isDownloadingRef.current || isDownloadingFile || !downloadTrack) return;
    isDownloadingRef.current = true;
    setIsDownloadingFile(true);
    // The dialog STAYS open while the download runs: it is the progress
    // surface (percent, speed, Pause/Cancel). It closes in `finally`,
    // once the download settles and the toast takes over.
    setDownloadProgress(null);
    setDownloadPaused(false);

    const track = downloadTrack;
    const manifestTarget = parseTelegramManifestTrackId(track.id);
    const telegram = isTelegramTrack(track) || manifestTarget !== null;
    isTelegramDownloadRef.current = telegram;
    const resourceKey = normalizeDriveResourceKey(track.resourceKey);
    const downloadId = newDownloadId();
    downloadIdRef.current = downloadId;

    // Progress arrives over a Tauri Channel: one invoke, many ordered events,
    // no polling. Created per download so a stale event can never update this one.
    const createProgressChannel = () =>
      new Channel<FileDownloadProgressEvent>((event) => {
        const state = toDownloadProgressState(event);
        setDownloadProgress(state);
        setDownloadPaused(state.paused);
      });
    const buildSaveFileName = (sourceName: string | undefined): string => {
      const base = downloadFileName.trim() || "audio";
      const ext = sourceName?.includes(".")
        ? sourceName.slice(sourceName.lastIndexOf("."))
        : ".mp3";
      return sanitizeFilename(`${base}${ext}`, t("menu.untitled"));
    };

    try {
      if (isHhpandaTrack(track)) {
        // HHPanda / SieuTamPhim episode: Rust resolves server-side, streams
        // linearly through the localhost relay at the configured download
        // speed, and reuses the shared cancel/pause registry by downloadId.
        if (!isHhpandaGateEnabled()) {
          throw new Error("media_unavailable: the feature is disabled");
        }
        const dir = await getEffectiveDownloadPath();
        try {
          await invoke("register_download_path", { path: dir });
        } catch (scopeErr: unknown) {
          // Media writes are confined to the registered root; an invalid
          // destination must fail as invalid_path, never fall back to a stale
          // root or the legacy no-root path.
          void captureError({
            level: "warn",
            source: "useMenuDownload",
            message: `Failed to extend fs scope for the media download dir: ${scopeErr instanceof Error ? scopeErr.message : String(scopeErr)}`,
          });
          const detail =
            scopeErr instanceof Error ? scopeErr.message : String(scopeErr);
          throw new Error(`invalid_path: ${detail}`);
        }
        let destPath = "";
        if (isSource3Track(track)) {
          // The backend owns the canonical Rophim filename when destPath is
          // empty; only a user-edited dialog name overrides the base path.
          const edited = downloadFileName.trim();
          if (edited !== "" && edited !== source3DownloadName(track)) {
            destPath = await join(
              dir,
              sanitizeFilename(edited, t("menu.untitled")),
            );
          }
        } else {
          const baseName = sanitizeFilename(
            downloadFileName.trim() || track.title || "video",
            t("menu.untitled"),
          );
          destPath = await join(dir, baseName);
        }
        const channel = createProgressChannel();
        const speed = mediaDownloadSpeed;
        let result: FileDownloadResult;
        if (isSource3Track(track)) {
          const meta = track.source3;
          const episodeId =
            typeof meta?.episodeId === "string" ? meta.episodeId.trim() : "";
          if (episodeId === "") {
            throw new Error("media_unavailable: missing episode metadata");
          }
          const showTitle =
            typeof track.showTitle === "string" ? track.showTitle.trim() : "";
          result = await invoke<FileDownloadResult>(
            "video_source_3_download_media",
            {
              request: {
                downloadId,
                destPath,
                episodeId,
                ...(showTitle !== "" ? { showTitle } : {}),
                speed,
              },
              onProgress: channel,
            },
          );
        } else if (isStpTrack(track)) {
          const meta = track.stp;
          const showId = typeof meta?.slug === "string" ? meta.slug.trim() : "";
          const ep = typeof meta?.ep === "string" ? meta.ep.trim() : "";
          if (showId === "" || ep === "") {
            throw new Error("media_unavailable: missing episode metadata");
          }
          result = await invoke<FileDownloadResult>(
            "video_source_2_download_media",
            {
              request: { downloadId, destPath, showId, ep, speed },
              onProgress: channel,
            },
          );
        } else {
          const candidates = buildHhpandaDownloadCandidates(track);
          if (candidates.length === 0) {
            throw new Error("media_unavailable: missing episode metadata");
          }
          result = await invoke<FileDownloadResult>(
            "video_source_1_download_media",
            {
              request: { downloadId, destPath, candidates, speed },
              onProgress: channel,
            },
          );
        }
        setDownloadMessage(`${t("menu.saved_at")} ${result.path}`);
        setDownloadMessageKind("success");
      } else if (manifestTarget !== null) {
        const prepared = await prepareTelegramManifest(
          manifestTarget.peerId,
          manifestTarget.messageId,
        );
        const selected = await open({
          directory: true,
          multiple: false,
          title: t("menu.download_folder_title"),
        });
        if (typeof selected !== "string" || selected.trim() === "") return;
        try {
          await invoke("register_download_path", { path: selected });
        } catch (registerErr: unknown) {
          const detail =
            registerErr instanceof Error
              ? registerErr.message
              : String(registerErr);
          throw new Error(`invalid_path: ${detail}`);
        }
        const sourceName =
          prepared.originalName.trim() ||
          track.originalName?.trim() ||
          track.title;
        const finalFileName = buildSaveFileName(sourceName);
        const savePath = await join(selected, finalFileName);
        await assertEnoughFreeSpace(selected, prepared.totalSize);
        const channel = createProgressChannel();
        const result = await startTelegramDownload(
          {
            downloadId,
            peerId: prepared.peerId,
            messageId: manifestTarget.messageId,
            manifestMessageId: manifestTarget.messageId,
            destPath: savePath,
            expectedSize: prepared.totalSize,
          },
          channel,
        );
        setDownloadMessage(`${t("menu.saved_at")} ${result.path}`);
        setDownloadMessageKind("success");
      } else if (telegram) {
        const target = parseTelegramTrackId(track.id);
        if (target === null) throw new TelegramCommandError("invalid_peer");
        // Telegram downloads always ask where to save; never fall back to the
        // OS Downloads folder silently.
        const selected = await open({
          directory: true,
          multiple: false,
          title: t("menu.download_folder_title"),
        });
        if (typeof selected !== "string" || selected.trim() === "") return;

        try {
          await invoke("register_download_path", { path: selected });
        } catch (registerErr: unknown) {
          // Registration failures are destination errors; wrap them with the
          // stable code so the toast never falls back to the generic unknown.
          const detail =
            registerErr instanceof Error
              ? registerErr.message
              : String(registerErr);
          throw new Error(`invalid_path: ${detail}`);
        }
        const prepared = await prepareTelegramTransfer(
          target.peerId,
          target.messageId,
        );
        const sourceName = track.originalName?.includes(".")
          ? track.originalName
          : prepared.fileName;
        const finalFileName = buildSaveFileName(sourceName);
        // join() uses the platform-specific separator (Tauri v2 path API).
        const savePath = await join(selected, finalFileName);
        await assertEnoughFreeSpace(selected, prepared.size);

        const channel = createProgressChannel();
        const result = await startTelegramDownload(
          {
            downloadId,
            peerId: target.peerId,
            messageId: target.messageId,
            destPath: savePath,
            expectedSize: prepared.size,
          },
          channel,
        );

        setDownloadMessage(`${t("menu.saved_at")} ${result.path}`);
        setDownloadMessageKind("success");
      } else {
        const freshToken = await getValidToken(false);
        if (!freshToken) throw new Error("unauthorized: no valid token");

        const dir = await getEffectiveDownloadPath();
        try {
          // Register the destination on every download, not just for a custom
          // folder: the Rust start command confines writes to the root this call
          // records, so a stale root (default dir restored after a custom one)
          // would reject a legitimate download. Also extends the fs scope for a
          // custom dir (runtime scope extension, tauri_plugin_fs::FsExt). If this
          // fails the start command itself rejects — do not block the main flow
          // here, let it surface there.
          await invoke("register_download_path", { path: dir });
        } catch (scopeErr: unknown) {
          void captureError({
            level: "warn",
            source: "useMenuDownload",
            message: `Failed to extend fs scope for the download dir: ${scopeErr instanceof Error ? scopeErr.message : String(scopeErr)}`,
          });
        }

        // Metadata for the Rust gates: the size feeds the pre-flight
        // free-space check and the progress total, the MD5 feeds the
        // verification gate. Best-effort: a transient metadata failure does
        // not block the download (the command falls back to Content-Length),
        // but a 404/410 means the file is gone and the download is refused
        // here, before any byte moves.
        const { metadata, fileGone } = await fetchMetadataBestEffort(
          track.id,
          undefined,
          resourceKey,
        );
        if (fileGone)
          throw new Error("file_missing: the file is no longer on Drive");
        const expectedSize = metadata.size ?? track.size;

        // Pre-flight free-space check: refuse a download that cannot fit
        // instead of failing halfway through a multi-GB transfer. The Rust
        // command re-checks the same value itself, so a race between this
        // check and the start can only make the warning stale, never the
        // download wrong.
        await assertEnoughFreeSpace(dir, expectedSize);

        const finalFileName = buildSaveFileName(track.originalName);
        // join() uses the platform-specific separator (Tauri v2 path API) so a
        // POSIX build no longer writes a literal backslash into the file name.
        const savePath = await join(dir, finalFileName);
        const channel = createProgressChannel();

        const result = await invoke<FileDownloadResult>("start_file_download", {
          request: {
            downloadId,
            fileId: track.id,
            destPath: savePath,
            token: freshToken,
            expectedSize: expectedSize ?? null,
            md5: metadata.md5Checksum ?? null,
            ...(resourceKey !== undefined ? { resourceKey } : {}),
          },
          onProgress: channel,
        });

        setDownloadMessage(`${t("menu.saved_at")} ${result.path}`);
        setDownloadMessageKind("success");
      }
    } catch (err: unknown) {
      const kind = classifyDownloadError(err);
      const detail =
        err instanceof Error ? err.message : extractDownloadErrorCode(err);
      void captureError({
        level: "error",
        source: "useMenuDownload",
        message: `Download failed (${kind}): ${sanitizeString(detail)}`,
      });
      // A user-initiated cancel is silent by design; every other failure
      // gets a specific message instead of the old single generic toast.
      const message = downloadErrorMessage(
        kind,
        t,
        extractDownloadErrorCode(err),
      );
      if (message !== null) {
        setDownloadMessage(message);
        setDownloadMessageKind("error");
      }
    } finally {
      downloadIdRef.current = null;
      isDownloadingRef.current = false;
      isTelegramDownloadRef.current = false;
      setIsDownloadingFile(false);
      setDownloadProgress(null);
      setDownloadPaused(false);
      setShowDownloadDialog(false);
    }
  };

  return {
    isDownloadingFile,
    showDownloadDialog,
    setShowDownloadDialog,
    downloadFileName,
    setDownloadFileName,
    downloadMessage,
    setDownloadMessage,
    downloadMessageKind,
    downloadProgress,
    downloadPaused,
    handleDownloadClick,
    executeDownload,
    cancelDownload,
    pauseDownload,
    resumeDownload,
  };
}

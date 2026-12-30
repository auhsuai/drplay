import React, { useCallback, useEffect, useRef } from "react";
import type { TFunction } from "i18next";
import type { DriveItem, Track } from "../../../../types";
import { useBulkDownload } from "../../../../hooks/useBulkDownload";
import type { useDriveExplorer } from "../../../../hooks/useDriveExplorer";
import { isTelegramTrack } from "../../../../utils/telegram";
import { telegramCopyInputForTrack } from "../../../../utils/telegramLinks";
import { enqueueTelegramCopyTracks } from "../../../../utils/telegramCopyEnqueue";
import { enqueueDriveToTelegramCopies } from "../../../../utils/uploadQueue";
import {
  driveToTelegramFileInputForItem,
  isDriveToTelegramFolderItem,
  type DriveToTelegramFileInput,
} from "../../../../utils/driveToTelegram";
import { copyDriveToTelegramFolder } from "../../../../utils/driveToTelegramFolder";
import { showDriveToTelegramFolderCopySummary } from "../../../../utils/driveToTelegramFolderFeedback";
import type { DriveToTelegramTarget } from "../../../../utils/uploadJobTypes";
import { appendTracksToQueue } from "../../../../store/queueOps";
import { addTracksToPlaylist } from "../../../../utils/playlistBulkAdd";
import { requestUploadPanel } from "../../../../utils/uploadPanelRequest";
import { captureError } from "../../../../utils/errorLog";
import {
  showErrorToast,
  showSuccessToast,
} from "../../../../utils/simpleToast";

type DriveExplorer = ReturnType<typeof useDriveExplorer>;

interface UseBulkActionsParams {
  t: TFunction;
  explorer: DriveExplorer;
  token: string | null;
  googleAvailable: boolean;
  canBulkMoveSelection: boolean;
  canBulkDeleteSelection: boolean;
  canBulkDownloadSelection: boolean;
  setShowBulkMoveScreen: React.Dispatch<React.SetStateAction<boolean>>;
  setShowBulkCopyScreen: React.Dispatch<React.SetStateAction<boolean>>;
  setShowBulkDeleteConfirm: React.Dispatch<React.SetStateAction<boolean>>;
}

export function useBulkActions({
  t,
  explorer,
  token,
  googleAvailable,
  canBulkMoveSelection,
  canBulkDeleteSelection,
  canBulkDownloadSelection,
  setShowBulkMoveScreen,
  setShowBulkCopyScreen,
  setShowBulkDeleteConfirm,
}: UseBulkActionsParams) {
  // Latest-ref mirror for the stable bulk callbacks: SongCard's memo
  // comparator ignores callback props, so a mounted card can hold an older
  // callback after the selection/capabilities change. Same trap as
  // playContextRef below — the guard must read the CURRENT permission.
  const bulkPermissionRef = useRef({
    move: canBulkMoveSelection,
    delete: canBulkDeleteSelection,
    download: canBulkDownloadSelection,
  });
  useEffect(() => {
    bulkPermissionRef.current = {
      move: canBulkMoveSelection,
      delete: canBulkDeleteSelection,
      download: canBulkDownloadSelection,
    };
  });

  const handleBulkMoveClick = useCallback(() => {
    if (!bulkPermissionRef.current.move) return;
    setShowBulkMoveScreen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setter from caller useState, stable
  }, []);
  const handleBulkDeleteClick = useCallback(() => {
    if (!bulkPermissionRef.current.delete) return;
    setShowBulkDeleteConfirm(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setter from caller useState, stable
  }, []);

  // Selection-driven bulk download: the Download button in the selection
  // toolbar (and ⋯ → Download on a bulk-selected row) downloads exactly
  // the selected items — files as files, folders as whole trees. The hook
  // lives here, not in a per-row menu, so the job survives row unmounts
  // and folder navigation; its only feedback surface is the existing
  // DownloadToast below.
  //
  // The click handler MUST be stable (useCallback []) and read the
  // selection through a ref: SongCard's memo comparator deliberately
  // ignores callback props, so a mounted card keeps the callback from its
  // last render — closing over `explorer.selectedIds` directly would
  // download a stale selection (same trap as handlePlay/playContextRef).
  const bulkDownload = useBulkDownload(t);
  const bulkSelectionRef = useRef({
    filteredItems: explorer.filteredItems,
    selectedIds: explorer.selectedIds,
  });
  useEffect(() => {
    bulkSelectionRef.current = {
      filteredItems: explorer.filteredItems,
      selectedIds: explorer.selectedIds,
    };
  });
  const bulkDownloadRef = useRef(bulkDownload);
  useEffect(() => {
    bulkDownloadRef.current = bulkDownload;
  });
  const googleAvailableRef = useRef(googleAvailable);
  // eslint-disable-next-line react-hooks/refs -- pre-existing latest-ref write during render, moved unchanged
  googleAvailableRef.current = googleAvailable;

  const selectedTelegramTracks = React.useCallback((): Track[] => {
    const { filteredItems, selectedIds } = bulkSelectionRef.current;
    return filteredItems
      .filter(
        (item) =>
          selectedIds.has(item.id) &&
          item.trackInfo !== undefined &&
          isTelegramTrack(item.trackInfo),
      )
      .map((item) => item.trackInfo as Track);
  }, []);

  const handleBulkAddToQueue = useCallback(() => {
    const tracks = selectedTelegramTracks();
    if (tracks.length === 0) return;
    const added = appendTracksToQueue(tracks);
    if (added > 0) {
      showSuccessToast(t("queue.added_toast", { count: added }));
    }
  }, [selectedTelegramTracks, t]);

  const handleBulkAddToPlaylist = useCallback(
    async (playlistId: string) => {
      const tracks = selectedTelegramTracks();
      if (tracks.length === 0) return;
      try {
        await addTracksToPlaylist(playlistId, tracks);
      } catch (err: unknown) {
        void captureError({
          level: "error",
          source: "MainContent",
          message: `bulk-add-to-playlist-failed:${
            err instanceof Error ? err.name : typeof err
          }`,
        });
      }
    },
    [selectedTelegramTracks],
  );

  const handleBulkCopyClick = useCallback(() => {
    if (!googleAvailableRef.current) return;
    if (selectedTelegramTracks().length === 0) return;
    setShowBulkCopyScreen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setter from caller useState, stable
  }, [selectedTelegramTracks]);

  const selectedDriveTelegramSources = React.useCallback(
    (): { files: DriveToTelegramFileInput[]; folders: DriveItem[] } => {
      const { filteredItems, selectedIds } = bulkSelectionRef.current;
      const files: DriveToTelegramFileInput[] = [];
      const folders: DriveItem[] = [];
      for (const item of filteredItems) {
        if (!selectedIds.has(item.id)) continue;
        const input = driveToTelegramFileInputForItem(item);
        if (input !== null) {
          files.push(input);
        } else if (isDriveToTelegramFolderItem(item)) {
          folders.push(item);
        }
      }
      return { files, folders };
    },
    [],
  );

  const [showBulkTelegramCopyDialog, setShowBulkTelegramCopyDialog] =
    React.useState(false);

  const handleBulkCopyToTelegramClick = useCallback(() => {
    const { files, folders } = selectedDriveTelegramSources();
    if (files.length === 0 && folders.length === 0) return;
    setShowBulkTelegramCopyDialog(true);
  }, [selectedDriveTelegramSources]);

  const handleBulkCopyToTelegramTarget = async (
    target: DriveToTelegramTarget,
  ): Promise<void> => {
    const { files, folders } = selectedDriveTelegramSources();
    setShowBulkTelegramCopyDialog(false);
    if (files.length === 0 && folders.length === 0) return;
    let total = files.length;
    let queued = 0;
    let skipped = 0;
    let failed = 0;
    let truncated = false;
    if (files.length > 0) {
      try {
        const ids = enqueueDriveToTelegramCopies(
          files.map((file) => ({ ...file, target })),
          "",
        );
        queued += ids.length;
        skipped += files.length - ids.length;
      } catch (err: unknown) {
        failed += files.length;
        void captureError({
          level: "error",
          source: "MainContent",
          message: `bulk-copy-to-telegram-failed:${
            err instanceof Error ? err.name : typeof err
          }`,
        });
      }
    }
    if (folders.length > 0 && token === null) {
      failed += folders.length;
      showErrorToast(t("drive_to_telegram.sign_in_required"));
    } else {
      for (const folder of folders) {
        if (token === null) break;
        try {
          const summary = await copyDriveToTelegramFolder(
            token,
            folder,
            target,
            folder.parentId ?? "",
          );
          total += summary.total;
          queued += summary.queued;
          skipped += summary.skipped;
          failed += summary.failed;
          truncated = truncated || summary.truncated;
        } catch (err: unknown) {
          failed += 1;
          void captureError({
            level: "warn",
            source: "MainContent",
            message: `bulk-copy-to-telegram-folder-failed:${
              err instanceof Error ? err.name : typeof err
            }`,
          });
        }
      }
    }
    if (folders.length > 0 && token !== null) {
      showDriveToTelegramFolderCopySummary(t, {
        total,
        queued,
        skipped,
        failed,
        truncated,
        empty: total === 0 && failed === 0,
      });
    } else if (files.length > 0 && failed > 0 && folders.length === 0) {
      showErrorToast(t("menu.copy_failed"));
    }
    if (queued > 0) requestUploadPanel();
    explorer.exitSelection();
  };

  const handleBulkCopyToTelegramCancel = (): void => {
    setShowBulkTelegramCopyDialog(false);
  };

  const handleBulkCopyFolder = (folderId: string): void => {
    const inputs = selectedTelegramTracks()
      .map(telegramCopyInputForTrack)
      .filter((input): input is NonNullable<typeof input> => input !== null);
    setShowBulkCopyScreen(false);
    if (inputs.length === 0) return;
    try {
      enqueueTelegramCopyTracks(inputs, folderId);
      requestUploadPanel();
      explorer.exitSelection();
    } catch (err: unknown) {
      void captureError({
        level: "error",
        source: "MainContent",
        message: `bulk-copy-to-google-failed:${
          err instanceof Error ? err.name : typeof err
        }`,
      });
      showErrorToast(t("menu.copy_failed"));
    }
  };

  // DownloadPanel state: which preview files are ticked. The ref mirror
  // exists for the same stale-closure reason as bulkSelectionRef (the
  // panel's Download button must read the CURRENT ticks, not the set from
  // the render that created the callback).
  const [isDownloadPanelOpen, setIsDownloadPanelOpen] = React.useState(false);
  const [panelSelected, setPanelSelectedState] = React.useState<
    ReadonlySet<number>
  >(new Set());
  const panelSelectedRef = useRef<ReadonlySet<number>>(panelSelected);
  const setPanelSelected = (next: ReadonlySet<number>): void => {
    panelSelectedRef.current = next;
    setPanelSelectedState(next);
  };

  // Opening the panel scans the selection into a preview (file count +
  // tree) instead of starting the download blind. While a job runs, the
  // panel just reopens onto the live job — no re-scan.
  const openDownloadPanel = useCallback(() => {
    if (!bulkPermissionRef.current.download) return;
    if (bulkDownloadRef.current.isBulkDownloading) {
      setIsDownloadPanelOpen(true);
      return;
    }
    const { filteredItems, selectedIds } = bulkSelectionRef.current;
    const items = filteredItems.filter((i) => selectedIds.has(i.id));
    if (items.length === 0) return;
    setIsDownloadPanelOpen(true);
    void bulkDownloadRef.current.previewBulkSelection(items).then((plan) => {
      if (plan) {
        setPanelSelected(new Set(plan.files.map((_, index) => index)));
      }
    });
  }, []);

  const closeDownloadPanel = useCallback(() => {
    setIsDownloadPanelOpen(false);
    // A closed preview is stale the moment the selection changes; drop
    // it so the next open re-scans. A running job's states live in the
    // hook, not the preview, so closing mid-job loses nothing.
    if (!bulkDownloadRef.current.isBulkDownloading) {
      bulkDownloadRef.current.clearPreview();
    }
  }, []);

  const handlePanelDownload = useCallback(() => {
    const plan = bulkDownloadRef.current.previewPlan;
    if (!plan) return;
    const files = [...panelSelectedRef.current]
      .sort((a, b) => a - b)
      .map((index) => plan.files[index])
      .filter((f): f is NonNullable<typeof f> => f !== undefined);
    if (files.length === 0) return;
    const subset = {
      ...plan,
      files,
      totalBytes: files.reduce((sum, f) => sum + (f.file.size ?? 0), 0),
      totalFiles: files.length,
    };
    void bulkDownloadRef.current.startPlannedDownload(subset);
  }, []);

  const handleBulkDownloadClick = useCallback(() => {
    // Download no longer starts the job directly: it opens the panel,
    // which shows the file count and lets the user untick files first.
    openDownloadPanel();
  }, [openDownloadPanel]);

  const handleBulkMoveCancel = (): void => {
    setShowBulkMoveScreen(false);
  };
  const handleBulkMoveSelectFolder = (destId: string): void => {
    if (!bulkPermissionRef.current.move) return;
    void explorer.handleBulkMove(destId, () => {
      setShowBulkMoveScreen(false);
    });
  };
  const handleBulkCopyCancel = (): void => {
    setShowBulkCopyScreen(false);
  };
  const handleBulkDeleteClose = (): void => {
    setShowBulkDeleteConfirm(false);
  };
  const handleBulkDeleteConfirm = (): void => {
    if (!bulkPermissionRef.current.delete) return;
    void explorer.handleBulkDelete(() => {
      setShowBulkDeleteConfirm(false);
    });
  };

  return {
    bulkDownload,
    handleBulkMoveClick,
    handleBulkDeleteClick,
    handleBulkDownloadClick,
    handleBulkAddToQueue,
    handleBulkAddToPlaylist,
    handleBulkCopyClick,
    handleBulkCopyFolder,
    showBulkTelegramCopyDialog,
    handleBulkCopyToTelegramClick,
    handleBulkCopyToTelegramTarget,
    handleBulkCopyToTelegramCancel,
    handleBulkMoveCancel,
    handleBulkMoveSelectFolder,
    handleBulkCopyCancel,
    handleBulkDeleteClose,
    handleBulkDeleteConfirm,
    isDownloadPanelOpen,
    setIsDownloadPanelOpen,
    panelSelected,
    setPanelSelected,
    closeDownloadPanel,
    handlePanelDownload,
  };
}

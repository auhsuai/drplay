import React, { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { Track } from "../../types";
import type { DriveItem } from "../../types";
import type { Playlist } from "../../utils/playlists";
import { ROOT_FOLDER_ID } from "../../utils/driveConstants";
import { FolderSelectionScreen } from "../FolderSelection/FolderSelectionScreen";
import { useTranslation } from "react-i18next";
import { DEBUG_EVENTS, onDebugEvent } from "../debug/debugEvents";
import { useAuthStore } from "../../store/authStore";
import { isTelegramTrack } from "../../utils/telegram";
import { enqueueTelegramCopyTracks } from "../../utils/telegramCopyEnqueue";
import { telegramCopyInputForTrack } from "../../utils/telegramLinks";
import { enqueueDriveToTelegramCopies } from "../../utils/uploadQueue";
import {
  driveToTelegramFileInputForItem,
  isDriveToTelegramFolderItem,
  type DriveToTelegramFileInput,
} from "../../utils/driveToTelegram";
import { copyDriveToTelegramFolder } from "../../utils/driveToTelegramFolder";
import { showDriveToTelegramFolderCopySummary } from "../../utils/driveToTelegramFolderFeedback";
import type { DriveToTelegramTarget } from "../../utils/uploadJobTypes";
import { DriveToTelegramDialog } from "./DriveToTelegramDialog";
import { requestUploadPanel } from "../../utils/uploadPanelRequest";
import { captureError } from "../../utils/errorLog";
import { showErrorToast } from "../../utils/simpleToast";
import { parseTelegramManifestTrackId } from "../../utils/telegramManifest";
import { useMenuManifestDelete } from "../../hooks/useMenuManifestDelete";
import { TelegramManifestDeleteDialog } from "./MoreMenu/TelegramManifestDeleteDialog";

// Custom Hooks and Components
import { useMenuDownload } from "../../hooks/useMenuDownload";
import { useMenuDelete } from "../../hooks/useMenuDelete";
import { useMenuPlaylists } from "../../hooks/useMenuPlaylists";
import { useMenuAddToQueue } from "../../hooks/useMenuAddToQueue";
import { DeleteConfirmDialog } from "./MoreMenu/DeleteConfirmDialog";
import { DownloadDialog } from "./MoreMenu/DownloadDialog";
import { DownloadToast } from "./MoreMenu/DownloadToast";
import { MoreMenuContent } from "./MoreMenu/MoreMenuContent";
import { MoreMenuTrigger } from "./MoreMenu/MoreMenuTrigger";
import { useMenuMove } from "./MoreMenu/useMenuMove";
import { useMoreMenuEvents } from "./MoreMenu/useMoreMenuEvents";
import {
  getContextMenuStyle,
  shouldOpenUpwards,
} from "./MoreMenu/menuPositioning";
import { useMenuKeyboardNavigation } from "./MoreMenu/useMenuKeyboardNavigation";
import { EVENT_LOCATE_FILE } from "./MoreMenu/constants";
import type { MoreMenuVariant } from "./MoreMenu/constants";

export type { MoreMenuVariant } from "./MoreMenu/constants";

export interface MoreMenuProps {
  track?: Track | undefined;
  driveItem?: DriveItem;
  token?: string | null | undefined;
  currentFolderId?: string;
  currentFolderName?: string;
  folderHistory?: { id: string; name: string }[];
  onRefresh?: () => void;
  onRemoveItem?: ((id: string) => void) | undefined;
  forceOpen?: boolean;
  onClose?: () => void;
  anchorPoint?: { x: number; y: number } | null;
  onOpenChange?: (isOpen: boolean) => void;
  onSelectMultiple?: () => void;
  isPlayerBarMode?: boolean;
  variant?: MoreMenuVariant | undefined;
  /** True while browsing a shared root: gates Move/Delete/Download per item. */
  sharedContext?: boolean | undefined;
  isBulkSelected?: boolean | undefined;
  onBulkMoveClick?: (() => void) | undefined;
  onBulkDeleteClick?: (() => void) | undefined;
  /** Download the whole current selection (files and/or folders). Wired
   * only by the explorer rows; everywhere else the per-row Download
   * (single file) is the only download action. */
  onBulkDownloadClick?: (() => void) | undefined;
  /** Bulk Telegram selection actions wired by the explorer rows. */
  onBulkAddToQueueClick?: (() => void) | undefined;
  onBulkAddToPlaylist?: ((playlistId: string) => Promise<void>) | undefined;
  onBulkCopyClick?: (() => void) | undefined;
  onBulkCopyToTelegramClick?: (() => void) | undefined;
  onRemoveFromQueue?: (() => void) | undefined;
  disableRemoveFromQueue?: boolean | undefined;
  onRemoveFolderFromQueue?: (() => void) | undefined;
  queueFolder?: { id: string; name: string } | undefined;
  onRemoveFromPlaylist?: (() => void) | undefined;
  // Sidebar playlist menu (variant="sidebarPlaylist"): the playlist the menu
  // manages. The actions receive no inferred context — the caller binds them
  // to this exact object.
  playlist?: Playlist | undefined;
  onRenamePlaylist?: (() => void) | undefined;
  onDeletePlaylist?: (() => void) | undefined;
  onTogglePinPlaylist?: (() => void) | undefined;
  // PlayerBar variant only: the queue toggle lives inside this menu (checked
  // row). Other variants never receive these props.
  isQueueOpen?: boolean | undefined;
  onToggleQueue?: (() => void) | undefined;
}

export function MoreMenu({
  track,
  driveItem,
  token,
  currentFolderId,
  currentFolderName,
  folderHistory,
  onRefresh,
  onRemoveItem,
  forceOpen,
  onClose,
  anchorPoint,
  onOpenChange,
  onSelectMultiple,
  isPlayerBarMode,
  variant,
  sharedContext,
  isBulkSelected,
  onBulkMoveClick,
  onBulkDeleteClick,
  onBulkDownloadClick,
  onBulkAddToQueueClick,
  onBulkAddToPlaylist,
  onBulkCopyClick,
  onBulkCopyToTelegramClick,
  onRemoveFromQueue,
  disableRemoveFromQueue,
  onRemoveFolderFromQueue,
  queueFolder,
  onRemoveFromPlaylist,
  playlist,
  onRenamePlaylist,
  onDeletePlaylist,
  onTogglePinPlaylist,
  isQueueOpen,
  onToggleQueue,
}: MoreMenuProps) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [showCopyScreen, setShowCopyScreen] = useState(false);
  const [showTelegramCopyDialog, setShowTelegramCopyDialog] = useState(false);
  const googleConnected = useAuthStore((state) => state.googleConnected);
  const authToken = useAuthStore((state) => state.accessToken);
  const menuRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [buttonRect, setButtonRect] = useState<DOMRect | null>(null);
  const [openUpwards, setOpenUpwards] = useState(true);

  const isMenuOpen = isOpen || forceOpen;
  // Why: 'recent' is a third curated mode for the Recent Files view (Delete +
  // Download Song + Add to Playlist + Navigate). isPlayerBarMode stays as the
  // legacy switch so PlayerBar does not need to change its call site.
  const mode: MoreMenuVariant =
    variant ?? (isPlayerBarMode ? "playerbar" : "default");

  // -- Hooks --
  const {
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
  } = useMenuDownload(t);

  const {
    isDeleting,
    showDeleteConfirm,
    setShowDeleteConfirm,
    deleteDriveItem,
    handleDelete,
    openDeleteConfirm,
  } = useMenuDelete(t);

  const { isAddingToQueue, handleAddToQueueClick } = useMenuAddToQueue(t);
  const manifestDelete = useMenuManifestDelete(t);

  const menuPlaylists = useMenuPlaylists(!!isMenuOpen, t);
  const { showPlaylistsSubmenu, setShowPlaylistsSubmenu } = menuPlaylists;

  const { showMoveScreen, setShowMoveScreen, handleMove } = useMenuMove({
    driveItem,
    token,
    currentFolderId,
    onRemoveItem,
    onRefresh,
    onClose,
    setIsOpen,
  });

  const { closeMenu } = useMoreMenuEvents({
    isMenuOpen,
    setIsOpen,
    onClose,
    menuRef,
    dropdownRef,
    setShowPlaylistsSubmenu,
    // APG focus return only for menus opened from the trigger; the
    // anchor/context-menu path (SongCard right-click) keeps its own focus.
    restoreFocus: !forceOpen && !anchorPoint,
  });

  const { setPendingFocus, handleMenuKeyDown } = useMenuKeyboardNavigation({
    isMenuOpen,
    dropdownRef,
    closeMenu,
    showPlaylistsSubmenu,
    setShowPlaylistsSubmenu,
  });

  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  // DEV-only debug trigger (Ctrl+Shift+D panel → "Loading / MainContent"):
  // a fake download completion message, rendered through the exact
  // DownloadToast portal the real download flow uses. onDebugEvent no-ops
  // in production builds; the listener never runs there.
  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.DOWNLOAD_TOAST, (detail) => {
      setDownloadMessage(detail.message);
    });
  }, [setDownloadMessage]);

  const subjectTrack = track ?? driveItem?.trackInfo;
  const manifestSubjectTrack =
    subjectTrack !== undefined &&
    subjectTrack.telegramManifest !== undefined &&
    parseTelegramManifestTrackId(subjectTrack.id) !== null
      ? subjectTrack
      : undefined;
  const isTelegramSubject =
    subjectTrack !== undefined && isTelegramTrack(subjectTrack);
  const googleToken = googleConnected ? (token ?? authToken ?? null) : null;
  const canCopyToGoogle = isTelegramSubject && googleToken !== null;
  const isBulkTelegram =
    isBulkSelected === true &&
    subjectTrack !== undefined &&
    isTelegramTrack(subjectTrack);

  const handleAddToQueueClickLocal = (
    e: React.MouseEvent,
    item: DriveItem | undefined,
    subjectTrackArg: Track | undefined,
    subjectToken: string | null | undefined,
    setOpen: (o: boolean) => void,
    onCloseArg?: () => void,
  ) => {
    if (
      isBulkTelegram &&
      onBulkAddToQueueClick !== undefined &&
      subjectTrackArg !== undefined &&
      isTelegramTrack(subjectTrackArg)
    ) {
      e.stopPropagation();
      setOpen(false);
      onCloseArg?.();
      onBulkAddToQueueClick();
      return;
    }
    handleAddToQueueClick(
      e,
      item,
      subjectTrackArg,
      subjectToken,
      setOpen,
      onCloseArg,
    );
  };

  const handleAddToPlaylist = async (
    e: React.MouseEvent,
    playlistId: string,
    subjectTrackArg: Track | undefined,
    setOpen: (o: boolean) => void,
    onCloseArg?: () => void,
  ) => {
    if (
      isBulkTelegram &&
      onBulkAddToPlaylist !== undefined &&
      subjectTrackArg !== undefined &&
      isTelegramTrack(subjectTrackArg)
    ) {
      e.stopPropagation();
      setOpen(false);
      onCloseArg?.();
      await onBulkAddToPlaylist(playlistId);
      return;
    }
    await menuPlaylists.handleAddToPlaylist(
      e,
      playlistId,
      subjectTrackArg,
      setOpen,
      onCloseArg,
    );
  };

  const handleCopyToGoogleClick = () => {
    if (!canCopyToGoogle) return;
    if (isBulkSelected && onBulkCopyClick) {
      onBulkCopyClick();
      return;
    }
    setShowCopyScreen(true);
  };

  const driveTelegramFile: DriveToTelegramFileInput | null =
    driveItem !== undefined ? driveToTelegramFileInputForItem(driveItem) : null;
  const driveTelegramFolder =
    driveItem !== undefined && isDriveToTelegramFolderItem(driveItem)
      ? driveItem
      : null;
  const canCopyToTelegram =
    driveTelegramFile !== null || driveTelegramFolder !== null;
  const handleCopyToTelegramClick = () => {
    if (!canCopyToTelegram) return;
    if (isBulkSelected && onBulkCopyToTelegramClick) {
      onBulkCopyToTelegramClick();
      return;
    }
    setShowTelegramCopyDialog(true);
  };
  const handleCopyToTelegramTarget = (target: DriveToTelegramTarget) => {
    setShowTelegramCopyDialog(false);
    if (driveItem === undefined) return;
    if (driveTelegramFile !== null) {
      try {
        enqueueDriveToTelegramCopies(
          [{ ...driveTelegramFile, target }],
          driveItem.parentId ?? "",
        );
        requestUploadPanel();
      } catch (err: unknown) {
        void captureError({
          level: "error",
          source: "MoreMenu",
          message: `copy-to-telegram-enqueue-failed:${
            err instanceof Error ? err.name : typeof err
          }`,
        });
        showErrorToast(t("menu.copy_failed"));
      }
      return;
    }
    if (driveTelegramFolder === null) return;
    if (googleToken === null) {
      showErrorToast(t("drive_to_telegram.sign_in_required"));
      return;
    }
    const folder = driveTelegramFolder;
    void (async () => {
      try {
        const summary = await copyDriveToTelegramFolder(
          googleToken,
          folder,
          target,
          folder.parentId ?? "",
        );
        showDriveToTelegramFolderCopySummary(t, summary);
        if (summary.queued > 0) requestUploadPanel();
      } catch (err: unknown) {
        void captureError({
          level: "warn",
          source: "MoreMenu",
          message: `copy-to-telegram-folder-failed:${
            err instanceof Error ? err.name : typeof err
          }`,
        });
        showErrorToast(t("drive_to_telegram.folder_scan_failed"));
      }
    })();
  };

  const handleCopySelectFolder = (folderId: string) => {
    setShowCopyScreen(false);
    setIsOpen(false);
    onClose?.();
    const input = subjectTrack ? telegramCopyInputForTrack(subjectTrack) : null;
    if (input === null) return;
    try {
      enqueueTelegramCopyTracks([input], folderId);
      requestUploadPanel();
    } catch (err: unknown) {
      void captureError({
        level: "error",
        source: "MoreMenu",
        message: `copy-to-google-enqueue-failed:${
          err instanceof Error ? err.name : typeof err
        }`,
      });
      showErrorToast(t("menu.copy_failed"));
    }
  };

  const handleNavigateClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (track) {
      window.dispatchEvent(
        new CustomEvent(EVENT_LOCATE_FILE, {
          detail: {
            fileId: track.id,
            parentId: track.parentId,
            parentName: track.parentName,
            ...(typeof track.topicId === "number"
              ? { topicId: track.topicId }
              : {}),
          },
        }),
      );
    } else if (queueFolder) {
      // Queue is not a Drive browser: the locate flow fetches the parent
      // chain itself from fileId (useLocateFile), so a folder row only needs
      // its own id.
      window.dispatchEvent(
        new CustomEvent(EVENT_LOCATE_FILE, {
          detail: { fileId: queueFolder.id },
        }),
      );
    } else if (driveItem !== undefined) {
      window.dispatchEvent(
        new CustomEvent(EVENT_LOCATE_FILE, {
          detail: { fileId: driveItem.id },
        }),
      );
    } else {
      return;
    }
    setIsOpen(false);
    onClose?.();
  };

  const renderMenuContent = () => (
    <MoreMenuContent
      mode={mode}
      subject={{ track, driveItem, token, queueFolder, playlist }}
      actions={{
        handleDownloadClick,
        handleNavigateClick,
        handleAddToQueueClick: handleAddToQueueClickLocal,
        handleAddToPlaylist,
        openDeleteConfirm,
      }}
      variantActions={{
        onSelectMultiple,
        onRemoveFromPlaylist,
        onRemoveFromQueue,
        onRemoveFolderFromQueue,
        onRenamePlaylist,
        onDeletePlaylist,
        onTogglePinPlaylist,
        onToggleQueue,
        onBulkMoveClick,
        onBulkDeleteClick,
        onBulkDownloadClick,
        onCopyToGoogleClick: canCopyToGoogle
          ? handleCopyToGoogleClick
          : undefined,
        onCopyToTelegramClick: canCopyToTelegram
          ? handleCopyToTelegramClick
          : undefined,
        onDeleteManifestClick:
          manifestSubjectTrack !== undefined
            ? () => {
                manifestDelete.openDeleteConfirm(manifestSubjectTrack);
              }
            : undefined,
        setShowMoveScreen,
      }}
      flags={{
        isAddingToQueue,
        disableRemoveFromQueue,
        isBulkSelected,
        isQueueOpen,
        sharedContext,
      }}
      playlists={menuPlaylists}
      close={{ setIsOpen, onClose }}
      t={t}
    />
  );

  return (
    <div
      className="relative"
      ref={menuRef}
      role="presentation"
      onClick={(e) => {
        e.stopPropagation();
      }}
    >
      <MoreMenuTrigger
        isOpen={isOpen}
        isMenuOpen={isMenuOpen}
        isDownloadingFile={isDownloadingFile}
        large={isPlayerBarMode}
        onToggle={() => {
          setIsOpen(!isOpen);
        }}
        onMeasure={(rect) => {
          setButtonRect(rect);
          setOpenUpwards(shouldOpenUpwards(rect));
        }}
        onArrowOpen={(position) => {
          setPendingFocus(position);
          setIsOpen(true);
        }}
      />

      {isMenuOpen &&
        createPortal(
          <div
            ref={dropdownRef}
            role="menu"
            aria-label={t("common.more_actions")}
            tabIndex={-1}
            className={`fixed z-[9999] w-60 bg-white dark:bg-[#2a2b2f] rounded-xl shadow-lg p-1.5 flex flex-col transition-all animate-in fade-in zoom-in-95 duration-200 border border-transparent ring-0 outline-none ${anchorPoint ? "" : openUpwards ? "origin-bottom-right" : "origin-top-right"}`}
            style={getContextMenuStyle({
              anchorPoint,
              buttonRect,
              openUpwards,
            })}
            onClick={(e) => {
              e.stopPropagation();
            }}
            onKeyDown={handleMenuKeyDown}
            onContextMenu={(e) => {
              e.stopPropagation();
              e.preventDefault();
            }}
          >
            {renderMenuContent()}
          </div>,
          document.body,
        )}

      {createPortal(
        <DownloadDialog
          show={showDownloadDialog}
          isDownloadingFile={isDownloadingFile}
          downloadFileName={downloadFileName}
          setDownloadFileName={setDownloadFileName}
          onClose={() => {
            setShowDownloadDialog(false);
          }}
          onConfirm={() => {
            void executeDownload();
          }}
          downloadProgress={downloadProgress}
          downloadPaused={downloadPaused}
          onCancelDownload={() => {
            void cancelDownload();
          }}
          onPauseDownload={() => {
            void pauseDownload();
          }}
          onResumeDownload={() => {
            void resumeDownload();
          }}
          t={t}
        />,
        document.body,
      )}

      {/* Toast Notification */}
      {downloadMessage && (
        <DownloadToast message={downloadMessage} kind={downloadMessageKind} />
      )}

      {createPortal(
        <DeleteConfirmDialog
          show={showDeleteConfirm}
          isDeleting={isDeleting}
          driveItem={deleteDriveItem}
          onClose={() => {
            setShowDeleteConfirm(false);
          }}
          onConfirm={() => {
            void handleDelete(
              token,
              setIsOpen,
              onClose,
              onRemoveItem,
              onRefresh,
            );
          }}
          t={t}
        />,
        document.body,
      )}

      {/* Move Folder Selection Screen */}
      {showMoveScreen &&
        token &&
        createPortal(
          <FolderSelectionScreen
            token={token}
            onSelectFolder={(folderId) => {
              void handleMove(folderId);
            }}
            onCancel={() => {
              setShowMoveScreen(false);
              // APG focus return for the per-row path: the picker opened from
              // a menu item whose unmount left focus on body, so the
              // FolderSelectionScreen restore is a no-op here — put focus
              // back on this row's ⋯ trigger.
              menuRef.current
                ?.querySelector<HTMLButtonElement>(
                  'button[aria-haspopup="menu"]',
                )
                ?.focus();
            }}
            initialFolderId={currentFolderId || ROOT_FOLDER_ID}
            initialFolderName={currentFolderName}
            initialFolderHistory={folderHistory}
            title={t("drive.move_to")}
            subtitle={`${t("drive.move_item_desc")} ${driveItem?.title ?? ""}`}
            searchModesEnabled
          />,
          document.body,
        )}

      {showTelegramCopyDialog &&
        createPortal(
          <DriveToTelegramDialog
            onSelect={handleCopyToTelegramTarget}
            onCancel={() => {
              setShowTelegramCopyDialog(false);
            }}
          />,
          document.body,
        )}

      {createPortal(
        <TelegramManifestDeleteDialog
          show={manifestDelete.showDeleteConfirm}
          isDeleting={manifestDelete.isDeleting}
          target={manifestDelete.target}
          onClose={() => {
            manifestDelete.setShowDeleteConfirm(false);
          }}
          onConfirm={() => {
            void manifestDelete.handleDelete();
          }}
          t={t}
        />,
        document.body,
      )}

      {/* Copy to Google Drive picker: Telegram tracks only, Google folders only. */}
      {showCopyScreen &&
        googleToken &&
        subjectTrack &&
        isTelegramSubject &&
        createPortal(
          <FolderSelectionScreen
            token={googleToken}
            onSelectFolder={(folderId) => {
              handleCopySelectFolder(folderId);
            }}
            onCancel={() => {
              setShowCopyScreen(false);
              menuRef.current
                ?.querySelector<HTMLButtonElement>(
                  'button[aria-haspopup="menu"]',
                )
                ?.focus();
            }}
            startAtDriveRoot
            title={t("menu.copy_to")}
            subtitle={`${t("menu.copy_to_desc")} ${
              subjectTrack.originalName ?? subjectTrack.title
            }`}
            searchModesEnabled
          />,
          document.body,
        )}
    </div>
  );
}

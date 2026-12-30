import {
  Copy,
  Square,
  SquareCheckBig,
  FolderOutput,
  ListPlus,
  Trash2,
  LoaderCircle,
  Download,
  Send,
} from "lucide-react";
import { useTranslation } from "react-i18next";

interface SelectionToolbarProps {
  isSelectionMode: boolean;
  selectedCount: number;
  totalCount: number;
  isBulkOperating: boolean;
  onToggleSelectAll: () => void;
  onBulkMoveClick: () => void;
  onBulkDeleteClick: () => void;
  /** Download exactly what is selected (files and/or folders). */
  onBulkDownloadClick: () => void;
  /** While a bulk download runs, the same button cancels it. */
  onBulkDownloadCancel: () => void;
  isBulkDownloading: boolean;
  /** Shared-context capability gating: false hides the action entirely. */
  showMove?: boolean;
  showDelete?: boolean;
  showDownload?: boolean;
  showAddToQueue?: boolean;
  onBulkAddToQueueClick?: (() => void) | undefined;
  showCopyToGoogle?: boolean;
  onBulkCopyClick?: (() => void) | undefined;
  showCopyToTelegram?: boolean;
  onBulkCopyToTelegramClick?: (() => void) | undefined;
}

export function SelectionToolbar({
  isSelectionMode,
  selectedCount,
  totalCount,
  isBulkOperating,
  onToggleSelectAll,
  onBulkMoveClick,
  onBulkDeleteClick,
  onBulkDownloadClick,
  onBulkDownloadCancel,
  isBulkDownloading,
  showMove = true,
  showDelete = true,
  showDownload = true,
  showAddToQueue = false,
  onBulkAddToQueueClick,
  showCopyToGoogle = false,
  onBulkCopyClick,
  showCopyToTelegram = false,
  onBulkCopyToTelegramClick,
}: SelectionToolbarProps) {
  const { t } = useTranslation();

  if (!isSelectionMode) return null;

  const allSelected = totalCount > 0 && selectedCount === totalCount;
  const selectAllLabel = allSelected
    ? t("queue.unselect_all")
    : t("drive.select_all");

  return (
    <div className="flex items-center gap-3 animate-in fade-in slide-in-from-right-4 duration-300">
      <button
        onClick={onToggleSelectAll}
        aria-label={selectAllLabel}
        disabled={totalCount === 0 || isBulkOperating}
        className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-[#1a1b1e] hover:bg-gray-50 dark:hover:bg-[#25262a] rounded-lg transition-colors shadow-sm active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {allSelected ? (
          <Square className="w-4 h-4" />
        ) : (
          <SquareCheckBig className="w-4 h-4" />
        )}
        <span className="hidden sm:inline">{selectAllLabel}</span>
      </button>

      {showMove && (
        <button
          onClick={onBulkMoveClick}
          aria-label={t("drive.bulk_move")}
          disabled={selectedCount === 0 || isBulkOperating}
          className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-[#1a1b1e] hover:bg-gray-50 dark:hover:bg-[#25262a] rounded-lg transition-colors shadow-sm active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <FolderOutput className="w-4 h-4" />
          <span className="hidden sm:inline">{t("drive.bulk_move")}</span>
        </button>
      )}

      {showAddToQueue && (
        <button
          onClick={onBulkAddToQueueClick}
          aria-label={t("menu.add_to_queue")}
          disabled={selectedCount === 0 || isBulkOperating}
          className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-[#1a1b1e] hover:bg-gray-50 dark:hover:bg-[#25262a] rounded-lg transition-colors shadow-sm active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <ListPlus className="w-4 h-4" />
          <span className="hidden sm:inline">{t("menu.add_to_queue")}</span>
        </button>
      )}

      {showCopyToGoogle && (
        <button
          onClick={onBulkCopyClick}
          aria-label={t("menu.copy_to")}
          disabled={selectedCount === 0 || isBulkOperating}
          className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-[#1a1b1e] hover:bg-gray-50 dark:hover:bg-[#25262a] rounded-lg transition-colors shadow-sm active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Copy className="w-4 h-4" />
          <span className="hidden sm:inline">{t("menu.copy_to")}</span>
        </button>
      )}

      {showCopyToTelegram && (
        <button
          onClick={onBulkCopyToTelegramClick}
          aria-label={t("menu.copy_to_telegram")}
          disabled={selectedCount === 0 || isBulkOperating}
          className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-[#1a1b1e] hover:bg-gray-50 dark:hover:bg-[#25262a] rounded-lg transition-colors shadow-sm active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Send className="w-4 h-4" />
          <span className="hidden sm:inline">{t("menu.copy_to_telegram")}</span>
        </button>
      )}

      {showDownload && (
        <button
          onClick={
            isBulkDownloading ? onBulkDownloadCancel : onBulkDownloadClick
          }
          aria-label={isBulkDownloading ? t("menu.cancel") : t("menu.download")}
          disabled={selectedCount === 0 && !isBulkDownloading}
          className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-[#1a1b1e] hover:bg-gray-50 dark:hover:bg-[#25262a] rounded-lg transition-colors shadow-sm active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isBulkDownloading ? (
            <LoaderCircle className="w-4 h-4 animate-spin" />
          ) : (
            <Download className="w-4 h-4" />
          )}
          <span className="hidden sm:inline">
            {isBulkDownloading ? t("menu.cancel") : t("menu.download")}
          </span>
        </button>
      )}

      {showDelete && (
        <button
          onClick={onBulkDeleteClick}
          aria-label={t("drive.delete")}
          disabled={selectedCount === 0 || isBulkOperating}
          className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors shadow-sm active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isBulkOperating ? (
            <LoaderCircle className="w-4 h-4 animate-spin" />
          ) : (
            <Trash2 className="w-4 h-4" />
          )}
          <span className="hidden sm:inline">{t("drive.delete")}</span>
        </button>
      )}
    </div>
  );
}

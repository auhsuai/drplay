import { useEffect, useRef } from "react";
import { X, Download, Pause, Play } from "lucide-react";
import { formatBytes } from "../../../utils/formatBytes";
import type { DownloadProgressState } from "../../../utils/fileDownload";
import { MODAL_BACKDROP_CLASS, ModalPortal } from "../ModalPortal";

interface DownloadDialogProps {
  show: boolean;
  isDownloadingFile: boolean;
  /** Controlled file name; pre-filled with `title - artist` when the
   * dialog opens and editable until the download starts. It is what
   * `executeDownload` saves under. */
  downloadFileName: string;
  setDownloadFileName: (name: string) => void;
  onClose: () => void;
  onConfirm: () => void;
  t: import("i18next").TFunction;
  /** Live progress while a download runs; `null` before it starts. */
  downloadProgress?: DownloadProgressState | null;
  downloadPaused?: boolean;
  onCancelDownload?: () => void;
  onPauseDownload?: () => void;
  onResumeDownload?: () => void;
}

export function DownloadDialog({
  show,
  isDownloadingFile,
  downloadFileName,
  setDownloadFileName,
  onClose,
  onConfirm,
  t,
  downloadProgress = null,
  downloadPaused = false,
  onCancelDownload,
  onPauseDownload,
  onResumeDownload,
}: DownloadDialogProps) {
  // Focus the file-name input when it opens (it is the primary action
  // surface), and remember the invoker so focus returns on close/unmount
  // (APG dialog-modal). Deliberately ONE effect with hooks above the early
  // return: the invoker snapshot must be taken BEFORE focus moves into the
  // dialog.
  const dialogRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!show) return;
    const invoker =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    // The input is disabled while a download runs, so fall back to Cancel
    // (ConfirmDialog pattern) and finally to the dialog itself.
    const input = nameInputRef.current;
    if (input && !input.disabled) {
      input.focus();
    } else if (cancelRef.current) {
      cancelRef.current.focus();
    } else {
      dialogRef.current?.focus();
    }
    return () => {
      if (
        invoker &&
        invoker !== document.body &&
        invoker !== document.documentElement &&
        invoker.isConnected
      ) {
        invoker.focus();
      }
    };
  }, [show]);

  // Escape closes the dialog (it no longer cancels the transfer: the
  // download keeps running in the background, same as the X button and a
  // backdrop click). Window CAPTURE: as the innermost overlay the dialog
  // must swallow the press before the document (menu) and window (drawer)
  // listeners run, so no layer behind a modal reacts to Esc (APG
  // dialog-modal). Capture on window also fires for events dispatched on
  // window itself, so existing window-target tests stay valid.
  useEffect(() => {
    if (!show) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [show, onClose]);

  if (!show) return null;

  return (
    <ModalPortal>
      <div
        className={`${MODAL_BACKDROP_CLASS} px-4`}
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="download-title"
          ref={dialogRef}
          tabIndex={-1}
          className="bg-white dark:bg-[#1a1b1e] rounded-2xl p-6 w-full max-w-md shadow-2xl flex flex-col gap-5 animate-in zoom-in-95 duration-200 outline-none"
        >
          <div className="flex items-center justify-between">
            <h3
              id="download-title"
              className="text-lg font-bold text-gray-900 dark:text-white"
            >
              {t("menu.download_title")}
            </h3>
            <button
              aria-label={t("common.close")}
              onClick={() => {
                onClose();
              }}
              className="text-gray-400 hover:text-gray-900 dark:hover:text-white p-1 rounded-full transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* The rename field is the primary surface: the name is
            pre-filled (`title - artist`) and editable until the download
            starts, when it turns read-only so the on-disk name cannot
            drift from the one already in flight. */}
          <div className="flex flex-col gap-2">
            <label
              htmlFor="download-file-name"
              className="text-sm font-medium text-gray-700 dark:text-gray-300"
            >
              {t("menu.file_name")}
            </label>
            <input
              id="download-file-name"
              ref={nameInputRef}
              type="text"
              value={downloadFileName}
              onChange={(e) => {
                setDownloadFileName(e.target.value);
              }}
              disabled={isDownloadingFile}
              spellCheck={false}
              className="w-full bg-gray-100 dark:bg-[#25262a] hover:bg-gray-200/70 dark:hover:bg-[#2c2d32] focus:bg-gray-200 dark:focus:bg-[#2c2d32] text-gray-900 dark:text-white text-sm rounded-xl px-4 py-3 outline-none transition-all duration-300 placeholder:text-gray-400 dark:placeholder:text-gray-500 disabled:opacity-60"
            />
          </div>

          {isDownloadingFile && downloadProgress && (
            <div
              className="flex flex-col gap-2"
              role="status"
              aria-label={t("menu.downloading")}
            >
              <div className="flex items-center justify-between text-sm text-gray-700 dark:text-gray-300">
                <span>
                  {downloadProgress.stage === "cooldown"
                    ? t("menu.download_cooldown", {
                        seconds: downloadProgress.cooldownRemainingSecs ?? 0,
                      })
                    : downloadProgress.stage === "verifying"
                      ? t("menu.download_verifying")
                      : downloadPaused
                        ? t("menu.download_paused")
                        : t("menu.downloading")}
                </span>
                {downloadProgress.stage !== "cooldown" && (
                  <span>
                    {downloadProgress.percent !== undefined
                      ? `${String(downloadProgress.percent)}%`
                      : formatBytes(downloadProgress.downloaded)}
                  </span>
                )}
              </div>
              {downloadProgress.stage !== "cooldown" && (
                <>
                  <div className="w-full h-2 rounded-full bg-gray-200 dark:bg-[#2c2d32] overflow-hidden">
                    <div
                      className="h-full bg-brand-primary rounded-full transition-all duration-200"
                      style={{
                        width:
                          downloadProgress.percent !== undefined
                            ? `${String(downloadProgress.percent)}%`
                            : "100%",
                      }}
                    />
                  </div>
                  <div className="text-xs text-gray-500 dark:text-gray-400">
                    {downloadProgress.total !== undefined
                      ? `${formatBytes(downloadProgress.downloaded)} / ${formatBytes(downloadProgress.total)}`
                      : formatBytes(downloadProgress.downloaded)}
                    {downloadProgress.speedBytesPerSec !== undefined &&
                      downloadProgress.stage === "downloading" &&
                      !downloadPaused &&
                      ` · ${formatBytes(downloadProgress.speedBytesPerSec)}/s`}
                  </div>
                </>
              )}
            </div>
          )}

          <div className="flex items-center justify-end gap-3 mt-2">
            {isDownloadingFile ? (
              <>
                <button
                  onClick={() => {
                    if (downloadPaused) {
                      onResumeDownload?.();
                    } else {
                      onPauseDownload?.();
                    }
                  }}
                  className="px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors flex items-center gap-2"
                >
                  {downloadPaused ? (
                    <Play className="w-4 h-4" />
                  ) : (
                    <Pause className="w-4 h-4" />
                  )}
                  <span>
                    {downloadPaused
                      ? t("menu.download_resume")
                      : t("menu.download_pause")}
                  </span>
                </button>
                <button
                  onClick={() => {
                    onClose();
                  }}
                  className="px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors"
                >
                  {t("menu.download_close")}
                </button>
                <button
                  onClick={() => {
                    onCancelDownload?.();
                  }}
                  className="px-5 py-2.5 text-sm font-medium text-white bg-red-500 hover:bg-red-600 rounded-xl shadow-md shadow-red-500/20 transition-all"
                >
                  {t("menu.cancel")}
                </button>
              </>
            ) : (
              <>
                <button
                  ref={cancelRef}
                  onClick={() => {
                    onClose();
                  }}
                  className="px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors"
                >
                  {t("menu.cancel")}
                </button>
                <button
                  onClick={onConfirm}
                  disabled={!downloadFileName.trim()}
                  className="px-5 py-2.5 text-sm font-medium text-white bg-brand-primary hover:bg-blue-600 rounded-xl shadow-md shadow-blue-500/20 hover:shadow-lg hover:shadow-blue-500/30 transition-all flex items-center gap-2 disabled:opacity-50"
                >
                  <Download className="w-4 h-4" />
                  <span>{t("menu.confirm_download")}</span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}

import { useEffect, useRef } from "react";
import { LoaderCircle, Trash2 } from "lucide-react";
import type { TFunction } from "i18next";
import type { ManifestDeleteTarget } from "../../../hooks/useMenuManifestDelete";
import { MODAL_BACKDROP_CLASS, ModalPortal } from "../ModalPortal";

interface TelegramManifestDeleteDialogProps {
  show: boolean;
  isDeleting: boolean;
  target: ManifestDeleteTarget | null;
  onClose: () => void;
  onConfirm: () => void;
  t: TFunction;
}

export function TelegramManifestDeleteDialog({
  show,
  isDeleting,
  target,
  onClose,
  onConfirm,
  t,
}: TelegramManifestDeleteDialogProps) {
  useEffect(() => {
    if (!show) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (!isDeleting) onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [show, onClose, isDeleting]);

  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!show) return;
    const invoker =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    cancelRef.current?.focus();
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

  if (!show) return null;
  const parts = target?.partCount ?? 0;

  return (
    <ModalPortal>
      <div
        className={`${MODAL_BACKDROP_CLASS} px-4`}
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget && !isDeleting) onClose();
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="manifest-delete-title"
          className="bg-white dark:bg-[#1a1b1e] rounded-2xl p-6 w-full max-w-sm shadow-2xl flex flex-col gap-4 animate-in zoom-in-95 duration-200"
        >
          <div className="flex flex-col gap-2">
            <h3
              id="manifest-delete-title"
              className="text-lg font-bold text-gray-900 dark:text-white"
            >
              {t("telegram.manifest.delete_title")}
            </h3>
            <p className="text-sm font-medium text-gray-700 dark:text-gray-300 break-words">
              {target?.title}
            </p>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {t("telegram.manifest.delete_confirm", {
                parts,
                total: parts + 1,
              })}
            </p>
          </div>
          <div className="flex items-center justify-end gap-3 mt-2">
            <button
              ref={cancelRef}
              type="button"
              onClick={onClose}
              disabled={isDeleting}
              className="px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors disabled:opacity-50"
            >
              {t("menu.cancel")}
            </button>
            <button
              type="button"
              data-testid="manifest-delete-confirm"
              onClick={onConfirm}
              disabled={isDeleting}
              className="px-5 py-2.5 text-sm font-medium text-white bg-red-500 hover:bg-red-600 rounded-xl shadow-md transition-all flex items-center gap-2 disabled:opacity-50"
            >
              {isDeleting ? (
                <LoaderCircle className="w-4 h-4 animate-spin" />
              ) : (
                <Trash2 className="w-4 h-4" />
              )}
              <span>
                {isDeleting
                  ? t("telegram.manifest.deleting")
                  : t("telegram.manifest.delete_confirm_button")}
              </span>
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}

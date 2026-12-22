import type { RefObject } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

interface TrashDialogHeaderProps {
  closeButtonRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}

export function TrashDialogHeader({
  closeButtonRef,
  onClose,
}: TrashDialogHeaderProps) {
  const { t } = useTranslation();
  // Header — title + the 30-day note, Close on the right
  return (
    <div className="px-6 py-4 flex items-start justify-between shrink-0 bg-gray-50/50 dark:bg-[#1a1b1e]/50">
      <div className="min-w-0">
        <h1
          id="trash-title"
          className="text-lg font-bold text-gray-900 dark:text-white"
        >
          {t("settings.trash")}
        </h1>
        <p className="text-xs text-gray-500 mt-0.5">
          {t("settings.trash_warning")}
        </p>
      </div>
      <button
        ref={closeButtonRef}
        onClick={onClose}
        aria-label={t("common.close")}
        className="p-2 text-gray-400 hover:text-gray-900 dark:hover:text-white rounded-full transition-colors"
      >
        <X className="w-5 h-5" />
      </button>
    </div>
  );
}

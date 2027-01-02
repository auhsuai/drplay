import { Folder } from "lucide-react";
import type { FolderVisitEntry } from "../../utils/history";
import { useTranslation } from "react-i18next";
import { PinBadge } from "../components/PinBadge";
import { useKeyboardCardActivationEnabled } from "../../hooks/useKeyboardCardActivation";

// One "Jump Back In" folder card, extracted verbatim from HomeTab.tsx.
// Desktop has no mobile snap wrapper — the DOM is byte-identical to the
// inline JSX it replaced.
export function RecentFolderCard({
  folder,
  onOpenFolder,
  isPinned = false,
}: {
  folder: FolderVisitEntry;
  onOpenFolder: (id: string, name: string) => void;
  isPinned?: boolean | undefined;
}) {
  const { t } = useTranslation();
  const keyboardCardNavEnabled = useKeyboardCardActivationEnabled();
  return (
    <div
      role="button"
      tabIndex={keyboardCardNavEnabled ? 0 : -1}
      data-keyboard-card-nav={keyboardCardNavEnabled ? undefined : "off"}
      onClick={() => {
        onOpenFolder(folder.id, folder.name);
      }}
      onKeyDown={
        keyboardCardNavEnabled
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpenFolder(folder.id, folder.name);
              }
            }
          : undefined
      }
      className="group w-full rounded-2xl cursor-pointer"
    >
      <div className="p-3.5 rounded-2xl transition-all duration-300 flex items-center gap-4 active:scale-[0.98] w-full bg-[#F8F9FA] dark:bg-[#202124] hover:bg-white dark:hover:bg-[#2a2b2f] hover:shadow-lg hover:shadow-black/5 group-hover:-translate-y-1">
        <div className="relative w-12 h-12 rounded-lg flex items-center justify-center shrink-0 overflow-hidden transition-colors bg-amber-100 dark:bg-amber-900/30 text-amber-500">
          <Folder className="w-6 h-6" fill="currentColor" />
          {isPinned && <PinBadge />}
        </div>
        <div className="overflow-hidden flex-1 flex flex-col justify-center">
          <h3
            className="font-semibold text-[15px] transition-colors truncate leading-tight mb-0.5 text-gray-800 dark:text-gray-200 group-hover:text-brand-text"
            title={folder.name}
          >
            {folder.name}
          </h3>
          <div className="flex items-center gap-2 text-[13px] text-gray-500 dark:text-gray-400 mt-0.5 min-w-0">
            <span className="truncate">{t("drive.folders")}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

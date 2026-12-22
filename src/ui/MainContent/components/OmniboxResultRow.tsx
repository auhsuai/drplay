import { CircleAlert, Folder, FolderPlus, Music, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import { OMNIBOX_ERROR_I18N_KEYS } from "../../../omnibox/omniboxErrorKeys";
import { canPlayOmniboxTarget } from "../../../omnibox/omniboxActions";
import type {
  OmniboxErrorCode,
  OmniboxTarget,
} from "../../../omnibox/resolveOmnibox";

interface OmniboxResultRowProps {
  target: OmniboxTarget | null;
  errorCode: OmniboxErrorCode | null;
  onActivate: () => void;
  onPlay: () => void;
  onAddToRoot: () => void;
}

function hasAddRootAction(target: OmniboxTarget): boolean {
  return (
    (target.kind === "drive-folder" || target.kind === "drive-file") &&
    !target.inRoot &&
    target.addRoot !== undefined
  );
}

function displayNameFor(target: OmniboxTarget): string {
  if (target.kind === "telegram-track") {
    return target.originalName.trim() !== ""
      ? target.originalName
      : target.title;
  }
  return target.name;
}

export function OmniboxResultRow({
  target,
  errorCode,
  onActivate,
  onPlay,
  onAddToRoot,
}: OmniboxResultRowProps) {
  const { t } = useTranslation();

  if (errorCode !== null) {
    return (
      <div
        data-testid="omnibox-result-row"
        data-omnibox-kind="error"
        className="pb-3"
      >
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl bg-red-50 px-3 py-2.5 text-sm font-medium text-red-600 dark:bg-red-900/20 dark:text-red-400"
        >
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{t(OMNIBOX_ERROR_I18N_KEYS[errorCode])}</span>
        </div>
      </div>
    );
  }

  if (target === null) return null;

  const displayName = displayNameFor(target);
  const isFolder = target.kind === "drive-folder";
  const showPlay = canPlayOmniboxTarget(target);
  const showAddToRoot = hasAddRootAction(target);

  return (
    <div
      data-testid="omnibox-result-row"
      data-omnibox-kind={target.kind}
      className="pb-3"
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={displayName}
        onClick={onActivate}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          onActivate();
        }}
        className="group w-full cursor-pointer rounded-xl"
      >
        <div className="relative w-full rounded-xl p-3 transition-all duration-300 flex items-center gap-4 bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f] hover:shadow-md active:scale-[0.98]">
          <div
            className={`relative w-12 h-12 rounded-lg flex items-center justify-center shrink-0 transition-colors ${
              isFolder
                ? "bg-amber-100 dark:bg-amber-900/30 text-amber-500"
                : "bg-gray-200 dark:bg-[#121212] text-gray-400 group-hover:bg-brand-primary/10 group-hover:text-brand-text"
            }`}
          >
            {isFolder ? (
              <Folder className="w-6 h-6" fill="currentColor" />
            ) : (
              <Music className="w-6 h-6 opacity-80" />
            )}
          </div>
          <div className="overflow-hidden flex-1 flex flex-col justify-center min-w-0">
            <h3
              className="font-semibold text-[15px] transition-colors truncate leading-tight text-gray-800 dark:text-gray-200 group-hover:text-brand-text"
              title={displayName}
            >
              {displayName}
            </h3>
          </div>
          {showAddToRoot && (
            <button
              type="button"
              data-testid="omnibox-add-root-button"
              onClick={(e) => {
                e.stopPropagation();
                onAddToRoot();
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-white bg-brand-primary hover:bg-brand-hover rounded-lg transition-colors shrink-0"
            >
              <FolderPlus className="w-4 h-4" aria-hidden="true" />
              <span>{t("omnibox.add_to_root")}</span>
            </button>
          )}
          {showPlay && (
            <button
              type="button"
              data-testid="omnibox-play-button"
              aria-label={t("player.play")}
              title={t("player.play")}
              onClick={(e) => {
                e.stopPropagation();
                onPlay();
              }}
              className="p-2 rounded-lg text-gray-500 dark:text-gray-400 hover:bg-brand-primary/10 hover:text-brand-text transition-colors shrink-0"
            >
              <Play
                className="w-4 h-4"
                fill="currentColor"
                aria-hidden="true"
              />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

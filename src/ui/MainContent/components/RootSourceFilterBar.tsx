import { useTranslation } from "react-i18next";
import type { RootSource } from "../../../utils/rootFolders";
import { SourceIcon } from "../../components/SourceIcon";

const SOURCE_OPTIONS = [
  { source: "google", labelKey: "drive.source_google" },
  { source: "telegram", labelKey: "drive.source_telegram" },
  { source: "shared", labelKey: "drive.source_shared" },
] as const;

interface RootSourceFilterBarProps {
  activeSource: RootSource | null;
  onToggleSource: (source: RootSource) => void;
}

/**
 * Bottom icon bar of the virtual root view: pure display filter over the
 * rendered root rows. Always shows all three sources; clicking the active
 * source again clears the filter.
 */
export function RootSourceFilterBar({
  activeSource,
  onToggleSource,
}: RootSourceFilterBarProps) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="root-source-bar"
      className="shrink-0 flex items-center justify-center gap-3 px-4 py-2 bg-white dark:bg-[#121212] border-t border-gray-200 dark:border-[#2A2A2A]"
    >
      {SOURCE_OPTIONS.map(({ source, labelKey }) => {
        const active = activeSource === source;
        const label = t(labelKey);
        return (
          <button
            key={source}
            type="button"
            aria-label={label}
            title={label}
            aria-pressed={active}
            data-testid={`root-source-filter-${source}`}
            onClick={() => {
              onToggleSource(source);
            }}
            className={`flex items-center justify-center w-9 h-9 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40 ${
              active
                ? "bg-brand-primary/10 text-brand-text ring-1 ring-brand-primary/40"
                : "text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-[#2a2b2f]"
            }`}
          >
            <SourceIcon source={source} className="w-5 h-5" />
          </button>
        );
      })}
    </div>
  );
}

import { useTranslation } from "react-i18next";
import type { RootSource } from "../../../utils/rootFolders";
import { SourceIcon } from "../../components/SourceIcon";

const SOURCE_OPTIONS = [
  { source: "google", labelKey: "drive.source_google" },
  { source: "telegram", labelKey: "drive.source_telegram" },
  { source: "shared", labelKey: "drive.source_shared" },
  { source: "hhpanda", labelKey: "drive.source_hhpanda" },
  { source: "sieutamphim", labelKey: "drive.source_sieutamphim" },
  { source: "sports", labelKey: "drive.source_sports" },
  { source: "source3", labelKey: "drive.source_source3" },
] as const satisfies readonly { source: RootSource; labelKey: string }[];

interface RootSourceFilterBarProps {
  selectedSources: readonly RootSource[];
  availableSources: readonly RootSource[];
  onToggleSource: (source: RootSource, additive: boolean) => void;
}

/**
 * Header icon group of the virtual root view (left of the Search box): pure
 * display filter over the rendered root rows. Plain click selects only that
 * source; Ctrl/Cmd+click toggles membership in the selected set. Sources with
 * no configured roots are hidden.
 */
export function RootSourceFilterBar({
  selectedSources,
  availableSources,
  onToggleSource,
}: RootSourceFilterBarProps) {
  const { t } = useTranslation();
  const visibleOptions = SOURCE_OPTIONS.filter(({ source }) =>
    availableSources.includes(source),
  );
  if (visibleOptions.length === 0) return null;
  return (
    <div
      data-testid="root-source-bar"
      className="flex items-center gap-1 shrink-0"
    >
      {visibleOptions.map(({ source, labelKey }) => {
        const active = selectedSources.includes(source);
        const label = t(labelKey);
        return (
          <button
            key={source}
            type="button"
            aria-label={label}
            title={label}
            aria-pressed={active}
            data-testid={`root-source-filter-${source}`}
            onClick={(event) => {
              onToggleSource(source, event.ctrlKey || event.metaKey);
            }}
            className={`flex items-center justify-center w-9 h-9 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40 ${
              active
                ? "bg-brand-primary/10 text-brand-text"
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

import { useTranslation } from "react-i18next";
import type { RootSourceCategory } from "../../../utils/rootFolders";
import { SourceIcon } from "../../components/SourceIcon";

const SOURCE_OPTIONS = [
  { category: "google", labelKey: "drive.source_google" },
  { category: "telegram", labelKey: "drive.source_telegram" },
  { category: "link", labelKey: "drive.source_link" },
  { category: "sports", labelKey: "drive.source_sports" },
] as const satisfies readonly {
  category: RootSourceCategory;
  labelKey: string;
}[];

interface RootSourceFilterBarProps {
  selectedCategories: readonly RootSourceCategory[];
  availableCategories: readonly RootSourceCategory[];
  categoryCounts: Record<RootSourceCategory, number>;
  onToggleCategory: (category: RootSourceCategory, additive: boolean) => void;
}

/**
 * Header icon group of the virtual root view (left of the Search box): pure
 * display filter over the rendered root rows. Plain click selects only that
 * category; Ctrl/Cmd+click toggles membership in the selected set. Categories
 * with no configured roots are hidden.
 */
export function RootSourceFilterBar({
  selectedCategories,
  availableCategories,
  categoryCounts,
  onToggleCategory,
}: RootSourceFilterBarProps) {
  const { t } = useTranslation();
  const visibleOptions = SOURCE_OPTIONS.filter(({ category }) =>
    availableCategories.includes(category),
  );
  if (visibleOptions.length === 0) return null;
  return (
    <div
      data-testid="root-source-bar"
      className="flex items-center gap-1 shrink-0"
    >
      {visibleOptions.map(({ category, labelKey }) => {
        const active = selectedCategories.includes(category);
        const baseLabel = t(labelKey);
        const label =
          category === "link"
            ? `${baseLabel} (${String(categoryCounts.link)})`
            : baseLabel;
        return (
          <button
            key={category}
            type="button"
            aria-label={label}
            title={label}
            aria-pressed={active}
            data-testid={`root-source-filter-${category}`}
            onClick={(event) => {
              onToggleCategory(category, event.ctrlKey || event.metaKey);
            }}
            className={`flex items-center justify-center w-9 h-9 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40 ${
              active
                ? "bg-brand-primary/10 text-brand-text"
                : "text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-[#2a2b2f]"
            }`}
          >
            <SourceIcon category={category} className="w-5 h-5" />
          </button>
        );
      })}
    </div>
  );
}

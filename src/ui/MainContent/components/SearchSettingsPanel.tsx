import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { SearchMode } from "../../../hooks/useDriveSearch";
import { filterLanguageFromI18n } from "../../../search/filterQuery";
import type { AvailableValuesMap } from "../../../search/filters";
import { useClickOutside } from "../../../hooks/useClickOutside";
import { SETTINGS_GROUP_TITLE_CLASS } from "../../Settings/components/SettingsGroupHeader";
import {
  SEARCH_MODE_LABEL_KEY,
  SearchModeIcon,
} from "../../components/SearchModeDropdown";
import { SEARCH_MODES } from "../searchMode";
import { buildFilterLookup } from "./searchFilterLookup";
import { DisplayFilterControls } from "./DisplayFilterControls";

interface SearchSettingsPanelProps {
  searchMode: SearchMode;
  onSelectSearchMode: (mode: SearchMode) => void;
  availableValues?: AvailableValuesMap | undefined;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}

const PANEL_CLASSES =
  "absolute right-0 top-full mt-2 w-[26rem] max-w-[calc(100vw-2rem)] max-h-[80vh] overflow-y-auto overscroll-contain bg-white dark:bg-[#2a2b2f] rounded-xl shadow-xl p-3 z-50 flex flex-col gap-4 text-sm text-gray-900 dark:text-gray-100 outline-none animate-in fade-in zoom-in-95 duration-200";

export function SearchSettingsPanel({
  searchMode,
  onSelectSearchMode,
  availableValues,
  triggerRef,
  onClose,
}: SearchSettingsPanelProps) {
  const translation = useTranslation();
  const { t } = translation;
  const panelRef = useRef<HTMLDivElement>(null);
  const modeRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [fieldMenuOpen, setFieldMenuOpen] = useState(false);
  const [displaySuggestionsOpen, setDisplaySuggestionsOpen] = useState(false);
  const filterLanguage = filterLanguageFromI18n(translation);
  const lookup = useMemo(
    () => buildFilterLookup(filterLanguage, t),
    [filterLanguage, t],
  );

  useClickOutside([panelRef, triggerRef], onClose);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  // Escape belongs to the panel while it is open; capture + stopPropagation
  // keeps the page-level keyboard handler from also clearing search or
  // exiting selection. Focus returns to the gear trigger (disclosure pattern).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // A child dropdown or open suggestion popup owns this Escape press.
      if (fieldMenuOpen || displaySuggestionsOpen) {
        return;
      }
      event.stopPropagation();
      onClose();
      triggerRef.current?.focus();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [displaySuggestionsOpen, fieldMenuOpen, onClose, triggerRef]);

  const handleModeKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (index + 1) % SEARCH_MODES.length;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = (index - 1 + SEARCH_MODES.length) % SEARCH_MODES.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = SEARCH_MODES.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextMode = SEARCH_MODES[nextIndex];
    if (nextMode === undefined) return;
    onSelectSearchMode(nextMode);
    modeRefs.current[nextIndex]?.focus();
  };

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={t("search.settings_title")}
      data-testid="search-settings-panel"
      tabIndex={-1}
      className={PANEL_CLASSES}
    >
      <div className="flex flex-col gap-1.5">
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>
          {t("search.settings_mode")}
        </h3>
        <div
          role="radiogroup"
          aria-label={t("search.settings_mode")}
          className="flex flex-col gap-0.5"
        >
          {SEARCH_MODES.map((mode, index) => {
            const selected = searchMode === mode;
            return (
              <button
                key={mode}
                ref={(element) => {
                  modeRefs.current[index] = element;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                data-mode={mode}
                onClick={() => {
                  onSelectSearchMode(mode);
                }}
                onKeyDown={(event) => {
                  handleModeKeyDown(event, index);
                }}
                className={`flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer transition-colors text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40 ${
                  selected
                    ? "bg-brand-primary/10 text-brand-text font-medium"
                    : "text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700/50"
                }`}
              >
                <SearchModeIcon
                  mode={mode}
                  className={
                    selected
                      ? "w-4 h-4 text-brand-text"
                      : "w-4 h-4 text-gray-400"
                  }
                />
                <span className="truncate">
                  {t(SEARCH_MODE_LABEL_KEY[mode])}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div
        data-testid="search-settings-display-section"
        className="flex flex-col gap-1.5"
      >
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>
          {t("search.settings_display")}
        </h3>
        <DisplayFilterControls
          language={filterLanguage}
          availableValues={availableValues}
          onMenuOpenChange={setFieldMenuOpen}
          onSuggestionsOpenChange={setDisplaySuggestionsOpen}
        />
      </div>

      <div data-testid="search-settings-lookup" className="flex flex-col gap-2">
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>
          {t("search.settings_lookup")}
        </h3>
        <div className="max-h-64 overflow-y-auto overscroll-contain pr-1 flex flex-col gap-2">
          {lookup.map((entry) => (
            <div
              key={entry.id}
              data-testid={`filter-lookup-${entry.id}`}
              className="flex flex-col gap-0.5"
            >
              <div className="flex items-baseline gap-2 min-w-0">
                <span className="text-sm font-medium text-gray-900 dark:text-gray-100 shrink-0">
                  {entry.label}
                </span>
                <span className="text-[11px] text-gray-400 dark:text-gray-500 truncate">
                  {entry.aliases.join(" · ")}
                </span>
              </div>
              <div className="flex flex-wrap gap-1">
                {entry.examples.map((example) => (
                  <code
                    key={example}
                    className="px-1.5 py-0.5 rounded bg-gray-100 dark:bg-[#1a1b1e] text-[11px] text-gray-600 dark:text-gray-300"
                  >
                    {example}
                  </code>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

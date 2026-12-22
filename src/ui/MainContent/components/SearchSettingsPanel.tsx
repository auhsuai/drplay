import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { X } from "lucide-react";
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
import { FilterSuggestionList } from "./FilterSuggestionList";
import { useFilterSuggestionPopup } from "./useFilterSuggestionPopup";

interface SearchSettingsPanelProps {
  searchMode: SearchMode;
  onSelectSearchMode: (mode: SearchMode) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  availableValues?: AvailableValuesMap | undefined;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}

const PANEL_CLASSES =
  "absolute right-0 top-full mt-2 w-[26rem] max-w-[calc(100vw-2rem)] max-h-[80vh] overflow-y-auto overscroll-contain bg-white dark:bg-[#2a2b2f] rounded-xl shadow-xl p-3 z-50 flex flex-col gap-4 text-sm text-gray-900 dark:text-gray-100 outline-none animate-in fade-in zoom-in-95 duration-200";

export function SearchSettingsPanel({
  searchMode,
  onSelectSearchMode,
  searchQuery,
  onSearchChange,
  availableValues,
  triggerRef,
  onClose,
}: SearchSettingsPanelProps) {
  const translation = useTranslation();
  const { t } = translation;
  const panelRef = useRef<HTMLDivElement>(null);
  const advancedInputRef = useRef<HTMLInputElement>(null);
  const pendingAdvancedSelectionRef = useRef<{
    readonly start: number;
    readonly end: number;
  } | null>(null);
  const modeRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [fieldMenuOpen, setFieldMenuOpen] = useState(false);
  const [displaySuggestionsOpen, setDisplaySuggestionsOpen] = useState(false);
  const [advancedSuggestionsOpen, setAdvancedSuggestionsOpen] = useState(false);
  const filterInputId = useId();
  const filterLanguage = filterLanguageFromI18n(translation);
  const lookup = useMemo(
    () => buildFilterLookup(filterLanguage, t),
    [filterLanguage, t],
  );
  const applyAdvancedSuggestion = useCallback(
    (nextText: string, cursorPos: number) => {
      pendingAdvancedSelectionRef.current = {
        start: cursorPos,
        end: cursorPos,
      };
      onSearchChange(nextText);
      advancedInputRef.current?.focus();
    },
    [onSearchChange],
  );
  const advancedPopup = useFilterSuggestionPopup({
    text: searchQuery,
    language: filterLanguage,
    availableValues,
    inputRef: advancedInputRef,
    onApply: applyAdvancedSuggestion,
    onPopupOpenChange: setAdvancedSuggestionsOpen,
  });

  useClickOutside([panelRef, triggerRef], onClose);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const pending = pendingAdvancedSelectionRef.current;
    const input = advancedInputRef.current;
    if (pending === null || input === null) return;
    pendingAdvancedSelectionRef.current = null;
    const max = input.value.length;
    input.setSelectionRange(
      Math.min(pending.start, max),
      Math.min(pending.end, max),
    );
  }, [searchQuery]);

  // Escape belongs to the panel while it is open; capture + stopPropagation
  // keeps the page-level keyboard handler from also clearing search or
  // exiting selection. Focus returns to the gear trigger (disclosure pattern).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // A child dropdown or open suggestion popup owns this Escape press.
      if (fieldMenuOpen || displaySuggestionsOpen || advancedSuggestionsOpen) {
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
  }, [
    advancedSuggestionsOpen,
    displaySuggestionsOpen,
    fieldMenuOpen,
    onClose,
    triggerRef,
  ]);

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

      <div className="flex flex-col gap-1.5">
        <label htmlFor={filterInputId} className={SETTINGS_GROUP_TITLE_CLASS}>
          {t("search.settings_advanced")}
        </label>
        <div className="relative">
          <input
            ref={advancedInputRef}
            id={filterInputId}
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={advancedPopup.popupOpen}
            aria-controls={advancedPopup.listboxId}
            aria-activedescendant={advancedPopup.activeDescendantId}
            value={searchQuery}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => {
              const next = event.target.value;
              onSearchChange(next);
              advancedPopup.notifyChange(
                event.target.selectionStart ?? next.length,
              );
            }}
            onKeyDown={(event) => {
              advancedPopup.handleKeyDown(event);
            }}
            onKeyUp={advancedPopup.syncCursor}
            onClick={advancedPopup.handleSelect}
            onSelect={advancedPopup.handleSelect}
            onFocus={advancedPopup.handleFocus}
            onBlur={advancedPopup.handleBlur}
            onCompositionStart={advancedPopup.handleCompositionStart}
            onCompositionEnd={advancedPopup.handleCompositionEnd}
            className="w-full pl-3 pr-9 py-1.5 text-sm bg-gray-100 dark:bg-[#1a1b1e] text-gray-900 dark:text-gray-100 rounded-lg outline-none focus:ring-2 focus:ring-brand-primary/50 border border-transparent transition-all placeholder:text-gray-400"
          />
          {searchQuery !== "" ? (
            <button
              type="button"
              onClick={() => {
                onSearchChange("");
                advancedPopup.notifyChange(0);
                advancedInputRef.current?.focus();
              }}
              aria-label={t("common.clear_search")}
              className="absolute right-1 top-1/2 z-10 -translate-y-1/2 p-1.5 rounded-full text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          ) : null}
          {advancedPopup.popupOpen ? (
            <div className="absolute top-full right-0 left-0 z-50 mt-1">
              <FilterSuggestionList
                listboxId={advancedPopup.listboxId}
                label={t("filters.suggestions.list_label")}
                language={filterLanguage}
                suggestions={advancedPopup.suggestions}
                activeOptionIndex={advancedPopup.activeOptionIndex}
                optionId={advancedPopup.optionId}
                onSetActive={advancedPopup.setActiveOption}
                onAccept={advancedPopup.acceptSuggestion}
                testId="advanced-filter-suggestions"
              />
            </div>
          ) : null}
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

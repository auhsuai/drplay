import type { RefObject } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SearchMode } from "../../../../hooks/useDriveSearch";
import type {
  AvailableValuesMap,
  FilterLanguage,
} from "../../../../search/filters";
import { SEARCH_MODE_LABEL_KEY } from "../../../components/SearchModeDropdown";
import { FilterSuggestionList } from "../FilterSuggestionList";
import type { FilterSearchInputController } from "../useFilterSearchInput";
import {
  buildFilterErrorSegments,
  formatFilterErrorText,
  templateText,
} from "../filterErrorDisplay";
import type { TempSearchMode } from "./useTempSearchMode";
import { SearchFilterChips } from "./SearchFilterChips";
import { SearchSettingsTrigger } from "./SearchSettingsTrigger";

// Owner feedback 2026-12-22: rest at the compact pre-P4 width (w-40/sm:w-56)
// and animate on focus-within to the 400px target (fluid 320px min / 440px at
// lg). The reduced-motion variant drops the width transition.
const SEARCH_FIELD_WIDTH_CLASSES =
  "w-40 sm:w-56 focus-within:w-[clamp(320px,40vw,400px)] sm:focus-within:w-[clamp(320px,40vw,400px)] lg:focus-within:w-[440px]";
// Rest height 34px = old single-input frame; focus height 44px = the removed
// outer frame. Font size grows by the same ratio (14px * 44/34) and every
// inner length is em-based, so the whole box scales together. Panel/dropdowns
// keep their own fixed text-sm/rem sizing and do not scale.
const SEARCH_FIELD_SIZE_CLASSES =
  "min-h-[34px] focus-within:min-h-[44px] text-[14px] focus-within:text-[18.1176px]";

interface SearchFieldProps {
  filterFieldRef: RefObject<HTMLDivElement | null>;
  filterMirrorRef: RefObject<HTMLDivElement | null>;
  searchInputRef: RefObject<HTMLInputElement | null>;
  filterInput: FilterSearchInputController;
  filterLanguage: FilterLanguage;
  searchQuery: string;
  searchMode: SearchMode | undefined;
  onSelectSearchMode: ((mode: SearchMode) => void) | undefined;
  isSettingsOpen: boolean;
  onToggleSettings: () => void;
  settingsTriggerRef: RefObject<HTMLButtonElement | null>;
  tempMode: TempSearchMode | null;
  availableValues: AvailableValuesMap | undefined;
  closeSettings: () => void;
}

export function SearchField({
  filterFieldRef,
  filterMirrorRef,
  searchInputRef,
  filterInput,
  filterLanguage,
  searchQuery,
  searchMode,
  onSelectSearchMode,
  isSettingsOpen,
  onToggleSettings,
  settingsTriggerRef,
  tempMode,
  availableValues,
  closeSettings,
}: SearchFieldProps) {
  const { t } = useTranslation();

  const currentModeLabel =
    searchMode === undefined ? "" : t(SEARCH_MODE_LABEL_KEY[searchMode]);
  const settingsLabel = `${t("search.settings_title")}: ${currentModeLabel}`;
  const errorSegments = buildFilterErrorSegments(
    filterInput.inputText,
    filterInput.errors,
    filterInput.showErrors,
  );
  const hasVisibleError =
    filterInput.showErrors && filterInput.errors.length > 0;
  const errorLines: { readonly key: string; readonly text: string }[] = [];
  if (filterInput.showErrors) {
    const seen = new Set<string>();
    for (const error of filterInput.errors) {
      const text = formatFilterErrorText(
        error,
        (key) => t(key),
        filterInput.formatDidYouMean,
      );
      if (text === null) continue;
      const key = `${error.code}:${String(error.start)}:${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      errorLines.push({ key, text });
    }
  }
  const chipCount = filterInput.chips.length;
  const showChipsUi = !hasVisibleError && chipCount > 0;
  const chipCountLabel = templateText(t("filters.chips.count_label"), {
    count: String(chipCount),
  });
  // While an error is unresolved the chips are hidden so the error text fits
  // inside the box; the underlying chip state is untouched and re-shown as
  // soon as the error clears.
  const visibleErrorLines = filterInput.blockedNotice
    ? [
        {
          key: "blocked-field",
          text: t("filters.errors.check_highlighted_field"),
        },
      ]
    : errorLines;

  return (
    <div
      ref={filterFieldRef}
      role="combobox"
      tabIndex={-1}
      aria-haspopup="listbox"
      aria-expanded={filterInput.popupOpen}
      aria-controls={filterInput.listboxId}
      aria-activedescendant={filterInput.activeDescendantId}
      data-testid="search-filter-field"
      onTransitionEnd={filterInput.syncMirror}
      className={`${SEARCH_FIELD_WIDTH_CLASSES} ${SEARCH_FIELD_SIZE_CLASSES} search-filter-field relative flex flex-nowrap items-center gap-[0.285714em] rounded-[0.571429em] border-[length:0.071429em] border-transparent bg-gray-100 py-[0.428571em] pr-[2.285714em] pl-[2.571429em] font-medium transition-[width,min-height,font-size] duration-200 ease-out focus-within:ring-2 focus-within:ring-brand-primary/50 motion-reduce:transition-none dark:bg-[#1a1b1e]`}
    >
      <SearchSettingsTrigger
        searchMode={searchMode}
        onSelectSearchMode={onSelectSearchMode}
        isSettingsOpen={isSettingsOpen}
        onToggleSettings={onToggleSettings}
        settingsTriggerRef={settingsTriggerRef}
        tempMode={tempMode}
        settingsLabel={settingsLabel}
        availableValues={availableValues}
        closeSettings={closeSettings}
      />
      <SearchFilterChips
        filterInput={filterInput}
        chipCount={chipCount}
        showChipsUi={showChipsUi}
        chipCountLabel={chipCountLabel}
      />
      {/* The outer role=combobox owns the popup state; mirror it on the
          real textbox too for AT that focuses the input directly. */}
      {/* eslint-disable-next-line jsx-a11y/role-supports-aria-props */}
      <input
        ref={searchInputRef}
        type="text"
        placeholder={t("omnibox.placeholder")}
        aria-label={t("omnibox.placeholder")}
        spellCheck={false}
        autoComplete="off"
        value={filterInput.inputText}
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-expanded={filterInput.popupOpen}
        aria-controls={filterInput.listboxId}
        aria-activedescendant={filterInput.activeDescendantId}
        onCompositionStart={filterInput.handleCompositionStart}
        onCompositionEnd={filterInput.handleCompositionEnd}
        onKeyDown={filterInput.handleKeyDown}
        onKeyUp={filterInput.handleKeyUp}
        onFocus={filterInput.handleFocus}
        onBlur={filterInput.handleBlur}
        onSelect={filterInput.handleSelect}
        onClick={filterInput.handleSelect}
        onChange={filterInput.handleChange}
        onScroll={filterInput.syncMirror}
        className="search-filter-input relative z-[2] h-[1.428571em] min-w-0 flex-1 bg-transparent p-0 text-[1em] font-medium leading-[1.428571em] text-gray-900 outline-none placeholder:text-gray-400 dark:text-gray-100"
      />
      {filterInput.showErrors &&
      filterInput.errors.length > 0 &&
      filterInput.inputText !== "" ? (
        <div
          ref={filterMirrorRef}
          aria-hidden="true"
          data-testid="search-input-mirror"
          className="search-filter-mirror pointer-events-none absolute z-[1] overflow-hidden whitespace-pre text-[1em] leading-[1.428571em] font-medium text-transparent select-none"
          style={{ left: 0, top: 0, width: 0, height: 0 }}
        >
          {errorSegments.map((segment) =>
            segment.error ? (
              <span
                key={segment.key}
                className="filter-error-wavy underline decoration-wavy decoration-red-500 decoration-1 underline-offset-2"
              >
                {segment.text}
              </span>
            ) : (
              <span key={segment.key}>{segment.text}</span>
            ),
          )}
        </div>
      ) : null}
      {hasVisibleError && visibleErrorLines.length > 0 ? (
        <div
          role="alert"
          aria-live="polite"
          data-testid="search-filter-errors"
          className="pointer-events-none relative z-[2] flex min-w-0 shrink flex-col items-end gap-[0.166667em] text-right text-[0.857143em] leading-[1.333333em] text-red-600 dark:text-red-400"
        >
          {visibleErrorLines.map((line) => (
            <div
              key={line.key}
              data-testid="search-filter-error"
              className="break-words"
            >
              {line.text}
            </div>
          ))}
        </div>
      ) : null}
      {searchQuery && (
        <button
          type="button"
          onClick={filterInput.clearSearch}
          aria-label={t("common.clear_search")}
          className="absolute right-[0.285714em] top-1/2 z-10 -translate-y-1/2 rounded-full p-[0.428571em] text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
        >
          <X className="h-[1em] w-[1em]" />
        </button>
      )}
      {filterInput.popupOpen ? (
        <div className="pointer-events-none absolute top-full right-0 left-0 z-40 mt-1">
          <FilterSuggestionList
            listboxId={filterInput.listboxId}
            label={t("filters.suggestions.list_label")}
            language={filterLanguage}
            suggestions={filterInput.suggestions}
            activeOptionIndex={filterInput.activeOptionIndex}
            optionId={filterInput.optionId}
            onSetActive={filterInput.setActiveOption}
            onAccept={filterInput.acceptSuggestion}
            testId="search-filter-suggestions"
          />
        </div>
      ) : null}
    </div>
  );
}

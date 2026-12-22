import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ChangeEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  analyzeConditionsOnlyInput,
  applyErrorSuggestion,
  FIELD_BY_ID,
  FIELD_DEFS,
  isFilterFieldId,
  preferredAlias,
} from "../../../search/filters";
import { acceptedAliases } from "../../../search/filters/fields";
import type {
  AvailableValuesMap,
  FilterLanguage,
} from "../../../search/filters";
import { useDisplayFilterQuery } from "../../../hooks/useDisplayFilter";
import { OptionDropdown } from "../../components/OptionDropdown";
import {
  buildFilterErrorSegments,
  formatFilterErrorText,
  templateText,
} from "./filterErrorDisplay";
import { FilterSuggestionList } from "./FilterSuggestionList";
import { useFilterSuggestionPopup } from "./useFilterSuggestionPopup";

const DIAGNOSTICS_DEBOUNCE_MS = 200;

interface DisplayFilterControlsProps {
  readonly language: FilterLanguage;
  readonly availableValues?: AvailableValuesMap | undefined;
  readonly onMenuOpenChange?: ((isOpen: boolean) => void) | undefined;
  readonly onSuggestionsOpenChange?: ((isOpen: boolean) => void) | undefined;
}

interface PendingSelection {
  readonly start: number;
  readonly end: number;
}

export function DisplayFilterControls({
  language,
  availableValues,
  onMenuOpenChange,
  onSuggestionsOpenChange,
}: DisplayFilterControlsProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useDisplayFilterQuery();
  const [draft, setDraft] = useState(query);
  // Last conditions-only value this control persisted (or adopted from an
  // external write); keeps our own echo from resetting an in-progress draft.
  const lastWrittenRef = useRef(query);
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const pendingSelectionRef = useRef<PendingSelection | null>(null);
  const diagnosticsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const [diagnosticsVisible, setDiagnosticsVisible] = useState(true);

  const analysis = useMemo(
    () => analyzeConditionsOnlyInput(draft, language),
    [draft, language],
  );
  const showErrors = diagnosticsVisible && analysis.errors.length > 0;
  const showGuidance = analysis.ignoredText !== "";

  useEffect(() => {
    if (query === lastWrittenRef.current) return;
    lastWrittenRef.current = query;
    setDraft(query);
  }, [query]);

  const clearDiagnosticsTimer = useCallback(() => {
    if (diagnosticsTimerRef.current !== null) {
      clearTimeout(diagnosticsTimerRef.current);
      diagnosticsTimerRef.current = null;
    }
  }, []);

  const scheduleRevalidate = useCallback(() => {
    clearDiagnosticsTimer();
    diagnosticsTimerRef.current = setTimeout(() => {
      diagnosticsTimerRef.current = null;
      setDiagnosticsVisible(true);
    }, DIAGNOSTICS_DEBOUNCE_MS);
  }, [clearDiagnosticsTimer]);

  const hideDiagnosticsAndSchedule = useCallback(
    (nextDraft: string) => {
      setDiagnosticsVisible(false);
      clearDiagnosticsTimer();
      const nextAnalysis = analyzeConditionsOnlyInput(nextDraft, language);
      if (nextAnalysis.errors.length > 0 || nextAnalysis.ignoredText !== "") {
        scheduleRevalidate();
      }
    },
    [clearDiagnosticsTimer, language, scheduleRevalidate],
  );

  useEffect(() => clearDiagnosticsTimer, [clearDiagnosticsTimer]);

  const applyDraft = useCallback(
    (nextDraft: string) => {
      setDraft(nextDraft);
      const nextAnalysis = analyzeConditionsOnlyInput(nextDraft, language);
      const conditionsText = nextAnalysis.conditionsText;
      if (conditionsText === lastWrittenRef.current) return;
      // Non-empty text with no valid condition (free text, partial tokens,
      // invalid tokens) must never change the active display filter.
      if (conditionsText === "" && nextDraft.trim() !== "") return;
      lastWrittenRef.current = conditionsText;
      setQuery(conditionsText);
    },
    [language, setQuery],
  );

  const applySuggestion = useCallback(
    (nextText: string, cursorPos: number) => {
      pendingSelectionRef.current = { start: cursorPos, end: cursorPos };
      applyDraft(nextText);
      hideDiagnosticsAndSchedule(nextText);
      inputRef.current?.focus();
    },
    [applyDraft, hideDiagnosticsAndSchedule],
  );
  const suggestions = useFilterSuggestionPopup({
    text: draft,
    language,
    availableValues,
    inputRef,
    onApply: applySuggestion,
    onPopupOpenChange: onSuggestionsOpenChange,
  });

  const formatDidYouMean = useCallback(
    (suggestion: string) =>
      templateText(t("filters.errors.did_you_mean"), { suggestion }),
    [t],
  );

  const errorLines = useMemo(() => {
    if (!showErrors) return [];
    const seen = new Set<string>();
    const lines: { readonly key: string; readonly text: string }[] = [];
    for (const error of analysis.errors) {
      const text = formatFilterErrorText(
        error,
        (key) => t(key),
        formatDidYouMean,
      );
      if (text === null) continue;
      const key = `${error.code}:${String(error.start)}:${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push({ key, text });
    }
    return lines;
  }, [analysis.errors, formatDidYouMean, showErrors, t]);

  const errorSegments = buildFilterErrorSegments(
    draft,
    analysis.errors,
    showErrors,
  );

  const syncMirror = useCallback(() => {
    const input = inputRef.current;
    const mirror = mirrorRef.current;
    if (input === null || mirror === null) return;
    mirror.style.left = `${String(input.offsetLeft)}px`;
    mirror.style.top = `${String(input.offsetTop)}px`;
    mirror.style.width = `${String(input.clientWidth)}px`;
    mirror.style.height = `${String(input.clientHeight)}px`;
    mirror.scrollLeft = input.scrollLeft;
  }, []);

  useLayoutEffect(() => {
    syncMirror();
  }, [draft, errorSegments, showErrors, syncMirror]);

  useEffect(() => {
    window.addEventListener("resize", syncMirror);
    return () => {
      window.removeEventListener("resize", syncMirror);
    };
  }, [syncMirror]);

  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    const input = inputRef.current;
    if (pending === null || input === null) return;
    pendingSelectionRef.current = null;
    const max = input.value.length;
    input.setSelectionRange(
      Math.min(pending.start, max),
      Math.min(pending.end, max),
    );
  }, [draft]);

  const fieldOptions = useMemo(
    () =>
      FIELD_DEFS.map((def) => ({
        value: def.id,
        label: `${t(`filters.fields.${def.id}.label`)} · ${acceptedAliases(def.aliases, language).join(" · ")}`,
      })),
    [language, t],
  );

  const appendField = (rawId: string): void => {
    if (!isFilterFieldId(rawId)) return;
    const def = FIELD_BY_ID[rawId];
    const token = `${preferredAlias(def.aliases, language)}:`;
    const next =
      draft.trim() === ""
        ? token
        : `${draft}${/\s$/.test(draft) ? "" : " "}${token}`;
    applyDraft(next);
    hideDiagnosticsAndSchedule(next);
    inputRef.current?.focus();
    suggestions.notifyChange(next.length);
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const next = event.target.value;
    applyDraft(next);
    hideDiagnosticsAndSchedule(next);
    suggestions.notifyChange(event.target.selectionStart ?? next.length);
  };

  const handleSelect = () => {
    suggestions.handleSelect();
    if (analysis.errors.length > 0 || analysis.ignoredText !== "") {
      hideDiagnosticsAndSchedule(draft);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (suggestions.handleKeyDown(event)) return;
    if (
      event.key !== "Tab" ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    ) {
      return;
    }
    if (!showErrors) return;
    const error = analysis.errors.find(
      (candidate) => candidate.suggestion !== null,
    );
    if (error === undefined) return;
    const applied = applyErrorSuggestion(draft, error);
    if (applied === null) return;
    event.preventDefault();
    pendingSelectionRef.current = {
      start: applied.cursorPos,
      end: applied.cursorPos,
    };
    applyDraft(applied.value);
    hideDiagnosticsAndSchedule(applied.value);
    inputRef.current?.focus();
  };

  return (
    <div
      data-testid="search-settings-display-controls"
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-start gap-1.5">
        <OptionDropdown
          ariaLabel={t("search.display_field")}
          value={t("search.display_choose_field")}
          options={fieldOptions}
          onChange={appendField}
          onOpenChange={onMenuOpenChange}
          rootClassName="shrink-0"
          triggerClassName="flex items-center gap-2 shrink-0 max-w-[9.5rem] bg-gray-100 dark:bg-[#1a1b1e] text-gray-900 dark:text-gray-100 text-sm font-medium rounded-lg px-3 py-1.5 hover:bg-gray-200 dark:hover:bg-[#2a2b2f] transition-all justify-between focus:outline-none focus:ring-2 focus:ring-brand-primary/40 group"
          menuClassName="absolute left-0 top-full mt-2 w-[24rem] max-w-[calc(100vw-2rem)] max-h-60 overflow-y-auto overscroll-contain bg-white dark:bg-[#2a2b2f] rounded-xl shadow-xl p-1 z-50 flex flex-col transform origin-top-left transition-all animate-in fade-in zoom-in-95 duration-200"
        />
        <div className="relative flex-1 min-w-0">
          <input
            ref={inputRef}
            id={inputId}
            data-testid="display-filter-input"
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={suggestions.popupOpen}
            aria-controls={suggestions.listboxId}
            aria-activedescendant={suggestions.activeDescendantId}
            value={draft}
            spellCheck={false}
            autoComplete="off"
            aria-label={t("search.display_filter")}
            placeholder={t("search.display_placeholder")}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onKeyUp={suggestions.syncCursor}
            onFocus={suggestions.handleFocus}
            onBlur={suggestions.handleBlur}
            onCompositionStart={suggestions.handleCompositionStart}
            onCompositionEnd={suggestions.handleCompositionEnd}
            onClick={handleSelect}
            onSelect={handleSelect}
            onScroll={syncMirror}
            className="relative z-[2] w-full pl-3 pr-9 py-1.5 text-sm leading-5 bg-gray-100 dark:bg-[#1a1b1e] text-gray-900 dark:text-gray-100 rounded-lg outline-none focus:ring-2 focus:ring-brand-primary/50 transition-all placeholder:text-gray-400"
          />
          {showErrors && analysis.errors.length > 0 && draft !== "" ? (
            <div
              ref={mirrorRef}
              aria-hidden="true"
              data-testid="display-filter-input-mirror"
              className="pointer-events-none absolute z-[3] overflow-hidden whitespace-pre pl-3 pr-9 py-1.5 text-sm leading-5 text-transparent select-none"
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
          {draft !== "" ? (
            <button
              type="button"
              data-testid="display-filter-clear"
              onClick={() => {
                setDraft("");
                lastWrittenRef.current = "";
                setQuery("");
                setDiagnosticsVisible(true);
                clearDiagnosticsTimer();
                suggestions.notifyChange(0);
                inputRef.current?.focus();
              }}
              aria-label={t("search.display_clear")}
              className="absolute right-1 top-1/2 z-10 -translate-y-1/2 p-1.5 rounded-full text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          ) : null}
          {suggestions.popupOpen ? (
            <div className="absolute top-full right-0 left-0 z-50 mt-1">
              <FilterSuggestionList
                listboxId={suggestions.listboxId}
                label={t("filters.suggestions.list_label")}
                language={language}
                suggestions={suggestions.suggestions}
                activeOptionIndex={suggestions.activeOptionIndex}
                optionId={suggestions.optionId}
                onSetActive={suggestions.setActiveOption}
                onAccept={suggestions.acceptSuggestion}
                testId="display-filter-suggestions"
              />
            </div>
          ) : null}
        </div>
      </div>
      {showGuidance ? (
        <div
          data-testid="display-filter-guidance"
          className="px-0.5 text-xs leading-4 text-gray-500 dark:text-gray-400"
        >
          {t("filters.errors.condition_only_hint")}
        </div>
      ) : null}
      {errorLines.length > 0 ? (
        <div
          role="alert"
          aria-live="polite"
          data-testid="display-filter-errors"
          className="flex flex-col gap-0.5 px-0.5 text-xs leading-4 text-red-600 dark:text-red-400"
        >
          {errorLines.map((line) => (
            <div
              key={line.key}
              data-testid="display-filter-error"
              className="truncate"
            >
              {line.text}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

import { useMemo } from "react";
import type { FilterLanguage, FilterSuggestion } from "../../../search/filters";
import { isKeyboardCardNavigationEnabled } from "../../../utils/keyboardCardNavigationSetting";

interface FilterSuggestionTextProps {
  readonly suggestion: FilterSuggestion;
}

export function FilterSuggestionText({
  suggestion,
}: FilterSuggestionTextProps) {
  const highlight = suggestion.highlight;
  // Value suggestions may localize their display label ("Unknown"/"Chưa rõ")
  // while still inserting the canonical token (`text`).
  const text = suggestion.kind === "value" ? suggestion.label : suggestion.text;
  if (
    highlight === undefined ||
    highlight.end <= highlight.start ||
    highlight.start >= text.length
  ) {
    return <span className="truncate">{text}</span>;
  }
  const start = Math.max(0, Math.min(highlight.start, text.length));
  const end = Math.max(start, Math.min(highlight.end, text.length));
  return (
    <span className="truncate">
      {text.slice(0, start)}
      <span
        data-testid="filter-suggestion-highlight"
        className="font-semibold text-brand-text"
      >
        {text.slice(start, end)}
      </span>
      {text.slice(end)}
    </span>
  );
}

interface FilterSuggestionListProps {
  readonly listboxId: string;
  readonly label: string;
  readonly language: FilterLanguage;
  readonly suggestions: readonly FilterSuggestion[];
  readonly activeOptionIndex: number;
  readonly optionId: (index: number) => string;
  readonly onSetActive: (index: number) => void;
  readonly onAccept: (suggestion: FilterSuggestion) => void;
  readonly testId?: string | undefined;
}

/**
 * Shared compact suggestion listbox: at most MAX_SUGGESTIONS rows, no
 * scrollbar, matched/corrected span highlighted.
 */
export function FilterSuggestionList({
  listboxId,
  label,
  language,
  suggestions,
  activeOptionIndex,
  optionId,
  onSetActive,
  onAccept,
  testId,
}: FilterSuggestionListProps) {
  const numberFormat = useMemo(
    () =>
      new Intl.NumberFormat(language, {
        notation: "compact",
        maximumFractionDigits: 1,
      }),
    [language],
  );
  return (
    <ul
      id={listboxId}
      role="listbox"
      aria-label={label}
      data-testid={testId}
      className="pointer-events-auto flex flex-col overflow-hidden rounded-xl border border-gray-100 bg-white p-1 text-sm text-gray-900 shadow-xl dark:border-gray-700 dark:bg-[#2a2b2f] dark:text-gray-100"
    >
      {suggestions.map((suggestion, index) => {
        const active = index === activeOptionIndex;
        return (
          <li
            key={`${suggestion.kind}:${suggestion.text}:${String(index)}`}
            id={optionId(index)}
            role="option"
            aria-selected={active}
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onMouseEnter={() => {
              onSetActive(index);
            }}
            onClick={() => {
              onAccept(suggestion);
            }}
            onKeyDown={(event) => {
              if (!isKeyboardCardNavigationEnabled()) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onAccept(suggestion);
              }
            }}
            className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 ${
              active ? "bg-gray-100 dark:bg-gray-700/60" : ""
            }`}
          >
            <FilterSuggestionText suggestion={suggestion} />
            {suggestion.count !== undefined ? (
              <span className="shrink-0 text-xs text-gray-400 tabular-nums dark:text-gray-500">
                {numberFormat.format(suggestion.count)}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

import { useId, useMemo, useRef } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  compileFilterInput,
  FIELD_DEFS,
  FIELD_BY_ID,
  isFilterFieldId,
  preferredAlias,
} from "../../../search/filters";
import { acceptedAliases } from "../../../search/filters/fields";
import type { FilterLanguage } from "../../../search/filters";
import { useDisplayFilterQuery } from "../../../hooks/useDisplayFilter";

function templateText(
  template: string,
  values: Readonly<Record<string, string>>,
): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`{{${key}}}`).join(value);
  }
  return out;
}

interface DisplayFilterControlsProps {
  readonly language: FilterLanguage;
}

export function DisplayFilterControls({
  language,
}: DisplayFilterControlsProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useDisplayFilterQuery();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const parsed = useMemo(
    () => compileFilterInput(query, { language }),
    [query, language],
  );
  const errors = useMemo(() => {
    const didYouMean = t("filters.errors.did_you_mean");
    const seen = new Set<string>();
    const lines: { readonly key: string; readonly text: string }[] = [];
    for (const error of parsed.errors) {
      const text: string =
        error.suggestion !== null
          ? templateText(didYouMean, { suggestion: error.suggestion })
          : t(error.i18nKey);
      const key = `${error.code}:${String(error.start)}:${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push({ key, text });
    }
    return lines;
  }, [parsed.errors, t]);

  const appendField = (rawId: string): void => {
    if (!isFilterFieldId(rawId)) return;
    const def = FIELD_BY_ID[rawId];
    const token = `${preferredAlias(def.aliases, language)}:`;
    const next =
      query.trim() === ""
        ? token
        : `${query}${/\s$/.test(query) ? "" : " "}${token}`;
    setQuery(next);
    inputRef.current?.focus();
  };

  return (
    <div
      data-testid="search-settings-display-controls"
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-start gap-1.5">
        <select
          data-testid="display-filter-field-select"
          aria-label={t("search.display_field")}
          value=""
          onChange={(event) => {
            appendField(event.target.value);
          }}
          className="shrink-0 max-w-[9.5rem] px-2 py-1.5 text-sm bg-gray-100 dark:bg-[#1a1b1e] text-gray-900 dark:text-gray-100 rounded-lg outline-none focus:ring-2 focus:ring-brand-primary/50 border border-transparent transition-all"
        >
          <option value="">{t("search.display_choose_field")}</option>
          {FIELD_DEFS.map((def) => (
            <option key={def.id} value={def.id}>
              {`${t(`filters.fields.${def.id}.label`)} · ${acceptedAliases(def.aliases, language).join(" · ")}`}
            </option>
          ))}
        </select>
        <div className="relative flex-1 min-w-0">
          <input
            ref={inputRef}
            id={inputId}
            data-testid="display-filter-input"
            type="text"
            value={query}
            spellCheck={false}
            aria-label={t("search.display_filter")}
            placeholder={t("search.display_placeholder")}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
            className="w-full pl-3 pr-9 py-1.5 text-sm bg-gray-100 dark:bg-[#1a1b1e] text-gray-900 dark:text-gray-100 rounded-lg outline-none focus:ring-2 focus:ring-brand-primary/50 border border-transparent transition-all placeholder:text-gray-400"
          />
          {query !== "" ? (
            <button
              type="button"
              data-testid="display-filter-clear"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              aria-label={t("search.display_clear")}
              className="absolute right-1 top-1/2 -translate-y-1/2 p-1.5 rounded-full text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          ) : null}
        </div>
      </div>
      {errors.length > 0 ? (
        <div
          role="alert"
          aria-live="polite"
          data-testid="display-filter-errors"
          className="flex flex-col gap-0.5 rounded-lg border border-red-200 bg-white/95 px-2.5 py-1.5 text-xs leading-4 text-red-600 dark:border-red-900/60 dark:bg-[#2a2b2f]/95 dark:text-red-400"
        >
          {errors.map((line) => (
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

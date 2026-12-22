import type { FilterError, FilterLanguage } from "../../../../search/filters";
import type { EditorQueryState } from "../../../../search/filters/editor";
import { splitEditorQuery } from "../../../../search/filters/editor";
import { classifyOmniboxInput } from "../../../../omnibox/classifyOmnibox";

export function isOmniboxInput(searchQuery: string): boolean {
  return classifyOmniboxInput(searchQuery).type !== "search";
}

export function deriveEditorQuery(
  isOmniboxCandidate: boolean,
  searchQuery: string,
  language: FilterLanguage,
): EditorQueryState {
  if (isOmniboxCandidate) {
    return { chips: [], inputText: searchQuery, errors: [] };
  }
  return splitEditorQuery(searchQuery, language);
}

export function buildErrorKey(
  inputText: string,
  errors: readonly FilterError[],
): string {
  return errors.length === 0
    ? ""
    : `${inputText}|${errors
        .map(
          (error) =>
            `${error.code}:${String(error.start)}:${String(error.end)}:${error.suggestion ?? ""}`,
        )
        .join(";")}`;
}

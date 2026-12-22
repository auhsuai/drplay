import { useCallback } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  applySuggestion,
  removeChip,
} from "../../../../search/filters";
import type {
  FilterChip,
  FilterError,
  FilterLanguage,
  FilterSuggestion,
  SuggestionResult,
} from "../../../../search/filters";
import {
  applyErrorSuggestion,
  commitEditorInput,
  serializeEditorQuery,
} from "../../../../search/filters/editor";
import { spanTouchesFilterError } from "../filterErrorDisplay";

export function useSearchActions({
  chips,
  errors,
  inputText,
  language,
  suggestionsResult,
  notifyBlocked,
  onSearchChange,
  rememberSelection,
  searchInputRef,
  setSuggestionsEnabled,
  setDismissed,
  setActiveIndex,
}: {
  readonly chips: readonly FilterChip[];
  readonly errors: readonly FilterError[];
  readonly inputText: string;
  readonly language: FilterLanguage;
  readonly suggestionsResult: SuggestionResult;
  readonly notifyBlocked: () => void;
  readonly onSearchChange: (query: string) => void;
  readonly rememberSelection: (start: number, end?: number) => void;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly setSuggestionsEnabled: Dispatch<SetStateAction<boolean>>;
  readonly setDismissed: Dispatch<SetStateAction<boolean>>;
  readonly setActiveIndex: Dispatch<SetStateAction<number>>;
}): {
  readonly acceptSuggestion: (suggestion: FilterSuggestion) => void;
  readonly removeChipById: (id: string) => void;
  readonly editChipById: (id: string) => void;
  readonly clearSearch: () => void;
  readonly dismissSuggestions: () => void;
  readonly commitCurrentInput: () => boolean;
  readonly applyFirstErrorSuggestion: () => boolean;
} {
  const acceptSuggestion = useCallback(
    (suggestion: FilterSuggestion) => {
      // A suggestion is allowed during an error only when it edits the
      // errored token itself; picking a new field/value is blocked.
      if (
        errors.length > 0 &&
        !spanTouchesFilterError(
          suggestionsResult.replaceStart,
          suggestionsResult.replaceEnd,
          errors,
        )
      ) {
        notifyBlocked();
        return;
      }
      const applied = applySuggestion(inputText, suggestionsResult, suggestion);
      if (suggestion.kind === "value") {
        const committed = commitEditorInput(chips, applied.value, language);
        if (committed.chips.length > chips.length) {
          const nextQuery = serializeEditorQuery(
            committed.chips,
            committed.inputText,
          );
          rememberSelection(committed.inputText.length);
          onSearchChange(nextQuery);
          setSuggestionsEnabled(true);
          setDismissed(false);
          setActiveIndex(0);
          searchInputRef.current?.focus();
          return;
        }
      }
      const nextQuery = serializeEditorQuery(chips, applied.value);
      rememberSelection(applied.cursorPos);
      onSearchChange(nextQuery);
      setSuggestionsEnabled(true);
      setDismissed(false);
      setActiveIndex(0);
      searchInputRef.current?.focus();
    },
    [
      chips,
      errors,
      inputText,
      language,
      notifyBlocked,
      onSearchChange,
      rememberSelection,
      searchInputRef,
      suggestionsResult,
      setActiveIndex,
      setDismissed,
      setSuggestionsEnabled,
    ],
  );

  const removeChipById = useCallback(
    (id: string) => {
      const remaining = removeChip(chips, id);
      const nextQuery = serializeEditorQuery(remaining, inputText);
      rememberSelection(inputText.length);
      onSearchChange(nextQuery);
      setSuggestionsEnabled(true);
      setDismissed(false);
      setActiveIndex(0);
      searchInputRef.current?.focus();
    },
    [
      chips,
      inputText,
      onSearchChange,
      rememberSelection,
      searchInputRef,
      setActiveIndex,
      setDismissed,
      setSuggestionsEnabled,
    ],
  );

  const editChipById = useCallback(
    (id: string) => {
      const chip = chips.find((candidate) => candidate.id === id);
      if (chip === undefined) return;
      const remaining = removeChip(chips, id);
      const nextInput =
        inputText === ""
          ? chip.text
          : `${inputText}${/\s$/.test(inputText) ? "" : " "}${chip.text}`;
      const nextQuery = serializeEditorQuery(remaining, nextInput);
      rememberSelection(nextInput.length);
      onSearchChange(nextQuery);
      setSuggestionsEnabled(true);
      setDismissed(false);
      setActiveIndex(0);
      searchInputRef.current?.focus();
    },
    [
      chips,
      inputText,
      onSearchChange,
      rememberSelection,
      searchInputRef,
      setActiveIndex,
      setDismissed,
      setSuggestionsEnabled,
    ],
  );

  const clearSearch = useCallback(() => {
    rememberSelection(0);
    onSearchChange("");
    setSuggestionsEnabled(false);
    setDismissed(false);
    setActiveIndex(0);
  }, [
    onSearchChange,
    rememberSelection,
    setActiveIndex,
    setDismissed,
    setSuggestionsEnabled,
  ]);

  const dismissSuggestions = useCallback(() => {
    setDismissed(true);
    setSuggestionsEnabled(false);
  }, [setDismissed, setSuggestionsEnabled]);

  const commitCurrentInput = useCallback((): boolean => {
    const committed = commitEditorInput(chips, inputText, language);
    if (committed.chips.length === chips.length) return false;
    if (errors.length > 0) {
      notifyBlocked();
      return false;
    }
    rememberSelection(committed.inputText.length);
    const nextQuery = serializeEditorQuery(
      committed.chips,
      committed.inputText,
    );
    onSearchChange(nextQuery);
    setSuggestionsEnabled(true);
    setDismissed(false);
    setActiveIndex(0);
    searchInputRef.current?.focus();
    return true;
  }, [
    chips,
    errors,
    inputText,
    language,
    notifyBlocked,
    onSearchChange,
    rememberSelection,
    searchInputRef,
    setActiveIndex,
    setDismissed,
    setSuggestionsEnabled,
  ]);

  const applyFirstErrorSuggestion = useCallback((): boolean => {
    const error = errors.find((candidate) => candidate.suggestion !== null);
    if (error === undefined) return false;
    const applied = applyErrorSuggestion(inputText, error);
    if (applied === null) return false;
    rememberSelection(applied.cursorPos);
    const nextQuery = serializeEditorQuery(chips, applied.value);
    onSearchChange(nextQuery);
    setSuggestionsEnabled(true);
    setDismissed(false);
    setActiveIndex(0);
    searchInputRef.current?.focus();
    return true;
  }, [
    chips,
    errors,
    inputText,
    onSearchChange,
    rememberSelection,
    searchInputRef,
    setActiveIndex,
    setDismissed,
    setSuggestionsEnabled,
  ]);

  return {
    acceptSuggestion,
    removeChipById,
    editChipById,
    clearSearch,
    dismissSuggestions,
    commitCurrentInput,
    applyFirstErrorSuggestion,
  };
}

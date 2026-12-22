import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { applySuggestion, getSuggestions } from "../../../search/filters";
import type {
  AvailableValuesMap,
  FilterLanguage,
  FilterSuggestion,
  SuggestionResult,
} from "../../../search/filters";

const EMPTY_RESULT: SuggestionResult = {
  suggestions: [],
  replaceStart: 0,
  replaceEnd: 0,
  cursorPosAfter: 0,
};

interface UseFilterSuggestionPopupArgs {
  readonly text: string;
  readonly language: FilterLanguage;
  readonly availableValues?: AvailableValuesMap | undefined;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onApply: (nextText: string, cursorPos: number) => void;
  readonly canApply?:
    | ((suggestion: FilterSuggestion, result: SuggestionResult) => boolean)
    | undefined;
  readonly onPopupOpenChange?: ((isOpen: boolean) => void) | undefined;
}

export interface FilterSuggestionPopupController {
  readonly suggestions: readonly FilterSuggestion[];
  readonly result: SuggestionResult;
  readonly popupOpen: boolean;
  readonly activeOptionIndex: number;
  readonly activeDescendantId: string | undefined;
  readonly listboxId: string;
  readonly optionId: (index: number) => string;
  readonly setActiveOption: (index: number) => void;
  readonly acceptSuggestion: (suggestion: FilterSuggestion) => void;
  readonly handleKeyDown: (
    event: ReactKeyboardEvent<HTMLInputElement>,
  ) => boolean;
  readonly notifyChange: (caret: number) => void;
  readonly syncCursor: () => void;
  readonly handleFocus: () => void;
  readonly handleBlur: () => void;
  readonly handleSelect: () => void;
  readonly handleCompositionStart: () => void;
  readonly handleCompositionEnd: () => void;
  readonly dismissSuggestions: () => void;
}

/**
 * Local, synchronous filter suggestions for a plain filter input (no chips).
 * Every keystroke computes from the pre-indexed in-memory snapshot in the same
 * render — no debounce or timer ever gates the list.
 */
export function useFilterSuggestionPopup({
  text,
  language,
  availableValues,
  inputRef,
  onApply,
  canApply,
  onPopupOpenChange,
}: UseFilterSuggestionPopupArgs): FilterSuggestionPopupController {
  const [cursorPos, setCursorPos] = useState(text.length);
  const [activeIndex, setActiveIndex] = useState(0);
  const [suggestionsEnabled, setSuggestionsEnabled] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const isComposingRef = useRef(false);
  const rawId = useId();
  const listboxId = useMemo(
    () => `filter-suggestions-${rawId.replace(/:/g, "")}`,
    [rawId],
  );

  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const result = useMemo(() => {
    if (!suggestionsEnabled || isComposing) return EMPTY_RESULT;
    return getSuggestions(text, safeCursor, { language, availableValues });
  }, [
    suggestionsEnabled,
    isComposing,
    text,
    safeCursor,
    language,
    availableValues,
  ]);
  const popupOpen =
    suggestionsEnabled &&
    !dismissed &&
    !isComposing &&
    result.suggestions.length > 0;
  const suggestions = useMemo(
    () => (popupOpen ? result.suggestions : []),
    [popupOpen, result],
  );
  const activeOptionIndex =
    suggestions.length === 0
      ? 0
      : Math.min(activeIndex, suggestions.length - 1);
  const activeDescendantId = popupOpen
    ? `${listboxId}-option-${String(activeOptionIndex)}`
    : undefined;
  const optionId = useCallback(
    (index: number) => `${listboxId}-option-${String(index)}`,
    [listboxId],
  );

  useEffect(() => {
    onPopupOpenChange?.(popupOpen);
  }, [onPopupOpenChange, popupOpen]);

  const syncCursor = useCallback(() => {
    const input = inputRef.current;
    if (input === null) return;
    setCursorPos(input.selectionStart ?? text.length);
  }, [inputRef, text.length]);

  const notifyChange = useCallback((caret: number) => {
    setCursorPos(Math.max(0, caret));
    setSuggestionsEnabled(true);
    setDismissed(false);
    setActiveIndex(0);
  }, []);

  const applyChosen = useCallback(
    (suggestion: FilterSuggestion) => {
      if (canApply !== undefined && !canApply(suggestion, result)) return;
      const applied = applySuggestion(text, result, suggestion);
      setCursorPos(applied.cursorPos);
      setSuggestionsEnabled(true);
      setDismissed(false);
      setActiveIndex(0);
      onApply(applied.value, applied.cursorPos);
    },
    [canApply, onApply, result, text],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>): boolean => {
      if (isComposingRef.current || event.nativeEvent.isComposing) {
        if (event.key === "Enter") {
          event.stopPropagation();
          return true;
        }
        return false;
      }
      if (!popupOpen) return false;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex(
          suggestions.length === 0
            ? 0
            : (activeOptionIndex + 1) % suggestions.length,
        );
        return true;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex(
          suggestions.length === 0
            ? 0
            : (activeOptionIndex - 1 + suggestions.length) % suggestions.length,
        );
        return true;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setDismissed(true);
        return true;
      }
      if (
        event.key === "Tab" &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault();
        const chosen = suggestions[activeOptionIndex];
        if (chosen !== undefined) applyChosen(chosen);
        return true;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const chosen = suggestions[activeOptionIndex];
        if (chosen !== undefined) applyChosen(chosen);
        return true;
      }
      return false;
    },
    [activeOptionIndex, applyChosen, popupOpen, suggestions],
  );

  const handleFocus = useCallback(() => {
    setSuggestionsEnabled(true);
    setDismissed(false);
    syncCursor();
  }, [syncCursor]);

  const handleBlur = useCallback(() => {
    setSuggestionsEnabled(false);
  }, []);

  const handleSelect = useCallback(() => {
    syncCursor();
  }, [syncCursor]);

  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
    setIsComposing(true);
    setSuggestionsEnabled(false);
  }, []);

  const handleCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
    setIsComposing(false);
    setSuggestionsEnabled(true);
    setDismissed(false);
    setActiveIndex(0);
    syncCursor();
  }, [syncCursor]);

  const dismissSuggestions = useCallback(() => {
    setDismissed(true);
  }, []);

  return {
    suggestions,
    result,
    popupOpen,
    activeOptionIndex,
    activeDescendantId,
    listboxId,
    optionId,
    setActiveOption: setActiveIndex,
    acceptSuggestion: applyChosen,
    handleKeyDown,
    notifyChange,
    syncCursor,
    handleFocus,
    handleBlur,
    handleSelect,
    handleCompositionStart,
    handleCompositionEnd,
    dismissSuggestions,
  };
}

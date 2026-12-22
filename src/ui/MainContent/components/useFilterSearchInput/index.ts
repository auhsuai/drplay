import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  ChangeEvent,
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
} from "react";
import type { TFunction } from "i18next";
import {
  applySuggestion,
  countFilterConditionTokens,
  getSuggestions,
  removeChip,
} from "../../../../search/filters";
import { spanTouchesFilterError, templateText } from "../filterErrorDisplay";
import { useBlockedFieldNotice } from "../useBlockedFieldNotice";
import {
  applyErrorSuggestion,
  commitEditorInput,
  serializeEditorQuery,
  splitEditorQuery,
} from "../../../../search/filters/editor";
import type {
  AvailableValuesMap,
  FilterChip,
  FilterError,
  FilterLanguage,
  FilterSuggestion,
  SuggestionResult,
} from "../../../../search/filters";
import { useClickOutside } from "../../../../hooks/useClickOutside";
import { classifyOmniboxInput } from "../../../../omnibox/classifyOmnibox";
import { prefersReducedMotion } from "../prefersReducedMotion";

const EMPTY_SUGGESTIONS: SuggestionResult = {
  suggestions: [],
  replaceStart: 0,
  replaceEnd: 0,
  cursorPosAfter: 0,
};

interface UseFilterSearchInputArgs {
  readonly searchQuery: string;
  readonly onSearchChange: (query: string) => void;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly fieldRef: RefObject<HTMLDivElement | null>;
  readonly mirrorRef: RefObject<HTMLDivElement | null>;
  readonly language: FilterLanguage;
  readonly t: TFunction;
  readonly onSearchEnter?: (() => boolean) | undefined;
  readonly availableValues?: AvailableValuesMap | undefined;
}

interface PendingSelection {
  readonly start: number;
  readonly end: number;
}

export type ChipPanelAnimation = "none" | "enter" | "exit";

interface ChipPanelState {
  readonly collapsed: boolean;
  readonly animation: ChipPanelAnimation;
  readonly reducedMotion: boolean;
}

export interface FilterSearchInputController {
  readonly chips: readonly FilterChip[];
  readonly inputText: string;
  readonly errors: readonly FilterError[];
  readonly showErrors: boolean;
  readonly blockedNotice: boolean;
  readonly chipPanelCollapsed: boolean;
  readonly chipPanelAnimation: ChipPanelAnimation;
  readonly chipPanelReducedMotion: boolean;
  readonly toggleChips: () => void;
  readonly suggestions: readonly FilterSuggestion[];
  readonly popupOpen: boolean;
  readonly activeOptionIndex: number;
  readonly activeDescendantId: string | undefined;
  readonly listboxId: string;
  readonly optionId: (index: number) => string;
  readonly handleChange: (event: ChangeEvent<HTMLInputElement>) => void;
  readonly handleKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  readonly handleKeyUp: () => void;
  readonly handleFocus: () => void;
  readonly handleBlur: () => void;
  readonly handleSelect: () => void;
  readonly handleCompositionStart: () => void;
  readonly handleCompositionEnd: () => void;
  readonly syncMirror: () => void;
  readonly acceptSuggestion: (suggestion: FilterSuggestion) => void;
  readonly setActiveOption: (index: number) => void;
  readonly dismissSuggestions: () => void;
  readonly removeChipById: (id: string) => void;
  readonly editChipById: (id: string) => void;
  readonly clearSearch: () => void;
  readonly formatRemoveLabel: (chipText: string) => string;
  readonly formatDidYouMean: (suggestion: string) => string;
}

export function useFilterSearchInput({
  searchQuery,
  onSearchChange,
  searchInputRef,
  fieldRef,
  mirrorRef,
  language,
  t,
  onSearchEnter,
  availableValues,
}: UseFilterSearchInputArgs): FilterSearchInputController {
  const isOmniboxCandidate = useMemo(
    () => classifyOmniboxInput(searchQuery).type !== "search",
    [searchQuery],
  );
  const editor = useMemo(() => {
    if (isOmniboxCandidate) {
      return { chips: [], inputText: searchQuery, errors: [] };
    }
    return splitEditorQuery(searchQuery, language);
  }, [isOmniboxCandidate, searchQuery, language]);
  const { chips, inputText, errors } = editor;

  const [cursorPos, setCursorPos] = useState(searchQuery.length);
  const [activeIndex, setActiveIndex] = useState(0);
  const [suggestionsEnabled, setSuggestionsEnabled] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const isComposingRef = useRef(false);
  const [chipPanel, setChipPanel] = useState<ChipPanelState>(() => ({
    collapsed: false,
    animation: "none",
    reducedMotion: prefersReducedMotion(),
  }));
  const pendingSelectionRef = useRef<PendingSelection | null>(null);
  const rawId = useId();
  const listboxId = useMemo(
    () => `filter-suggestions-${rawId.replace(/:/g, "")}`,
    [rawId],
  );
  const errorKey =
    errors.length === 0
      ? ""
      : `${inputText}|${errors
          .map(
            (error) =>
              `${error.code}:${String(error.start)}:${String(error.end)}:${error.suggestion ?? ""}`,
          )
          .join(";")}`;
  const { blockedNotice, notifyBlocked } = useBlockedFieldNotice(errorKey);

  const safeCursor = Math.max(0, Math.min(cursorPos, inputText.length));
  const suggestionsResult = useMemo(() => {
    if (!suggestionsEnabled || isComposing || isOmniboxCandidate) {
      return EMPTY_SUGGESTIONS;
    }
    return getSuggestions(inputText, safeCursor, {
      language,
      availableValues,
    });
  }, [
    suggestionsEnabled,
    isComposing,
    isOmniboxCandidate,
    inputText,
    safeCursor,
    language,
    availableValues,
  ]);
  const popupOpen =
    suggestionsEnabled &&
    !dismissed &&
    !isComposing &&
    suggestionsResult.suggestions.length > 0;
  const suggestions = popupOpen ? suggestionsResult.suggestions : [];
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
  // Inline errors persist while the condition is invalid: no debounce, no
  // click/select auto-hide.
  const showErrors = !isComposing && !isOmniboxCandidate && errors.length > 0;

  const collapseChips = useCallback(() => {
    const reducedMotion = prefersReducedMotion();
    setChipPanel((previous) =>
      previous.collapsed
        ? previous
        : {
            collapsed: true,
            animation: reducedMotion ? "none" : "exit",
            reducedMotion,
          },
    );
  }, []);

  const toggleChips = useCallback(() => {
    const reducedMotion = prefersReducedMotion();
    setChipPanel((previous) =>
      previous.collapsed
        ? { collapsed: false, animation: "enter", reducedMotion }
        : {
            collapsed: true,
            animation: reducedMotion ? "none" : "exit",
            reducedMotion,
          },
    );
  }, []);

  const syncCursor = useCallback(() => {
    const input = searchInputRef.current;
    if (input === null) return;
    setCursorPos(input.selectionStart ?? input.value.length);
  }, [searchInputRef]);

  const syncMirror = useCallback(() => {
    const input = searchInputRef.current;
    const mirror = mirrorRef.current;
    if (input === null || mirror === null) return;
    mirror.style.left = `${String(input.offsetLeft)}px`;
    mirror.style.top = `${String(input.offsetTop)}px`;
    mirror.style.width = `${String(input.clientWidth)}px`;
    mirror.style.height = `${String(input.clientHeight)}px`;
    mirror.scrollLeft = input.scrollLeft;
  }, [mirrorRef, searchInputRef]);

  useLayoutEffect(() => {
    syncMirror();
  }, [
    syncMirror,
    inputText,
    chips.length,
    errors,
    showErrors,
    searchQuery,
    chipPanel.collapsed,
  ]);

  useEffect(() => {
    window.addEventListener("resize", syncMirror);
    return () => {
      window.removeEventListener("resize", syncMirror);
    };
  }, [syncMirror]);

  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    const input = searchInputRef.current;
    if (pending === null || input === null) return;
    pendingSelectionRef.current = null;
    const max = input.value.length;
    input.setSelectionRange(
      Math.min(pending.start, max),
      Math.min(pending.end, max),
    );
  }, [inputText, searchQuery, chips.length, searchInputRef]);

  useClickOutside(
    fieldRef,
    () => {
      setDismissed(true);
      setSuggestionsEnabled(false);
    },
    popupOpen,
  );

  const rememberSelection = useCallback((start: number, end = start) => {
    const safeStart = Math.max(0, start);
    const safeEnd = Math.max(safeStart, end);
    pendingSelectionRef.current = { start: safeStart, end: safeEnd };
    setCursorPos(safeEnd);
  }, []);

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const nextText = event.target.value;
    const caret = event.target.selectionStart ?? nextText.length;
    const composing = isComposingRef.current;
    let nextQuery = serializeEditorQuery(chips, nextText);
    const derived = splitEditorQuery(nextQuery, language);
    // While an error is unresolved, starting a new filter field/condition is
    // blocked; edits to the invalid token and plain free text stay allowed.
    const addsNewField =
      countFilterConditionTokens(nextText) >
      countFilterConditionTokens(inputText);
    const addsChipWhileErrorRemains =
      derived.chips.length > chips.length && derived.errors.length > 0;
    if (errors.length > 0 && (addsNewField || addsChipWhileErrorRemains)) {
      event.currentTarget.value = inputText;
      notifyBlocked();
      return;
    }
    if (derived.chips.length > chips.length) {
      nextQuery = serializeEditorQuery(derived.chips, derived.inputText);
    }
    onSearchChange(nextQuery);
    setCursorPos(caret);
    setActiveIndex(0);
    if (!composing) {
      setSuggestionsEnabled(true);
      setDismissed(false);
    }
  };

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
    [chips, inputText, onSearchChange, rememberSelection, searchInputRef],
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
    [chips, inputText, onSearchChange, rememberSelection, searchInputRef],
  );

  const clearSearch = useCallback(() => {
    rememberSelection(0);
    onSearchChange("");
    setSuggestionsEnabled(false);
    setDismissed(false);
    setActiveIndex(0);
  }, [onSearchChange, rememberSelection]);

  const dismissSuggestions = useCallback(() => {
    setDismissed(true);
    setSuggestionsEnabled(false);
  }, []);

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
  ]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (
      event.key === "Enter" &&
      (isComposingRef.current || event.nativeEvent.isComposing)
    ) {
      // IME owns this Enter: keep the window-level shortcut from activating
      // the go-to row as if it were a plain Enter.
      event.stopPropagation();
      return;
    }
    if (isComposingRef.current || event.nativeEvent.isComposing) return;

    if (popupOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex(
          suggestions.length === 0
            ? 0
            : (activeOptionIndex + 1) % suggestions.length,
        );
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex(
          suggestions.length === 0
            ? 0
            : (activeOptionIndex - 1 + suggestions.length) % suggestions.length,
        );
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setDismissed(true);
        return;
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
        if (chosen !== undefined) acceptSuggestion(chosen);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const chosen = suggestions[activeOptionIndex];
        if (chosen !== undefined) acceptSuggestion(chosen);
        return;
      }
    }

    if (
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      if (showErrors && applyFirstErrorSuggestion()) {
        event.preventDefault();
        return;
      }
      if (commitCurrentInput()) {
        event.preventDefault();
      }
      return;
    }

    if (
      event.key === "Backspace" &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey
    ) {
      const input = event.currentTarget;
      const caretAtStart =
        input.selectionStart === 0 && input.selectionEnd === 0;
      if (chips.length > 0 && (inputText === "" || caretAtStart)) {
        event.preventDefault();
        const last = chips[chips.length - 1];
        if (last !== undefined) removeChipById(last.id);
      }
      return;
    }

    // Space collapses active chips to the count badge (also when this space
    // commits the pending condition into the first chip); the input keeps its
    // normal space/commit behavior.
    if (
      event.key === " " &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !showErrors &&
      (chips.length > 0 ||
        commitEditorInput(chips, `${inputText} `, language).chips.length >
          chips.length)
    ) {
      collapseChips();
    }

    if (event.key === "Enter" && onSearchEnter !== undefined) {
      if (event.defaultPrevented) return;
      if (onSearchEnter()) event.preventDefault();
    }
  };

  const handleKeyUp = () => {
    syncCursor();
  };

  const handleFocus = () => {
    setSuggestionsEnabled(true);
    setDismissed(false);
    syncMirror();
    const input = searchInputRef.current;
    if (
      input !== null &&
      input.value.length > 0 &&
      input.selectionStart === 0 &&
      input.selectionEnd === 0
    ) {
      input.setSelectionRange(input.value.length, input.value.length);
      setCursorPos(input.value.length);
      return;
    }
    syncCursor();
  };

  const handleBlur = () => {
    setSuggestionsEnabled(false);
    syncMirror();
  };

  const handleSelect = () => {
    syncCursor();
  };

  const handleCompositionStart = () => {
    isComposingRef.current = true;
    setIsComposing(true);
    setSuggestionsEnabled(false);
  };

  const handleCompositionEnd = () => {
    isComposingRef.current = false;
    setIsComposing(false);
    setSuggestionsEnabled(true);
    setDismissed(false);
    setActiveIndex(0);
    syncCursor();
  };

  const formatRemoveLabel = useCallback(
    (chipText: string) =>
      templateText(t("filters.chips.remove"), { filter: chipText }),
    [t],
  );
  const formatDidYouMean = useCallback(
    (suggestion: string) =>
      templateText(t("filters.errors.did_you_mean"), { suggestion }),
    [t],
  );

  return {
    chips,
    inputText,
    errors,
    showErrors,
    blockedNotice,
    chipPanelCollapsed: chipPanel.collapsed,
    chipPanelAnimation: chipPanel.animation,
    chipPanelReducedMotion: chipPanel.reducedMotion,
    toggleChips,
    suggestions,
    popupOpen,
    activeOptionIndex,
    activeDescendantId,
    listboxId,
    optionId,
    handleChange,
    handleKeyDown,
    handleKeyUp,
    handleFocus,
    handleBlur,
    handleSelect,
    handleCompositionStart,
    handleCompositionEnd,
    syncMirror,
    acceptSuggestion,
    setActiveOption: setActiveIndex,
    dismissSuggestions,
    removeChipById,
    editChipById,
    clearSearch,
    formatRemoveLabel,
    formatDidYouMean,
  };
}

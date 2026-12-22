import type {
  ChangeEvent,
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
} from "react";
import type { TFunction } from "i18next";
import type {
  AvailableValuesMap,
  FilterChip,
  FilterError,
  FilterLanguage,
  FilterSuggestion,
} from "../../../../search/filters";

export interface UseFilterSearchInputArgs {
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

export interface PendingSelection {
  readonly start: number;
  readonly end: number;
}

export type ChipPanelAnimation = "none" | "enter" | "exit";

export interface ChipPanelState {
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

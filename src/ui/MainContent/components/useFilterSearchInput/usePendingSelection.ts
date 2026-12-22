import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { PendingSelection } from "./types";

export function usePendingSelection(
  searchInputRef: RefObject<HTMLInputElement | null>,
  inputText: string,
  searchQuery: string,
  chipsCount: number,
): {
  readonly cursorPos: number;
  readonly setCursorPos: Dispatch<SetStateAction<number>>;
  readonly syncCursor: () => void;
  readonly rememberSelection: (start: number, end?: number) => void;
} {
  const [cursorPos, setCursorPos] = useState(searchQuery.length);
  const pendingSelectionRef = useRef<PendingSelection | null>(null);

  const syncCursor = useCallback(() => {
    const input = searchInputRef.current;
    if (input === null) return;
    setCursorPos(input.selectionStart ?? input.value.length);
  }, [searchInputRef]);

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
  }, [inputText, searchQuery, chipsCount, searchInputRef]);

  const rememberSelection = useCallback((start: number, end = start) => {
    const safeStart = Math.max(0, start);
    const safeEnd = Math.max(safeStart, end);
    pendingSelectionRef.current = { start: safeStart, end: safeEnd };
    setCursorPos(safeEnd);
  }, []);

  return { cursorPos, setCursorPos, syncCursor, rememberSelection };
}

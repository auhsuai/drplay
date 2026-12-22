import { useCallback, useEffect, useLayoutEffect } from "react";
import type { RefObject } from "react";
import type { FilterError } from "../../../../search/filters";

export function useMirrorSync({
  searchInputRef,
  mirrorRef,
  inputText,
  chipsCount,
  errors,
  showErrors,
  searchQuery,
  chipPanelCollapsed,
}: {
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly mirrorRef: RefObject<HTMLDivElement | null>;
  readonly inputText: string;
  readonly chipsCount: number;
  readonly errors: readonly FilterError[];
  readonly showErrors: boolean;
  readonly searchQuery: string;
  readonly chipPanelCollapsed: boolean;
}): { readonly syncMirror: () => void } {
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
    chipsCount,
    errors,
    showErrors,
    searchQuery,
    chipPanelCollapsed,
  ]);

  useEffect(() => {
    window.addEventListener("resize", syncMirror);
    return () => {
      window.removeEventListener("resize", syncMirror);
    };
  }, [syncMirror]);

  return { syncMirror };
}

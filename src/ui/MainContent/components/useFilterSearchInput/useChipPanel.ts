import { useCallback, useState } from "react";
import { prefersReducedMotion } from "../prefersReducedMotion";
import type { ChipPanelState } from "./types";

export function useChipPanel(): {
  readonly chipPanel: ChipPanelState;
  readonly collapseChips: () => void;
  readonly toggleChips: () => void;
} {
  const [chipPanel, setChipPanel] = useState<ChipPanelState>(() => ({
    collapsed: false,
    animation: "none",
    reducedMotion: prefersReducedMotion(),
  }));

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

  return { chipPanel, collapseChips, toggleChips };
}

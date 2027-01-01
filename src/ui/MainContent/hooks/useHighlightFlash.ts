import React, { useState } from "react";

// One locate flash: light accent tint for ~1s then fade, matching the
// .flash-highlight CSS animation duration (App.css).
export const FLASH_DURATION_MS = 1000;
// Accent tint for "selected (bulk mode)" cards. Playing cards deliberately do
// NOT use it: the user design wants the now-playing card to look exactly like
// the hovered idle card (gray bg + blue title/icon + soft shadow) but WITHOUT
// the hover lift, so it shares the idle hover palette instead of the accent.
export const ACCENT_CARD_TINT = "bg-brand-primary/10 dark:bg-brand-primary/20";
export const ACCENT_CARD_TINT_HOVER =
  "hover:bg-brand-primary/20 dark:hover:bg-brand-primary/30";

export function useHighlightFlash({
  isHighlighted,
  highlightTrigger,
}: {
  isHighlighted?: boolean | undefined;
  highlightTrigger?: number | undefined;
}): boolean {
  const [isFlashOn, setIsFlashOn] = useState(false);
  const [prev, setPrev] = useState<{
    highlighted: boolean;
    trigger: number | undefined;
  }>({ highlighted: false, trigger: undefined });

  const highlighted = isHighlighted === true;
  if (prev.highlighted !== highlighted || prev.trigger !== highlightTrigger) {
    setPrev({ highlighted, trigger: highlightTrigger });
    setIsFlashOn(highlighted);
  }

  React.useEffect(() => {
    if (!highlighted) return;
    // Single flash: one on→off cycle is the intended "located" cue.
    // Scrolling is owned by the virtualizer (useHighlightScroll); the card
    // only paints the flash once the locate controller enables it.
    const timer = setTimeout(() => {
      setIsFlashOn(false);
    }, FLASH_DURATION_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [highlighted, highlightTrigger]);

  return isFlashOn;
}

import type { SuggestionHighlight } from "../types";

export function matchHighlight(
  text: string,
  start: number,
  length: number,
): SuggestionHighlight | undefined {
  if (length <= 0 || text.length === 0) return undefined;
  const safeStart = Math.max(0, Math.min(start, text.length - 1));
  const end = Math.min(text.length, safeStart + length);
  return end > safeStart ? { start: safeStart, end } : undefined;
}

/** Highlight the chars that differ between what was typed and the fix. */
export function correctionHighlight(
  typedLower: string,
  targetText: string,
): SuggestionHighlight | undefined {
  const targetLower = targetText.toLowerCase();
  const maxPrefix = Math.min(typedLower.length, targetLower.length);
  let prefix = 0;
  while (prefix < maxPrefix && typedLower[prefix] === targetLower[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < typedLower.length - prefix &&
    suffix < targetLower.length - prefix &&
    typedLower[typedLower.length - 1 - suffix] ===
      targetLower[targetLower.length - 1 - suffix]
  ) {
    suffix++;
  }
  const start = prefix;
  const end = Math.max(start + 1, targetText.length - suffix);
  return (
    matchHighlight(targetText, start, end - start) ??
    matchHighlight(targetText, 0, targetText.length)
  );
}

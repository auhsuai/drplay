import { AudioController } from "../../../lib/AudioController";
import { useSkipSegmentsStore } from "../../../store/skipSegmentsStore";

/**
 * Dismiss the offered prompt WITHOUT skipping (the pill's ✕).
 *
 * Records a suppression, exactly like a dismissal must: the user said "not this
 * one", so the range must not be offered again for this load. Distinct from
 * skipping, which also seeks and marks the segment consumed.
 */
export function dismissPrompt(): void {
  const state = useSkipSegmentsStore.getState();
  const prompt = state.activePrompt;
  if (prompt === null) return;
  state.suppress(prompt.id);
  state.setPrompt(null);
}

/**
 * Skip the segment the manual-mode prompt is offering (M2).
 *
 * Module-level so BOTH the Enter command and the pill's click handler can call
 * it without a React context. A no-op without a prompt: the caller cannot know
 * whether a prompt is open (Enter is a global chord), and a stray call must
 * never move the playhead.
 */
export function skipPromptNow(): void {
  const state = useSkipSegmentsStore.getState();
  const prompt = state.activePrompt;
  if (prompt === null) return;

  AudioController.getInstance().seek(prompt.end);
  // Marked as skipped for the same reason auto mode does: one jump per segment
  // per load (A2), so returning into the range does not skip it again.
  state.markSkipped(prompt.id);
  state.setPrompt(null);
}

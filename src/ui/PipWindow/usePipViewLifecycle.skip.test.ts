// @vitest-environment jsdom
//
// The PiP capture-phase blocker swallows EVERY key, so the skip prompt — which
// the main window publishes and which advertises `Enter` — would be unusable by
// keyboard unless Enter is let through while (and only while) a prompt exists.
//
// This file tests the decision at its own seam rather than through a mounted
// window: the exception lives in ONE predicate
// (`shouldPassPipSkipEnterKey`), and asserting it directly pins both halves of
// the contract — the key shape and the "prompt present" gate — without
// depending on the ordering of two `window` listeners on the same target.
import { afterEach, describe, expect, it } from "vitest";
import {
  setPipSkipPromptPresent,
  shouldPassPipSkipEnterKey,
} from "./usePipViewLifecycle";

function key(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent("keydown", { cancelable: true, ...init });
}

describe("setPipSkipPromptPresent / shouldPassPipSkipEnterKey", () => {
  afterEach(() => {
    // Module scope outlives every test in this file: leaving a prompt "present"
    // would silently turn the next test's blocker exception on.
    setPipSkipPromptPresent(false);
  });

  it("lets a bare Enter through only while a prompt is on offer", () => {
    expect(shouldPassPipSkipEnterKey(key({ key: "Enter" }))).toBe(false);

    setPipSkipPromptPresent(true);
    expect(shouldPassPipSkipEnterKey(key({ key: "Enter" }))).toBe(true);

    setPipSkipPromptPresent(false);
    expect(shouldPassPipSkipEnterKey(key({ key: "Enter" }))).toBe(false);
  });

  it("keeps every modifier variant blocked even with a prompt present", () => {
    setPipSkipPromptPresent(true);

    for (const init of [
      { key: "Enter", shiftKey: true },
      { key: "Enter", ctrlKey: true },
      { key: "Enter", altKey: true },
      { key: "Enter", metaKey: true },
    ] satisfies KeyboardEventInit[]) {
      expect(shouldPassPipSkipEnterKey(key(init))).toBe(false);
    }
  });

  it("does not open a second exception for any other key", () => {
    setPipSkipPromptPresent(true);

    // Space/arrows stay swallowed: the app's transport chords are bound on the
    // MAIN document, and letting them fire here would drive playback twice.
    for (const pressed of [" ", "ArrowRight", "p", "Escape"]) {
      expect(shouldPassPipSkipEnterKey(key({ key: pressed }))).toBe(false);
    }
  });
});

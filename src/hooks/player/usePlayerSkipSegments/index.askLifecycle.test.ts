// @vitest-environment jsdom
import { audioMock, toastMock, mockedResolve, SEGMENTS_CHANGED, segment, store, setEveryCategory, resolveWith, mountAndLoad, tick } from "./usePlayerSkipSegmentsTestUtils";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { usePlayerStore } from "../../../store/playerStore";
import { __resetSkipSegmentsStoreForTest } from "../../../store/skipSegmentsStore";
import { dismissPrompt, skipPromptNow } from "./index";

beforeEach(() => {
  audioMock.on.mockReset();
  audioMock.seek.mockReset();
  audioMock.getDuration.mockReset();
  audioMock.getDuration.mockReturnValue(300);
  audioMock.handlers.clear();
  audioMock.on.mockImplementation(
    (event: string, handler: (payload: unknown) => void) => {
      const forEvent = audioMock.handlers.get(event) ?? new Set();
      forEvent.add(handler);
      audioMock.handlers.set(event, forEvent);
      return () => {
        forEvent.delete(handler);
      };
    },
  );

  mockedResolve.mockReset();
  resolveWith([]);
  toastMock.mockReset();
  localStorage.clear();
  __resetSkipSegmentsStoreForTest();
  usePlayerStore.setState({ currentTrack: null, isPlaying: false });
});

afterEach(() => {
  // No vitest globals here, so RTL auto-cleanup is not registered: a mounted
  // hook would keep its timeupdate subscription across tests.
  cleanup();
  usePlayerStore.setState({ currentTrack: null, isPlaying: false });
});

describe("usePlayerSkipSegments - ASK mode", () => {
  beforeEach(() => {
    setEveryCategory("ask");
  });

  it("shows the prompt inside a segment and never seeks (M1/M3)", async () => {
    await mountAndLoad([segment()]);

    tick(10.2);
    expect(store().activePrompt?.id).toBe("seg-1");
    expect(audioMock.seek).not.toHaveBeenCalled();

    tick(20.5);
    expect(store().activePrompt).toBeNull();
  });

  it("skipPromptNow seeks to the prompt end and clears it (M2)", async () => {
    await mountAndLoad([segment()]);
    tick(10.2);

    act(() => {
      skipPromptNow();
    });

    expect(audioMock.seek).toHaveBeenCalledWith(20);
    expect(store().activePrompt).toBeNull();
    expect(store().skippedIds).toEqual(["seg-1"]);
    // The user ASKED for this skip, so it must not be suppressed.
    expect(store().suppressedIds).toEqual([]);
  });

  it("skipPromptNow is a no-op without a prompt", async () => {
    await mountAndLoad([segment()]);

    act(() => {
      skipPromptNow();
    });

    expect(audioMock.seek).not.toHaveBeenCalled();
  });

  it("offers the prompt again every time the playhead re-enters a skipped range", async () => {
    await mountAndLoad([segment()]);
    tick(10.2);
    act(() => {
      skipPromptNow();
    });
    expect(store().skippedIds).toEqual(["seg-1"]);
    expect(store().activePrompt).toBeNull();

    // Leaving the range and coming back must offer it again: "already skipped"
    // is NOT a reason to hide the affordance. Only an explicit dismissal
    // suppresses a segment for this load.
    tick(25);
    expect(store().activePrompt).toBeNull();
    tick(12);
    expect(store().activePrompt?.id).toBe("seg-1");

    // A second full cycle behaves the same - there is no one-shot rule.
    tick(25);
    tick(11);
    expect(store().activePrompt?.id).toBe("seg-1");
  });

  it("dismissPrompt hides the pill and suppresses the segment for this load", async () => {
    await mountAndLoad([segment()]);
    tick(10.2);
    expect(store().activePrompt?.id).toBe("seg-1");

    act(() => {
      dismissPrompt();
    });

    // No seek: dismissing is not skipping.
    expect(audioMock.seek).not.toHaveBeenCalled();
    expect(store().activePrompt).toBeNull();
    expect(store().suppressedIds).toEqual(["seg-1"]);
    expect(store().skippedIds).toEqual([]);

    // Suppressed means suppressed: leaving and re-entering stays quiet.
    tick(25);
    tick(12);
    expect(store().activePrompt).toBeNull();
  });

  it("dismissPrompt is a no-op without a prompt", async () => {
    await mountAndLoad([segment()]);

    act(() => {
      dismissPrompt();
    });

    expect(store().suppressedIds).toEqual([]);
  });

  it("skipPromptNow still works while paused (M4)", async () => {
    await mountAndLoad([segment()]);
    tick(10.2);
    usePlayerStore.setState({ isPlaying: false });

    act(() => {
      skipPromptNow();
    });

    expect(audioMock.seek).toHaveBeenCalledWith(20);
  });
});

describe("usePlayerSkipSegments - lifecycle", () => {
  it("ignores a timeupdate tagged with another track", async () => {
    await mountAndLoad([segment()]);

    tick(10.2, 300, "other-track");

    expect(audioMock.seek).not.toHaveBeenCalled();
    expect(store().skippedIds).toEqual([]);
  });

  it("removes the engine listener on unmount", async () => {
    const view = await mountAndLoad([segment()]);
    expect(audioMock.listenerCount("timeupdate")).toBe(1);

    view.unmount();

    expect(audioMock.listenerCount("timeupdate")).toBe(0);
  });

  it("stops listening for segment edits on unmount", async () => {
    const view = await mountAndLoad([segment()]);
    view.unmount();

    const callsAfterUnmount = mockedResolve.mock.calls.length;
    window.dispatchEvent(new CustomEvent(SEGMENTS_CHANGED));

    expect(mockedResolve.mock.calls.length).toBe(callsAfterUnmount);
  });
});

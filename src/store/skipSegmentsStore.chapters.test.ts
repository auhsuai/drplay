// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { __resetSkipSegmentsStoreForTest } from "./skipSegmentsStore";
import { segment, state } from "./skipSegmentsStore.testUtils";

// captureError writes to IndexedDB, which this environment has no database for,
// and the payload (one warn per hydration) is part of the read contract.
const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: { message: string }) => Promise<void>>(
    async () => {},
  ),
}));

vi.mock("../utils/errorLog", () => ({ captureError: captureErrorMock }));

beforeEach(() => {
  localStorage.clear();
  captureErrorMock.mockReset();
  __resetSkipSegmentsStoreForTest();
});

describe("skipSegmentsStore — chapters and suppression", () => {
  it("setChapters publishes the list for the loaded track", () => {
    state().resetForTrack("track-1");

    state().setChapters("track-1", [
      {
        title: "Parte A",
        start: 0,
        end: 10,
        duration: 100,
        kind: null,
        score: 0,
        reason: "",
      },
    ]);

    expect(state().chapters.map((chapter) => chapter.title)).toEqual([
      "Parte A",
    ]);
  });

  it("setChapters DROPS an answer for a track that is no longer loaded", () => {
    state().resetForTrack("track-1");
    state().resetForTrack("track-2");

    state().setChapters("track-1", [
      {
        title: "Stale",
        start: 0,
        end: 10,
        duration: 100,
        kind: "intro",
        score: 8,
        reason: "",
      },
    ]);

    // The previous episode's bands must never paint on the new one.
    expect(state().chapters).toEqual([]);
  });

  it("resetForTrack clears the chapters and the suppressed list", () => {
    state().resetForTrack("track-1");
    state().setChapters("track-1", [
      {
        title: "OP",
        start: 0,
        end: 10,
        duration: 100,
        kind: "intro",
        score: 8,
        reason: "",
      },
    ]);
    state().setResolved("track-1", [], [segment({ id: "suppressed" })]);

    state().resetForTrack("track-2");

    expect(state().chapters).toEqual([]);
    expect(state().chapterSuppressedSegments).toEqual([]);
  });

  it("setResolved publishes the chapter-suppressed segments for the load", () => {
    state().resetForTrack("track-1");

    state().setResolved("track-1", [], [segment({ id: "suppressed" })]);

    expect(state().chapterSuppressedSegments.map((item) => item.id)).toEqual([
      "suppressed",
    ]);
  });

  it("setResolved defaults the suppressed list to empty", () => {
    state().resetForTrack("track-1");
    state().setResolved("track-1", [], [segment({ id: "suppressed" })]);

    state().setResolved("track-1", [segment()]);

    expect(state().chapterSuppressedSegments).toEqual([]);
  });
});

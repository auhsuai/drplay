import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, vi } from "vitest";
import type { Track } from "../../../types";
import type { ActiveSkipSegment } from "../../../utils/skipSegments/types";
import { SKIP_CATEGORY_ORDER } from "../../../utils/skipSegments/types";
import type { TrackSkipResolution } from "../../../utils/skipSegments/repository";
import { usePlayerStore } from "../../../store/playerStore";
import { useSkipSegmentsStore } from "../../../store/skipSegmentsStore";
import { usePlayerSkipSegments } from "./index";
import { resolveSegmentsForTrack } from "../../../utils/skipSegments/repository";
import { applyChapterPrecedence } from "../../../utils/skipSegments/logic";

// The engine is a facade singleton; the hook only uses `on`/`seek`/
// `getDuration`, so a recording fake is enough to observe every decision.
const { audioMock, toastMock } = vi.hoisted(() => {
  type Handler = (payload: unknown) => void;
  const audioMock = {
    on: vi.fn(),
    seek: vi.fn(),
    getDuration: vi.fn(() => 0),
    getCurrentTime: vi.fn(() => 0),
    handlers: new Map<string, Set<Handler>>(),
    emit(event: string, payload?: unknown) {
      for (const handler of [...(audioMock.handlers.get(event) ?? [])]) {
        handler(payload);
      }
    },
    listenerCount(event: string): number {
      return (audioMock.handlers.get(event) ?? new Set<Handler>()).size;
    },
  };
  const toastMock = vi.fn<(event: unknown) => void>();
  return { audioMock, toastMock };
});

export { audioMock, toastMock };

vi.mock("../../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

// The repository is the only async boundary here; its behaviour is covered by
// repository.test.ts, so this file observes ORDER and STALENESS instead.
vi.mock("../../../utils/skipSegments/repository", () => ({
  SKIP_SEGMENTS_CHANGED_EVENT: "skip-segments-changed",
  resolveSegmentsForTrack: vi.fn(),
}));

vi.mock("i18next", () => ({
  default: { t: (key: string) => `t:${key}` },
}));

vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn() }));

// Chapters are decoration: this file observes the skip DECISION, not the read.
// The read's own cache/language behaviour is covered by
// `utils/chapters/reader.test.ts`.
vi.mock("../../../utils/chapters/reader", () => ({
  containerHintForTrack: () => undefined,
  // `mockResolvedValue` rather than an `async` factory: the factory must produce
  // a promise the TEST can re-point per case, and eslint rightly refuses an
  // `async` arrow with nothing to await.
  loadChaptersForTrack: vi.fn(() =>
    Promise.resolve({ status: "none", reason: "no_chapters" }),
  ),
}));

vi.mock("../../../player/playerUiBus", () => ({
  emitPlayerUi: (kind: string, payload?: unknown) => {
    toastMock({ kind, payload });
  },
}));

export const mockedResolve = vi.mocked(resolveSegmentsForTrack);

export const TRACK_ID = "track-1";

export const PARENT_ID = "folder-1";

export const SEGMENTS_CHANGED = "skip-segments-changed";

export function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: TRACK_ID,
    title: "Episode",
    artist: "Network",
    streamUrl: "/drive-stream/track-1",
    parentId: PARENT_ID,
    ...overrides,
  };
}

export function segment(
  overrides: Partial<ActiveSkipSegment> = {},
): ActiveSkipSegment {
  return {
    id: "seg-1",
    scope: { kind: "file", trackId: TRACK_ID },
    start: 10,
    end: 20,
    category: "intro",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    source: "file",
    ...overrides,
  };
}

export function resolution(active: ActiveSkipSegment[]): TrackSkipResolution {
  return {
    active,
    chapterSuppressed: [],
    fileSegmentCount: active.length,
    folderLevelCount: 0,
  };
}

export function store() {
  return useSkipSegmentsStore.getState();
}

/** Put every category on `action`, the per-category replacement for the old mode. */
export function setEveryCategory(action: "off" | "ask" | "auto"): void {
  for (const category of SKIP_CATEGORY_ORDER) {
    store().setCategoryAction(category, action);
  }
}

export function resolveWith(active: ActiveSkipSegment[]) {
  mockedResolve.mockResolvedValue(resolution(active));
}

/** A promise the test settles by hand, so an await can be held open. */
export function deferred<T>() {
  let settle: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

/**
 * Mount the hook and load a track.
 *
 * `ready` defaults to true because most tests describe a track that HAS started
 * playing: without `first-audio` the hook is gated shut (that is the bug fix),
 * so a test that wants the gate open has to say the engine produced audio.
 *
 * `resolution` overrides the whole resolution the repository reports, for cases
 * whose `active` list must be BUILT rather than hand-written (a chapter-derived
 * candidate, say). It is applied AFTER the default `resolveWith`, because that
 * helper is what the other tests use and it would otherwise overwrite this one.
 */
export async function mountAndLoad(
  active: ActiveSkipSegment[] = [],
  {
    ready = true,
    resolution: override,
  }: { ready?: boolean; resolution?: TrackSkipResolution } = {},
) {
  resolveWith(active);
  if (override !== undefined) mockedResolve.mockResolvedValue(override);
  const view = renderHook(() => {
    usePlayerSkipSegments();
  });
  act(() => {
    usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: true });
  });
  await waitFor(() => {
    expect(store().loadedTrackId).toBe(TRACK_ID);
  });
  if (ready) emitFirstAudio();
  return view;
}

/** The engine's proof that real audio flowed for the current load. */
export function emitFirstAudio(trackId = TRACK_ID) {
  act(() => {
    audioMock.emit("first-audio", { trackId });
  });
}

/** One `timeupdate` push, wrapped in act because it commits store state. */
export function tick(currentTime: number, duration = 300, trackId = TRACK_ID) {
  act(() => {
    audioMock.emit("timeupdate", { currentTime, duration, trackId });
  });
}

/** A resolution built from classified chapters, using the real precedence. */
export function chapterResolutionFor(
  chapters: ReadonlyArray<{
    title: string;
    start: number;
    end: number;
    kind: string | null;
  }>,
): TrackSkipResolution {
  const precedence = applyChapterPrecedence([], chapters, TRACK_ID);
  return {
    active: precedence.active,
    chapterSuppressed: precedence.suppressed,
    fileSegmentCount: 0,
    folderLevelCount: 0,
  };
}

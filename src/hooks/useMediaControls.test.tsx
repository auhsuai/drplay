// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useMediaControls,
  type UseMediaControlsOptions,
} from "./useMediaControls";
import { usePlayerStore } from "../store/playerStore";
import type { Track } from "../types";

type PayloadLike = { action: string; position?: number | null };

const bridgeMock = vi.hoisted(() => ({
  emit: null as ((payload: PayloadLike) => void) | null,
  unlisten: vi.fn(),
  update: vi.fn<(snapshot: Record<string, unknown>) => void>(() => {}),
  listen: vi.fn(),
}));

vi.mock("../lib/mediaControls", () => ({
  listenMediaControls: (handler: (payload: PayloadLike) => void) => {
    bridgeMock.emit = handler;
    bridgeMock.listen(handler);
    return Promise.resolve(bridgeMock.unlisten);
  },
  updateMediaControls: (snapshot: Record<string, unknown>) => {
    bridgeMock.update(snapshot);
    return Promise.resolve();
  },
}));

const audioMock = vi.hoisted(() => {
  const handlers: Record<string, Array<(payload?: unknown) => void>> = {};
  return {
    getCurrentTime: vi.fn(() => 0),
    getDuration: vi.fn(() => 0),
    getCurrentTrackId: vi.fn<() => string | null>(() => null),
    seek: vi.fn(),
    pause: vi.fn(),
    on: vi.fn((event: string, handler: (payload?: unknown) => void) => {
      (handlers[event] ??= []).push(handler);
      return () => {
        handlers[event] = (handlers[event] ?? []).filter((h) => h !== handler);
      };
    }),
    _emit(event: string, payload?: unknown) {
      for (const h of handlers[event] ?? []) h(payload);
    },
  };
});

vi.mock("../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

function makeTrack(id: string): Track {
  return {
    id,
    title: `Title ${id}`,
    artist: `Artist ${id}`,
    streamUrl: `https://stream.example/${id}`,
  };
}

async function mount(options?: Partial<UseMediaControlsOptions>) {
  const onTogglePlay = vi.fn();
  const onNext = vi.fn();
  const onPrev = vi.fn();
  const view = renderHook((props?: Partial<UseMediaControlsOptions>) => {
    useMediaControls({
      onTogglePlay,
      onNext,
      onPrev,
      ...options,
      ...props,
    });
  });
  // listenMediaControls resolves on a microtask; flush it so the OS ->
  // app listener is wired before a test emits.
  await act(async () => {});
  return { ...view, onTogglePlay, onNext, onPrev };
}

function emit(payload: PayloadLike) {
  if (!bridgeMock.emit) throw new Error("media-control listener not wired");
  act(() => {
    bridgeMock.emit?.(payload);
  });
}

function lastSnapshot(): Record<string, unknown> {
  const calls = bridgeMock.update.mock.calls;
  const last = calls[calls.length - 1];
  if (!last) throw new Error("no snapshot pushed");
  return last[0];
}

function revisions(): number[] {
  return bridgeMock.update.mock.calls.map(
    (call) => (call[0] as { revision: number }).revision,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  usePlayerStore.setState({
    currentTrack: null,
    loadNonce: 0,
    isPlaying: false,
    isDownloading: false,
    playMode: "normal",
    originalQueue: [],
    playbackQueue: [],
  });
  audioMock.getCurrentTime.mockReturnValue(0);
  audioMock.getDuration.mockReturnValue(0);
  audioMock.getCurrentTrackId.mockReturnValue(null);
});

function handlerFor(event: string): (payload?: unknown) => void {
  // Last registration wins: a track/isPlaying effect re-run unsubscribes the
  // old handler and registers a fresh one for the new closure.
  const calls = audioMock.on.mock.calls.filter((c) => c[0] === event);
  const handler = calls[calls.length - 1]?.[1];
  if (!handler) throw new Error(`no handler registered for ${event}`);
  return handler;
}

afterEach(() => {
  // vitest runs without globals, so Testing Library cannot self-register its
  // auto-cleanup: leaked mounted hooks would keep pushing snapshots into the
  // next test's mock.
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useMediaControls OS -> app actions", () => {
  it("play: đang paused → onTogglePlay; đang playing → bỏ qua", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack("t1"),
      isPlaying: false,
    });
    const { onTogglePlay } = await mount();

    emit({ action: "play" });
    expect(onTogglePlay).toHaveBeenCalledTimes(1);

    act(() => {
      usePlayerStore.setState({ isPlaying: true });
    });
    emit({ action: "play" });
    expect(onTogglePlay).toHaveBeenCalledTimes(1);
  });

  it("pause: đang playing → audio.pause(); đang paused → bỏ qua", async () => {
    usePlayerStore.setState({ currentTrack: makeTrack("t1"), isPlaying: true });
    await mount();

    emit({ action: "pause" });
    expect(audioMock.pause).toHaveBeenCalledTimes(1);

    act(() => {
      usePlayerStore.setState({ isPlaying: false });
    });
    emit({ action: "pause" });
    expect(audioMock.pause).toHaveBeenCalledTimes(1);
  });

  it("toggle → onTogglePlay bất kể trạng thái", async () => {
    const { onTogglePlay } = await mount();

    emit({ action: "toggle" });
    emit({ action: "toggle" });
    expect(onTogglePlay).toHaveBeenCalledTimes(2);
  });

  it("next/previous → chuyển bài qua handler queue sẵn có", async () => {
    const { onNext, onPrev } = await mount();

    emit({ action: "next" });
    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onPrev).not.toHaveBeenCalled();

    emit({ action: "previous" });
    expect(onPrev).toHaveBeenCalledTimes(1);
  });

  it("stop → pause (không có stop riêng trong player)", async () => {
    await mount();
    emit({ action: "stop" });
    expect(audioMock.pause).toHaveBeenCalledTimes(1);
  });

  it("seek: position hợp lệ → audio.seek; thiếu/không hợp lệ → no-op", async () => {
    await mount();

    emit({ action: "seek", position: 120 });
    expect(audioMock.seek).toHaveBeenLastCalledWith(120);

    emit({ action: "seek" });
    emit({ action: "seek", position: Number.NaN });
    expect(audioMock.seek).toHaveBeenCalledTimes(1);
  });

  it("seek-forward/seek-backward dùng seekRelative (clamp theo duration)", async () => {
    audioMock.getCurrentTime.mockReturnValue(30);
    audioMock.getDuration.mockReturnValue(120);
    await mount();

    emit({ action: "seek-forward" });
    expect(audioMock.seek).toHaveBeenLastCalledWith(35);

    emit({ action: "seek-backward" });
    expect(audioMock.seek).toHaveBeenLastCalledWith(25);
  });

  it("callback luôn là bản mới nhất sau rerender (ref sync)", async () => {
    const { rerender, onNext } = await mount();
    const onNextV2 = vi.fn();

    rerender({ onTogglePlay: vi.fn(), onNext: onNextV2, onPrev: vi.fn() });
    emit({ action: "next" });

    expect(onNextV2).toHaveBeenCalledTimes(1);
    expect(onNext).not.toHaveBeenCalled();
  });

  it("unmount → gỡ listener + unsubscribe audio (không leak)", async () => {
    const { unmount } = await mount();
    const unsubs = audioMock.on.mock.results.map((r) => r.value as () => void);

    unmount();

    expect(bridgeMock.unlisten).toHaveBeenCalledTimes(1);
    for (const unsub of unsubs) {
      expect(unsub).toHaveBeenCalledTimes(1);
    }
  });
});

describe("useMediaControls app -> OS snapshots", () => {
  it("mount với track → snapshot title/artist/playback/position đúng", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack("t1"),
      isPlaying: false,
    });
    await mount();

    const { revision, ...rest } = lastSnapshot();
    expect(rest).toEqual({
      title: "Title t1",
      artist: "Artist t1",
      duration: null,
      playback: "paused",
      position: 0,
    });
    expect(Number.isSafeInteger(revision)).toBe(true);
    expect(revision as number).toBeGreaterThan(0);
  });

  it("fresh mount after reload sends a revision above the previous session's last", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T00:00:00.000Z"));
    usePlayerStore.setState({
      currentTrack: makeTrack("t1"),
      isPlaying: true,
    });
    const first = await mount();
    act(() => {
      usePlayerStore.setState({
        currentTrack: makeTrack("t2"),
        isPlaying: true,
      });
    });
    const previousHigh = Math.max(...revisions());
    first.unmount();

    // A WebView reload happens later while Rust keeps applied_revision.
    vi.setSystemTime(new Date("2026-12-22T00:00:02.000Z"));
    bridgeMock.update.mockClear();
    await mount();

    const freshRevision = lastSnapshot().revision as number;
    expect(freshRevision).toBeGreaterThan(previousHigh);
  });

  it("track đổi → title mới + revision tăng; hết track → stopped/null", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack("t1"),
      isPlaying: false,
    });
    await mount();
    const base = revisions()[0] ?? Number.NaN;

    act(() => {
      usePlayerStore.setState({
        currentTrack: makeTrack("t2"),
        isPlaying: true,
      });
    });
    expect(lastSnapshot()).toMatchObject({
      revision: base + 1,
      title: "Title t2",
      artist: "Artist t2",
      playback: "playing",
    });

    act(() => {
      usePlayerStore.setState({ currentTrack: null, isPlaying: false });
    });
    expect(lastSnapshot()).toMatchObject({
      revision: base + 2,
      title: null,
      artist: null,
      playback: "stopped",
      position: null,
    });

    expect(revisions()).toEqual([base, base + 1, base + 2]);
  });

  it("duration lấy từ audio khi có, fallback restoreDuration", async () => {
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    audioMock.getDuration.mockReturnValue(240);
    usePlayerStore.setState({
      currentTrack: { ...makeTrack("t1"), restoreDuration: 200 },
      isPlaying: true,
    });
    await mount();
    expect(lastSnapshot()).toMatchObject({ duration: 240 });

    audioMock.getCurrentTrackId.mockReturnValue("t2");
    audioMock.getDuration.mockReturnValue(0);
    act(() => {
      usePlayerStore.setState({
        currentTrack: { ...makeTrack("t2"), restoreDuration: 200 },
      });
    });
    expect(lastSnapshot()).toMatchObject({ duration: 200 });
  });

  it("position tick throttle 1s + clamp vào duration", async () => {
    vi.useFakeTimers();
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    usePlayerStore.setState({ currentTrack: makeTrack("t1"), isPlaying: true });
    audioMock.getCurrentTime.mockReturnValue(30);
    audioMock.getDuration.mockReturnValue(120);
    await mount();

    const tick = audioMock.on.mock.calls.find(
      (c) => c[0] === "timeupdate",
    )?.[1];
    expect(tick).toBeTypeOf("function");
    const callsAfterMount = bridgeMock.update.mock.calls.length;

    act(() => {
      (tick as () => void)();
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(callsAfterMount + 1);
    expect(lastSnapshot()).toMatchObject({ position: 30, duration: 120 });

    act(() => {
      (tick as () => void)();
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(callsAfterMount + 1);

    vi.advanceTimersByTime(1000);
    act(() => {
      (tick as () => void)();
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(callsAfterMount + 2);

    audioMock.getCurrentTime.mockReturnValue(500);
    vi.advanceTimersByTime(1000);
    act(() => {
      (tick as () => void)();
    });
    expect(lastSnapshot()).toMatchObject({ position: 120 });
  });

  it("không có track → không subscribe position tick", async () => {
    await mount();
    expect(audioMock.on).not.toHaveBeenCalledWith(
      "timeupdate",
      expect.any(Function),
    );
  });

  it("R2.1: position tick of ANOTHER track is dropped; the current track's tick pushes", async () => {
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    usePlayerStore.setState({ currentTrack: makeTrack("t1"), isPlaying: true });
    audioMock.getCurrentTime.mockReturnValue(30);
    audioMock.getDuration.mockReturnValue(120);
    await mount();

    const tick = audioMock.on.mock.calls.find(
      (c) => c[0] === "timeupdate",
    )?.[1] as ((payload?: unknown) => void) | undefined;
    expect(tick).toBeTypeOf("function");
    const callsAfterMount = bridgeMock.update.mock.calls.length;

    act(() => {
      tick?.({ trackId: "t2", attempt: 9 });
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(callsAfterMount);

    act(() => {
      tick?.({ trackId: "t1", attempt: 1 });
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(callsAfterMount + 1);
    expect(lastSnapshot()).toMatchObject({ position: 30, duration: 120 });
  });

  it("R2.1 legacy: an untagged tick still pushes (older sender)", async () => {
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    usePlayerStore.setState({ currentTrack: makeTrack("t1"), isPlaying: true });
    audioMock.getCurrentTime.mockReturnValue(30);
    audioMock.getDuration.mockReturnValue(120);
    await mount();

    const tick = audioMock.on.mock.calls.find(
      (c) => c[0] === "timeupdate",
    )?.[1] as ((payload?: unknown) => void) | undefined;
    const callsAfterMount = bridgeMock.update.mock.calls.length;

    act(() => {
      tick?.();
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(callsAfterMount + 1);
  });

  it("F: switch A -> B while paused — B snapshot never shows A's duration/position", async () => {
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    audioMock.getDuration.mockReturnValue(300);
    audioMock.getCurrentTime.mockReturnValue(100);
    usePlayerStore.setState({
      currentTrack: makeTrack("t1"),
      isPlaying: false,
    });
    await mount();
    expect(lastSnapshot()).toMatchObject({ duration: 300, position: 100 });

    act(() => {
      usePlayerStore.setState({
        currentTrack: {
          ...makeTrack("t2"),
          restoreDuration: 200,
          restoreTime: 40,
        },
        isPlaying: false,
      });
    });
    expect(lastSnapshot()).toMatchObject({
      title: "Title t2",
      artist: "Artist t2",
      playback: "paused",
      duration: 200,
      position: 40,
    });

    act(() => {
      usePlayerStore.setState({
        currentTrack: makeTrack("t3"),
        isPlaying: false,
      });
    });
    expect(lastSnapshot()).toMatchObject({
      title: "Title t3",
      duration: null,
      position: 0,
    });
  });

  it("F: switch A -> B while loading — guarded until engine reports B, then durationchange/first-audio push", async () => {
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    audioMock.getDuration.mockReturnValue(300);
    audioMock.getCurrentTime.mockReturnValue(100);
    usePlayerStore.setState({ currentTrack: makeTrack("t1"), isPlaying: true });
    await mount();

    act(() => {
      usePlayerStore.setState({
        currentTrack: makeTrack("t2"),
        isPlaying: true,
      });
    });
    expect(lastSnapshot()).toMatchObject({
      title: "Title t2",
      duration: null,
      position: 0,
    });

    audioMock.getCurrentTrackId.mockReturnValue("t2");
    audioMock.getDuration.mockReturnValue(0);
    audioMock.getCurrentTime.mockReturnValue(0);
    act(() => {
      handlerFor("durationchange")({ trackId: "t2", duration: 250 });
    });
    expect(lastSnapshot()).toMatchObject({
      title: "Title t2",
      duration: 250,
      position: 0,
    });

    audioMock.getDuration.mockReturnValue(250);
    audioMock.getCurrentTime.mockReturnValue(5);
    act(() => {
      handlerFor("first-audio")({ trackId: "t2" });
    });
    expect(lastSnapshot()).toMatchObject({ duration: 250, position: 5 });
  });

  it("F: durationchange pushes immediately, keeps restore fallback on 0, drops foreign track", async () => {
    vi.useFakeTimers();
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    audioMock.getDuration.mockReturnValue(0);
    audioMock.getCurrentTime.mockReturnValue(0);
    usePlayerStore.setState({
      currentTrack: { ...makeTrack("t1"), restoreDuration: 200 },
      isPlaying: false,
    });
    await mount();
    expect(lastSnapshot()).toMatchObject({ duration: 200 });

    const durationChange = handlerFor("durationchange");
    const before = bridgeMock.update.mock.calls.length;
    act(() => {
      durationChange({ trackId: "t1", duration: 240 });
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(before + 1);
    expect(lastSnapshot()).toMatchObject({ duration: 240 });

    act(() => {
      durationChange({ trackId: "t1", duration: 260 });
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(before + 2);
    expect(lastSnapshot()).toMatchObject({ duration: 260 });

    act(() => {
      durationChange({ trackId: "t1", duration: 0 });
    });
    expect(lastSnapshot()).toMatchObject({ duration: 260 });

    const afterZero = bridgeMock.update.mock.calls.length;
    act(() => {
      durationChange({ trackId: "other", duration: 999 });
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(afterZero);
    expect(lastSnapshot()).toMatchObject({ duration: 260 });
  });

  it("F: first-audio pushes immediately (bypasses 1s throttle) and drops foreign identity", async () => {
    vi.useFakeTimers();
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    audioMock.getDuration.mockReturnValue(240);
    audioMock.getCurrentTime.mockReturnValue(10);
    usePlayerStore.setState({ currentTrack: makeTrack("t1"), isPlaying: true });
    await mount();

    const tick = handlerFor("timeupdate");
    const before = bridgeMock.update.mock.calls.length;
    act(() => {
      tick({ trackId: "t1" });
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(before + 1);

    audioMock.getCurrentTime.mockReturnValue(12);
    act(() => {
      tick({ trackId: "t1" });
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(before + 1);

    act(() => {
      handlerFor("first-audio")({ trackId: "t1" });
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(before + 2);
    expect(lastSnapshot()).toMatchObject({ duration: 240, position: 12 });

    act(() => {
      handlerFor("first-audio")({ trackId: "t2" });
    });
    expect(bridgeMock.update).toHaveBeenCalledTimes(before + 2);
  });

  it("F: duration stabilization holds restoreDuration anchor for small estimate changes", async () => {
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    audioMock.getDuration.mockReturnValue(0);
    audioMock.getCurrentTime.mockReturnValue(0);
    usePlayerStore.setState({
      currentTrack: { ...makeTrack("t1"), restoreDuration: 180 },
      isPlaying: false,
    });
    await mount();
    expect(lastSnapshot()).toMatchObject({ duration: 180 });

    const durationChange = handlerFor("durationchange");
    act(() => {
      durationChange({ trackId: "t1", duration: 178.5 });
    });
    expect(lastSnapshot()).toMatchObject({ duration: 180 });

    act(() => {
      durationChange({ trackId: "t1", duration: 180 });
    });
    expect(lastSnapshot()).toMatchObject({ duration: 180 });
  });

  it("F: duration stabilization accepts a genuine large correction immediately", async () => {
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    audioMock.getDuration.mockReturnValue(0);
    usePlayerStore.setState({
      currentTrack: { ...makeTrack("t1"), restoreDuration: 180 },
      isPlaying: false,
    });
    await mount();

    act(() => {
      handlerFor("durationchange")({ trackId: "t1", duration: 200 });
    });
    expect(lastSnapshot()).toMatchObject({ duration: 200 });
  });

  it("F: duration stabilization accepts a small correction after the window", async () => {
    vi.useFakeTimers();
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    audioMock.getDuration.mockReturnValue(0);
    usePlayerStore.setState({
      currentTrack: { ...makeTrack("t1"), restoreDuration: 180 },
      isPlaying: false,
    });
    await mount();

    const durationChange = handlerFor("durationchange");
    act(() => {
      durationChange({ trackId: "t1", duration: 178.5 });
    });
    expect(lastSnapshot()).toMatchObject({ duration: 180 });

    vi.advanceTimersByTime(1000);
    act(() => {
      durationChange({ trackId: "t1", duration: 178.5 });
    });
    expect(lastSnapshot()).toMatchObject({ duration: 178.5 });
  });

  it("F: adopted engine on the same track keeps seeded duration/position while paused", async () => {
    audioMock.getCurrentTrackId.mockReturnValue("t1");
    audioMock.getDuration.mockReturnValue(180);
    audioMock.getCurrentTime.mockReturnValue(42);
    usePlayerStore.setState({
      currentTrack: makeTrack("t1"),
      isPlaying: false,
    });
    await mount();
    expect(lastSnapshot()).toMatchObject({
      title: "Title t1",
      playback: "paused",
      duration: 180,
      position: 42,
    });
  });
});

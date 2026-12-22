// @vitest-environment jsdom
import {
  audioMock,
  storeSubscribeMock,
  mockedGet,
  mockedGetValidToken,
  mockedGetPrefetchedStreamUrl,
  SESSION_STORAGE_KEY,
  QUEUE_STORAGE_KEY,
  PLAYMODE_STORAGE_KEY,
  makeTrack,
  makeHook,
  flushMicrotasks,
} from "./testUtils";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_STOP_EVENT } from "../usePlayerLifecycle";
import { clearRestoreResume } from "../restoreResume";
import { usePlayerStore } from "../../../store/playerStore";
import { useAuthStore } from "../../../store/authStore";
import { ACTIVE_ACCOUNT_KEY, USER_EMAIL_KEY } from "../../../utils/storageKeys";
import type { Track } from "../../../types";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useAuthStore.setState({ activeAccountId: null });
  clearRestoreResume();
  mockedGet.mockResolvedValue(undefined);
  mockedGetValidToken.mockResolvedValue("test-token");
  mockedGetPrefetchedStreamUrl.mockReturnValue(undefined);
  // Default store state cho mọi test (tránh leak mockReturnValue giữa các test —
  // guard restore đọc getState() nên cần giá trị khởi tạo thật của store).
  vi.mocked(usePlayerStore.getState).mockReturnValue({
    currentTrack: null,
    isDownloading: false,
  } as unknown as ReturnType<typeof usePlayerStore.getState>);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("player resume persistence bugfix (stale track / account scope)", () => {
  function savedSessionKey(key = SESSION_STORAGE_KEY): {
    track?: Track;
    time?: number;
    duration?: number;
  } | null {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { track?: Track; time?: number }) : null;
  }

  function eventHandler(name: string) {
    const calls = audioMock.on.mock.calls.filter((c) => c[0] === name);
    return calls[calls.length - 1]?.[1] as
      ((payload?: unknown) => void) | undefined;
  }

  it("playing A then B saves B+position immediately (throttle bypass) and a restart restores B", async () => {
    let state: { currentTrack: Track | null; isDownloading: boolean } = {
      currentTrack: makeTrack("A", "qA"),
      isDownloading: false,
    };
    vi.mocked(usePlayerStore.getState).mockImplementation(
      () => state as unknown as ReturnType<typeof usePlayerStore.getState>,
    );
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("A");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(10);
    vi.mocked(audioMock.getDuration).mockReturnValue(240);

    const first = makeHook();
    act(() => {
      eventHandler("pause")?.({ trackId: "A", attempt: 1 });
    });
    expect(savedSessionKey()?.track?.id).toBe("A");

    // Track switch inside the 5s save throttle window: engine is now on B with
    // B's own clock. The previous track's throttle must not drop B's save.
    state = {
      currentTrack: makeTrack("B", "qB"),
      isDownloading: false,
    };
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("B");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(42);
    act(() => {
      eventHandler("timeupdate")?.({ trackId: "B", attempt: 2 });
    });
    expect(savedSessionKey()?.track?.id).toBe("B");
    expect(savedSessionKey()?.time).toBe(42);

    // Simulate app restart: remount the session hook with the store fresh.
    first.setOriginalQueue.mockClear();
    const current = savedSessionKey();
    expect(current?.track?.id).toBe("B");
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: null,
      isDownloading: false,
    } as unknown as ReturnType<typeof usePlayerStore.getState>);
    mockedGet.mockResolvedValue(undefined);
    const restarted = makeHook();
    await flushMicrotasks();

    const restored = restarted.setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.id).toBe("B");
    expect(restored.restoreTime).toBe(42);
  });

  it("a store current-track change saves B immediately when the engine is already on B", () => {
    let state: { currentTrack: Track | null; isDownloading: boolean } = {
      currentTrack: makeTrack("A", "qA"),
      isDownloading: false,
    };
    vi.mocked(usePlayerStore.getState).mockImplementation(
      () => state as unknown as ReturnType<typeof usePlayerStore.getState>,
    );
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("A");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(10);
    vi.mocked(audioMock.getDuration).mockReturnValue(240);

    makeHook();
    act(() => {
      eventHandler("pause")?.({ trackId: "A", attempt: 1 });
    });
    expect(savedSessionKey()?.track?.id).toBe("A");

    const subscribeCall = storeSubscribeMock.mock.calls.find(
      (call) => typeof call[0] === "function",
    );
    const listener = subscribeCall?.[0] as
      | ((next: { currentTrack: Track }, prev: { currentTrack: Track }) => void)
      | undefined;
    expect(listener).toBeTypeOf("function");

    const trackA = makeTrack("A", "qA");
    const trackB = makeTrack("B", "qB");
    state = { currentTrack: trackB, isDownloading: false };
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("B");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(33);
    act(() => {
      listener?.({ currentTrack: trackB }, { currentTrack: trackA });
    });
    expect(savedSessionKey()?.track?.id).toBe("B");
    expect(savedSessionKey()?.time).toBe(33);
  });

  it("hiding the page (visibilitychange hidden) force-saves the latest position", () => {
    vi.mocked(usePlayerStore.getState).mockReturnValue({
      currentTrack: makeTrack("A", "qA"),
    } as unknown as ReturnType<typeof usePlayerStore.getState>);
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("A");
    vi.mocked(audioMock.getCurrentTime).mockReturnValue(77);
    vi.mocked(audioMock.getDuration).mockReturnValue(200);

    makeHook();
    const descriptor = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState",
    );
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    try {
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(savedSessionKey()).toMatchObject({ time: 77 });
    } finally {
      if (descriptor) {
        Object.defineProperty(document, "visibilityState", descriptor);
      }
    }
  });

  it("before auth hydration, Telegram active restores Telegram state instead of stale Google state", async () => {
    const ALICE = "alice@example.com";
    const tgTrack: Track = {
      id: "-1001:7",
      source: "telegram",
      title: "TG Latest",
      artist: "TG Artist",
      streamUrl: "",
      originalName: "Song.flac",
    };
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "telegram:42");
    localStorage.setItem(
      `${SESSION_STORAGE_KEY}::${ALICE}`,
      JSON.stringify({
        v: 2,
        track: makeTrack("google-stale", "q-old"),
        time: 1,
        duration: 10,
      }),
    );
    localStorage.setItem(
      `${SESSION_STORAGE_KEY}::telegram:42`,
      JSON.stringify({ v: 2, track: tgTrack, time: 33, duration: 180 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === `${QUEUE_STORAGE_KEY}::telegram:42`) {
        return Promise.resolve([tgTrack]);
      }
      if (key === `${PLAYMODE_STORAGE_KEY}::telegram:42`) {
        return Promise.resolve("normal");
      }
      return Promise.resolve(undefined);
    });

    const { setCurrentTrack, setOriginalQueue, triggerReload } = makeHook();
    await flushMicrotasks();

    expect(setCurrentTrack).toHaveBeenCalledTimes(1);
    const restored = setCurrentTrack.mock.calls[0]?.[0] as Track;
    expect(restored.id).toBe("-1001:7");
    expect(restored.restoreTime).toBe(33);
    expect(setOriginalQueue).toHaveBeenCalledWith([tgTrack]);
    expect(triggerReload).toHaveBeenCalledTimes(1);
    expect(mockedGetValidToken).not.toHaveBeenCalled();
  });

  it("Telegram active with no saved Telegram state restores nothing, never stale Google state", async () => {
    const ALICE = "alice@example.com";
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "telegram:42");
    localStorage.setItem(
      `${SESSION_STORAGE_KEY}::${ALICE}`,
      JSON.stringify({
        v: 2,
        track: makeTrack("google-stale", "q-old"),
        time: 1,
        duration: 10,
      }),
    );
    mockedGet.mockResolvedValue(undefined);

    const {
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      triggerReload,
      onHydrated,
    } = makeHook();
    await flushMicrotasks();

    expect(setCurrentTrack).not.toHaveBeenCalled();
    expect(setOriginalQueue).not.toHaveBeenCalled();
    expect(setPlaybackQueue).not.toHaveBeenCalled();
    expect(triggerReload).not.toHaveBeenCalled();
    expect(onHydrated).toHaveBeenCalledTimes(1);
  });

  it("switching Google -> Telegram stops the old player; the Google track is never saved under Telegram", () => {
    const GOOGLE = "google@example.com";
    const TG = "telegram:42";
    localStorage.setItem(USER_EMAIL_KEY, GOOGLE);
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, GOOGLE);
    useAuthStore.setState({ activeAccountId: GOOGLE });

    let state: { currentTrack: Track | null; isDownloading: boolean } = {
      currentTrack: null,
      isDownloading: false,
    };
    vi.mocked(usePlayerStore.getState).mockImplementation(
      () => state as unknown as ReturnType<typeof usePlayerStore.getState>,
    );
    vi.mocked(audioMock.getCurrentTrackId).mockReturnValue(null);

    let stopCount = 0;
    const onStop = () => {
      stopCount += 1;
      state = { currentTrack: null, isDownloading: false };
      vi.mocked(audioMock.getCurrentTrackId).mockReturnValue(null);
    };
    window.addEventListener(PLAYER_STOP_EVENT, onStop);
    try {
      const { setCurrentTrack } = makeHook();

      // Google track starts playing (store + engine agree).
      state = {
        currentTrack: makeTrack("google-track", "q-g"),
        isDownloading: false,
      };
      vi.mocked(audioMock.getCurrentTrackId).mockReturnValue("google-track");
      vi.mocked(audioMock.getCurrentTime).mockReturnValue(50);
      vi.mocked(audioMock.getDuration).mockReturnValue(200);
      act(() => {
        eventHandler("pause")?.({ trackId: "google-track", attempt: 1 });
      });
      expect(
        savedSessionKey(`${SESSION_STORAGE_KEY}::${GOOGLE}`)?.track?.id,
      ).toBe("google-track");

      // Mid-session library switch to Telegram (no Telegram saved state).
      localStorage.setItem(ACTIVE_ACCOUNT_KEY, TG);
      act(() => {
        useAuthStore.setState({ activeAccountId: TG });
      });

      expect(stopCount).toBe(1);
      expect(localStorage.getItem(`${SESSION_STORAGE_KEY}::${TG}`)).toBeNull();
      expect(setCurrentTrack).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(PLAYER_STOP_EVENT, onStop);
    }
  });

  it("switching back to Google restores Google's saved session (per-account state), not the other account's", async () => {
    const GOOGLE = "google@example.com";
    const TG = "telegram:42";
    localStorage.setItem(USER_EMAIL_KEY, GOOGLE);
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, GOOGLE);
    useAuthStore.setState({ activeAccountId: GOOGLE });
    localStorage.setItem(
      `${SESSION_STORAGE_KEY}::${GOOGLE}`,
      JSON.stringify({
        v: 2,
        track: makeTrack("google-track", "q-g"),
        time: 50,
        duration: 200,
      }),
    );
    const tgTrack: Track = {
      id: "-1001:7",
      source: "telegram",
      title: "TG Track",
      artist: "TG",
      streamUrl: "",
      originalName: "tg.flac",
    };
    localStorage.setItem(
      `${SESSION_STORAGE_KEY}::${TG}`,
      JSON.stringify({ v: 2, track: tgTrack, time: 12, duration: 180 }),
    );
    mockedGet.mockResolvedValue(undefined);

    let state: { currentTrack: Track | null; isDownloading: boolean } = {
      currentTrack: null,
      isDownloading: false,
    };
    vi.mocked(usePlayerStore.getState).mockImplementation(
      () => state as unknown as ReturnType<typeof usePlayerStore.getState>,
    );
    const onStop = () => {
      state = { currentTrack: null, isDownloading: false };
    };
    window.addEventListener(PLAYER_STOP_EVENT, onStop);
    try {
      vi.mocked(audioMock.getCurrentTrackId).mockReturnValue(null);
      const { setCurrentTrack } = makeHook();
      await flushMicrotasks();
      expect((setCurrentTrack.mock.calls[0]?.[0] as Track).id).toBe(
        "google-track",
      );

      localStorage.setItem(ACTIVE_ACCOUNT_KEY, TG);
      act(() => {
        useAuthStore.setState({ activeAccountId: TG });
      });
      await flushMicrotasks();
      expect(setCurrentTrack).toHaveBeenCalledTimes(2);
      expect((setCurrentTrack.mock.calls[1]?.[0] as Track).id).toBe("-1001:7");
      expect((setCurrentTrack.mock.calls[1]?.[0] as Track).restoreTime).toBe(
        12,
      );

      localStorage.setItem(ACTIVE_ACCOUNT_KEY, GOOGLE);
      act(() => {
        useAuthStore.setState({ activeAccountId: GOOGLE });
      });
      await flushMicrotasks();
      expect(setCurrentTrack).toHaveBeenCalledTimes(3);
      expect((setCurrentTrack.mock.calls[2]?.[0] as Track).id).toBe(
        "google-track",
      );
      expect((setCurrentTrack.mock.calls[2]?.[0] as Track).restoreTime).toBe(
        50,
      );
    } finally {
      window.removeEventListener(PLAYER_STOP_EVENT, onStop);
    }
  });
});

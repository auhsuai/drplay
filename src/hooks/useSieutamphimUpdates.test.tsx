// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { useAuthStore } from "../store/authStore";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { getStpSyncState } from "../utils/sieutamphimIndex";
import {
  STP_UPDATE_STALE_MS,
  isStpUpdatesStale,
  runSieutamphimIncrementalUpdate,
} from "../utils/sieutamphimUpdates";
import {
  STP_UPDATE_FOCUS_DEBOUNCE_MS,
  STP_UPDATE_INITIAL_DELAY_MS,
  STP_UPDATE_POLL_MS,
  useSieutamphimUpdates,
} from "./useSieutamphimUpdates";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/sieutamphimIndex", () => ({
  STP_UPDATES_SCOPE: "updates",
  getStpSyncState: vi.fn(),
}));
vi.mock("../utils/sieutamphimUpdates", () => ({
  STP_UPDATE_POLL_MS: 30 * 60_000,
  STP_UPDATE_STALE_MS: 5 * 60_000,
  runSieutamphimIncrementalUpdate: vi.fn(),
  isStpUpdatesStale: vi.fn(
    (sync: { lastSyncedAt: number } | null, now: number, ttl: number) =>
      sync === null || now - sync.lastSyncedAt > ttl,
  ),
}));

const mockedRun = vi.mocked(runSieutamphimIncrementalUpdate);
const mockedStale = vi.mocked(isStpUpdatesStale);
const mockedSync = vi.mocked(getStpSyncState);
const mockedInvoke = vi.mocked(invoke);

const FAKE_TIMERS_TOFAKE = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "Date",
] as const;

let unmountHook: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS_TOFAKE] });
  vi.setSystemTime(new Date("2026-12-28T12:00:00Z"));
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(false);
  useAuthStore.setState({ activeAccountId: "me@example.com" });
  mockedRun.mockResolvedValue({ ok: true, shows: 0, newEpisodes: 0 });
  mockedSync.mockResolvedValue({
    accountId: "me@example.com",
    scope: "updates",
    lastSyncedAt: Date.now() - STP_UPDATE_STALE_MS - 1000,
    cursor: "2026-12-27T00:00:00+00:00",
    updatedAt: 1,
  });
});

afterEach(() => {
  unmountHook?.();
  unmountHook = undefined;
  vi.useRealTimers();
  delete (document as { visibilityState?: unknown }).visibilityState;
  useAuthStore.setState({ activeAccountId: null });
});

function mount(): ReturnType<typeof renderHook> {
  const view = renderHook(() => {
    useSieutamphimUpdates();
  });
  unmountHook = view.unmount;
  return view;
}

describe("useSieutamphimUpdates scheduler", () => {
  it("never schedules or invokes anything while the gate is off", () => {
    mount();
    act(() => {
      vi.advanceTimersByTime(STP_UPDATE_POLL_MS * 3);
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mockedRun).not.toHaveBeenCalled();
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedSync).not.toHaveBeenCalled();
  });

  it("runs once after the initial delay, then on every poll interval, and stops on unmount", () => {
    setHhpandaGateEnabled(true);
    mount();
    expect(mockedRun).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(STP_UPDATE_INITIAL_DELAY_MS);
    });
    expect(mockedRun).toHaveBeenCalledTimes(1);
    expect(mockedRun).toHaveBeenCalledWith("me@example.com");

    act(() => {
      vi.advanceTimersByTime(STP_UPDATE_POLL_MS);
    });
    expect(mockedRun).toHaveBeenCalledTimes(2);

    act(() => {
      unmountHook?.();
    });
    unmountHook = undefined;
    act(() => {
      vi.advanceTimersByTime(STP_UPDATE_POLL_MS * 3);
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(STP_UPDATE_FOCUS_DEBOUNCE_MS);
    });
    expect(mockedRun).toHaveBeenCalledTimes(2);
  });

  it("stops when the gate turns off and restarts when it turns back on", () => {
    setHhpandaGateEnabled(true);
    mount();
    act(() => {
      vi.advanceTimersByTime(STP_UPDATE_INITIAL_DELAY_MS);
    });
    expect(mockedRun).toHaveBeenCalledTimes(1);

    act(() => {
      setHhpandaGateEnabled(false);
    });
    act(() => {
      vi.advanceTimersByTime(STP_UPDATE_POLL_MS * 2);
    });
    expect(mockedRun).toHaveBeenCalledTimes(1);

    act(() => {
      setHhpandaGateEnabled(true);
    });
    act(() => {
      vi.advanceTimersByTime(STP_UPDATE_INITIAL_DELAY_MS);
    });
    expect(mockedRun).toHaveBeenCalledTimes(2);
  });

  it("does nothing without a real active account id", () => {
    setHhpandaGateEnabled(true);
    useAuthStore.setState({ activeAccountId: "default" });
    mount();
    act(() => {
      vi.advanceTimersByTime(STP_UPDATE_POLL_MS * 2);
    });
    expect(mockedRun).not.toHaveBeenCalled();

    act(() => {
      useAuthStore.setState({ activeAccountId: null });
    });
    act(() => {
      vi.advanceTimersByTime(STP_UPDATE_POLL_MS * 2);
    });
    expect(mockedRun).not.toHaveBeenCalled();
  });

  it("triggers a debounced stale check and run on window focus", async () => {
    setHhpandaGateEnabled(true);
    mount();
    mockedRun.mockClear();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(mockedSync).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STP_UPDATE_FOCUS_DEBOUNCE_MS);
      await Promise.resolve();
    });
    expect(mockedSync).toHaveBeenCalledTimes(1);
    expect(mockedRun).toHaveBeenCalledTimes(1);
  });

  it("skips focus-triggered runs when the updates cache is still fresh", async () => {
    setHhpandaGateEnabled(true);
    mockedSync.mockResolvedValue({
      accountId: "me@example.com",
      scope: "updates",
      lastSyncedAt: Date.now() - 1000,
      cursor: "2026-12-27T00:00:00+00:00",
      updatedAt: 1,
    });
    mount();
    mockedRun.mockClear();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STP_UPDATE_FOCUS_DEBOUNCE_MS);
    });
    expect(mockedSync).toHaveBeenCalledTimes(1);
    expect(mockedRun).not.toHaveBeenCalled();
  });

  it("triggers on visibilitychange only when the document becomes visible", async () => {
    setHhpandaGateEnabled(true);
    mount();
    act(() => {
      vi.advanceTimersByTime(STP_UPDATE_INITIAL_DELAY_MS);
    });
    mockedRun.mockClear();
    mockedStale.mockClear();
    mockedSync.mockClear();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(STP_UPDATE_FOCUS_DEBOUNCE_MS);
    });
    expect(mockedRun).not.toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STP_UPDATE_FOCUS_DEBOUNCE_MS);
    });
    expect(mockedRun).toHaveBeenCalledTimes(1);
    expect(mockedStale).toHaveBeenCalled();
  });

  it("collapses rapid focus bursts into one stale check", async () => {
    setHhpandaGateEnabled(true);
    mount();
    act(() => {
      vi.advanceTimersByTime(STP_UPDATE_INITIAL_DELAY_MS);
    });
    mockedRun.mockClear();
    mockedStale.mockClear();
    mockedSync.mockClear();

    act(() => {
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(STP_UPDATE_FOCUS_DEBOUNCE_MS - 500);
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(STP_UPDATE_FOCUS_DEBOUNCE_MS - 500);
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(STP_UPDATE_FOCUS_DEBOUNCE_MS - 1);
    });
    expect(mockedSync).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2);
    });
    expect(mockedSync).toHaveBeenCalledTimes(1);
    expect(mockedRun).toHaveBeenCalledTimes(1);
  });

  it("swallows orchestrator rejections without crashing", async () => {
    setHhpandaGateEnabled(true);
    mockedRun.mockRejectedValue(new Error("boom"));
    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STP_UPDATE_INITIAL_DELAY_MS);
    });
    expect(mockedRun).toHaveBeenCalledTimes(1);
  });
});

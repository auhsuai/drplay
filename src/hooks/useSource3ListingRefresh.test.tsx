// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { useAuthStore } from "../store/authStore";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { SOURCE3_ROOT_ID } from "../utils/source3Root";
import { useSource3ListingRefresh } from "./useSource3ListingRefresh";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  await Dexie.delete(DB_NAME);
  act(() => {
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
});

afterEach(async () => {
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  act(() => {
    useAuthStore.setState({ activeAccountId: null });
  });
});

describe("useSource3ListingRefresh", () => {
  it("does nothing while the gate is off (no Tauri command)", () => {
    const view = renderHook(() => useSource3ListingRefresh(SOURCE3_ROOT_ID));
    expect(view.result.current.active).toBe(false);
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.error).toBe(false);
    expect(mockedInvoke).not.toHaveBeenCalled();
    view.unmount();
  });

  it("never enters loading when reopening a folder with a fresh cache", async () => {
    setHhpandaGateEnabled(true);
    const now = Date.now();
    await db.source3Shows.put({
      accountId: ACCOUNT,
      slug: "vs3_1234567890abcdef12345678",
      title: "Cached",
      updatedAt: now,
    });
    await db.source3Sync.put({
      accountId: ACCOUNT,
      scope: "shows",
      lastSyncedAt: now,
      cursor: null,
      updatedAt: now,
    });
    let sawLoading = false;
    const view = renderHook(() => {
      const current = useSource3ListingRefresh(SOURCE3_ROOT_ID);
      if (current.loading) sawLoading = true;
      return current;
    });
    expect(view.result.current.active).toBe(true);
    expect(view.result.current.loading).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(sawLoading).toBe(false);
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.error).toBe(false);
    expect(mockedInvoke).not.toHaveBeenCalled();
    view.unmount();
  });
});

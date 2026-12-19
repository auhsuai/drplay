// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db } from "../db/db";
import { usePinnedIds } from "./usePinnedIds";
import { useAuthStore } from "../store/authStore";
import { USER_EMAIL_KEY } from "../utils/storageKeys";
import { pinItem, unpinItem } from "../utils/pins";

const A_EMAIL = "a@example.com";
const B_EMAIL = "b@example.com";

function setAccount(email: string | null): void {
  if (email === null) {
    localStorage.removeItem(USER_EMAIL_KEY);
    act(() => {
      useAuthStore.setState({ userProfile: null, activeAccountId: null });
    });
    return;
  }
  act(() => {
    useAuthStore.setState({
      userProfile: { name: email, email, picture: "" },
      activeAccountId: email,
    });
  });
  localStorage.setItem(USER_EMAIL_KEY, email);
}

const ids = (set: ReadonlySet<string>): string[] => [...set].sort();

describe("usePinnedIds (account-scoped live pins)", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.pins.clear();
    act(() => {
      useAuthStore.setState({ userProfile: null, activeAccountId: null });
    });
  });

  afterEach(async () => {
    await db.pins.clear();
    localStorage.clear();
    act(() => {
      useAuthStore.setState({ userProfile: null, activeAccountId: null });
    });
  });

  it("scopes pinned ids to the current account and hides tombstones", async () => {
    await db.pins.bulkPut([
      { id: "a1", userEmail: A_EMAIL, createdAt: 1, updatedAt: 1 },
      {
        id: "a-gone",
        userEmail: A_EMAIL,
        createdAt: 1,
        updatedAt: 2,
        deleted: true,
      },
      { id: "b1", userEmail: B_EMAIL, createdAt: 1, updatedAt: 1 },
      { id: "shared", userEmail: B_EMAIL, createdAt: 1, updatedAt: 1 },
    ]);
    setAccount(A_EMAIL);

    const view = renderHook(() => usePinnedIds());
    await waitFor(() => {
      expect(ids(view.result.current)).toEqual(["a1"]);
    });

    setAccount(B_EMAIL);
    // Identity guard: the stale A result must not paint under B.
    expect(ids(view.result.current)).not.toContain("a1");

    await waitFor(() => {
      expect(ids(view.result.current)).toEqual(["b1", "shared"]);
    });
    view.unmount();
  });

  it("updates reactively when pinItem / unpinItem write to the DB", async () => {
    setAccount(A_EMAIL);
    const view = renderHook(() => usePinnedIds());
    await waitFor(() => {
      expect(ids(view.result.current)).toEqual([]);
    });

    await act(async () => {
      await pinItem("fresh");
    });
    await waitFor(() => {
      expect(ids(view.result.current)).toEqual(["fresh"]);
    });

    await act(async () => {
      await unpinItem("fresh");
    });
    await waitFor(() => {
      expect(ids(view.result.current)).toEqual([]);
    });
    view.unmount();
  });

  it("returns an empty Set for the sentinel account, never reading the 'default' bucket", async () => {
    await db.pins.put({
      id: "leaked",
      userEmail: "default",
      createdAt: 1,
      updatedAt: 1,
    });

    const view = renderHook(() => usePinnedIds());
    await waitFor(() => {
      expect(ids(view.result.current)).toEqual([]);
    });
    expect(ids(view.result.current)).not.toContain("leaked");
    view.unmount();
  });

  it("falls back to localStorage when the auth store has no profile yet", async () => {
    await db.pins.bulkPut([
      { id: "a1", userEmail: A_EMAIL, createdAt: 1, updatedAt: 1 },
      { id: "b1", userEmail: B_EMAIL, createdAt: 1, updatedAt: 1 },
    ]);
    localStorage.setItem(USER_EMAIL_KEY, A_EMAIL);

    const view = renderHook(() => usePinnedIds());
    await waitFor(() => {
      expect(ids(view.result.current)).toEqual(["a1"]);
    });
    view.unmount();
  });
});

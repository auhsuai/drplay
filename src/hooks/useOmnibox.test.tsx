// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOmnibox } from "./useOmnibox";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import type { OmniboxOutcome } from "../omnibox/resolveOmnibox";

const resolverMock = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("../omnibox/resolveOmnibox", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../omnibox/resolveOmnibox")>();
  return { ...actual, resolveOmniboxCandidate: resolverMock.resolve };
});

const LINK_A =
  "https://drive.google.com/drive/folders/aaaaaaaaaaaaaaaaaaaaaaaaa";
const LINK_B =
  "https://drive.google.com/drive/folders/bbbbbbbbbbbbbbbbbbbbbbbbb";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  resolverMock.resolve.mockReset();
  useDriveStore.setState({
    rootFolders: [{ id: "root", name: "Root", source: "google" }],
  });
  useAuthStore.setState({ googleConnected: true, telegramConnected: false });
});

afterEach(() => {
  useDriveStore.setState({ rootFolders: [] });
});

describe("useOmnibox", () => {
  it("does not look up non-candidates", async () => {
    const { result } = renderHook(() =>
      useOmnibox({ query: "normal song", token: "tok" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(resolverMock.resolve).not.toHaveBeenCalled();
    expect(result.current.status).toBe("idle");
    expect(result.current.hasRow).toBe(false);
  });

  it("debounces a candidate and cancels the stale lookup when the query changes", async () => {
    const first = deferred<OmniboxOutcome>();
    const second = deferred<OmniboxOutcome>();
    resolverMock.resolve
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { result, rerender } = renderHook(
      ({ query }: { query: string }) => useOmnibox({ query, token: "tok" }),
      { initialProps: { query: LINK_A } },
    );
    await waitFor(() => {
      expect(resolverMock.resolve).toHaveBeenCalledTimes(1);
    });
    const firstSignal = resolverMock.resolve.mock.calls[0]?.[2] as AbortSignal;
    expect(firstSignal.aborted).toBe(false);

    rerender({ query: LINK_B });
    expect(firstSignal.aborted).toBe(true);
    await waitFor(() => {
      expect(resolverMock.resolve).toHaveBeenCalledTimes(2);
    });
    const secondSignal = resolverMock.resolve.mock.calls[1]?.[2] as AbortSignal;
    expect(secondSignal.aborted).toBe(false);

    // Late answer for the superseded query must not surface.
    await act(async () => {
      first.resolve({
        kind: "resolved",
        target: {
          kind: "drive-folder",
          id: "aaaaaaaaaaaaaaaaaaaaaaaaa",
          name: "Old",
          inRoot: true,
          shared: false,
        },
      });
      await Promise.resolve();
    });
    expect(result.current.hasRow).toBe(false);

    await act(async () => {
      second.resolve({
        kind: "resolved",
        target: {
          kind: "drive-folder",
          id: "bbbbbbbbbbbbbbbbbbbbbbbbb",
          name: "New",
          inRoot: true,
          shared: false,
        },
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.status).toBe("resolved");
    });
    expect(result.current.target).toMatchObject({
      kind: "drive-folder",
      name: "New",
    });
  });
});

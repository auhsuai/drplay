// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { useSearchFilePaths } from "./useSearchFilePaths";
import { useDriveStore } from "../store/driveStore";
import type { RootFolder } from "../utils/rootFolders";

const mocks = vi.hoisted(() => ({
  rows: new Map<string, { name: string; parentId: string }>(),
  get: vi.fn(),
}));

vi.mock("../db/db", () => ({
  db: {
    files: {
      get: mocks.get,
      toArray: vi.fn(),
    },
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeEach(() => {
  localStorage.clear();
  mocks.rows.clear();
  mocks.get.mockReset();
  mocks.get.mockImplementation(([, id]: [string, string]) =>
    Promise.resolve(mocks.rows.get(id) ?? null),
  );
  useDriveStore.setState({
    rootFolders: [{ id: "root-1", name: "My Drive" }] as RootFolder[],
    appRootFolder: "root-1",
  });
});

afterEach(() => {
  cleanup();
  useDriveStore.setState({ rootFolders: [], appRootFolder: null });
});

describe("useSearchFilePaths", () => {
  it("resolves paths for non-folder items with a parentId and ignores folders/empty parents", async () => {
    mocks.rows.set("folder-1", { name: "Music", parentId: "root-1" });
    const items = [
      { id: "file-1", isFolder: false, parentId: "folder-1" },
      { id: "folder-1", isFolder: true, parentId: "root-1" },
      { id: "file-2", isFolder: false, parentId: "" },
    ];

    const { result } = renderHook(() => useSearchFilePaths(items, true, "tok"));

    await waitFor(() => {
      expect(result.current.get("file-1")).toBe("My Drive / Music");
    });
    expect(result.current.has("folder-1")).toBe(false);
    expect(result.current.has("file-2")).toBe(false);
  });

  it("returns an empty map while disabled and does not read the mirror", () => {
    mocks.rows.set("folder-1", { name: "Music", parentId: "root-1" });
    const items = [{ id: "file-1", isFolder: false, parentId: "folder-1" }];
    const { result } = renderHook(() =>
      useSearchFilePaths(items, false, "tok"),
    );
    expect(result.current.size).toBe(0);
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("aborts stale resolution and never lets an old result overwrite the new result set", async () => {
    let resolveOld!: (row: { name: string; parentId: string } | null) => void;
    const oldRowPromise = new Promise<{
      name: string;
      parentId: string;
    } | null>((resolve) => {
      resolveOld = resolve;
    });
    mocks.rows.set("folder-new", { name: "New", parentId: "root-1" });
    mocks.get.mockImplementation(([, id]: [string, string]) => {
      if (id === "folder-old") return oldRowPromise;
      return Promise.resolve(mocks.rows.get(id) ?? null);
    });

    const { result, rerender } = renderHook(
      ({ parentId }: { parentId: string }) =>
        useSearchFilePaths(
          [{ id: "file-1", isFolder: false, parentId }],
          true,
          "tok",
        ),
      { initialProps: { parentId: "folder-old" } },
    );

    rerender({ parentId: "folder-new" });
    await waitFor(() => {
      expect(result.current.get("file-1")).toBe("My Drive / New");
    });

    resolveOld({ name: "Old", parentId: "root-1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(result.current.get("file-1")).toBe("My Drive / New");
  });
});

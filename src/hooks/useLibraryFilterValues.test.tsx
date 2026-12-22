// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db, type DriveFile } from "../db/db";
import { useAuthStore } from "../store/authStore";
import { useDriveStore } from "../store/driveStore";
import { useLibraryFilterValues } from "./useLibraryFilterValues";
import type { RootFolder } from "../utils/rootFolders";

const ROOT_A: RootFolder = { id: "root-a", name: "Root A", source: "google" };
const ROOT_B: RootFolder = { id: "root-b", name: "Root B", source: "google" };

function makeFile(id: string, parentId: string): DriveFile {
  return {
    id,
    name: `${id}.mp3`,
    mimeType: "audio/mpeg",
    parentId,
    trashed: false,
    isFolder: false,
    userEmail: "default",
  };
}

describe("useLibraryFilterValues async cache", () => {
  beforeEach(() => {
    localStorage.clear();
    useAuthStore.setState({ activeAccountId: "default" });
    useDriveStore.setState({ rootFolders: [ROOT_A] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useDriveStore.setState({ rootFolders: [] });
  });

  it("merges async values, discards a stale response by request token, and reuses the cached snapshot", async () => {
    const resolvers: Array<(rows: DriveFile[]) => void> = [];
    const filesSpy = vi.spyOn(db.files, "toArray").mockImplementation(
      () =>
        new Promise<DriveFile[]>((resolve) => {
          resolvers.push(resolve);
        }) as unknown as ReturnType<typeof db.files.toArray>,
    );
    vi.spyOn(db.metadataCache, "toArray").mockResolvedValue([]);
    vi.spyOn(db.telegramTracks, "toArray").mockResolvedValue([]);
    vi.spyOn(db.playCounts, "toArray").mockResolvedValue([]);

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useLibraryFilterValues(enabled),
      { initialProps: { enabled: true } },
    );
    await waitFor(() => {
      expect(resolvers).toHaveLength(1);
    });

    // Root set changes while the first load is still in flight.
    act(() => {
      useDriveStore.setState({ rootFolders: [ROOT_B] });
    });
    await waitFor(() => {
      expect(resolvers).toHaveLength(2);
    });

    // Newest response lands first.
    await act(async () => {
      resolvers[1]?.([makeFile("b", "root-b")]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => {
      expect(result.current?.root?.map((value) => value.value)).toEqual([
        "Root B",
      ]);
    });

    // Old response arrives late and must be discarded (no overwrite/blanking).
    await act(async () => {
      resolvers[0]?.([makeFile("a", "root-a")]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current?.root?.map((value) => value.value)).toEqual([
      "Root B",
    ]);

    // Disabling and re-enabling suggestions reuses the cached snapshot.
    act(() => {
      rerender({ enabled: false });
    });
    await act(async () => {
      rerender({ enabled: true });
      await Promise.resolve();
    });
    expect(resolvers).toHaveLength(2);
    expect(filesSpy).toHaveBeenCalledTimes(2);
    expect(result.current?.root?.map((value) => value.value)).toEqual([
      "Root B",
    ]);
  });
});

// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { db } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import { DEFAULT_USER_EMAIL } from "../utils/storageKeys";
import { useDriveOnDemandFetch } from "./useDriveOnDemandFetch";
import {
  emptyPage,
  mockedCaptureError,
  mockedFetch,
} from "./useDriveOnDemandFetch.testUtils";

vi.mock("../utils/apiClient", () => ({
  fetchWithAuth: vi.fn(),
}));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

describe("useDriveOnDemandFetch ? fetch skipping and listing persistence", () => {
  beforeEach(async () => {
    await db.files.clear();
    localStorage.clear();
    useDriveStore.setState({ isLoadingTracks: true });
    mockedFetch.mockReset();
    mockedCaptureError.mockReset();
  });

  afterEach(async () => {
    await db.files.clear();
  });

  it("virtual root: clears the skeleton and performs no Drive/Dexie work", async () => {
    const whereSpy = vi.spyOn(db.files, "where");
    try {
      renderHook(() => {
        useDriveOnDemandFetch({
          currentFolderId: VIRTUAL_ROOT_ID,
          token: "tok",
        });
      });

      await waitFor(() => {
        expect(useDriveStore.getState().isLoadingTracks).toBe(false);
      });
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(whereSpy).not.toHaveBeenCalled();
    } finally {
      whereSpy.mockRestore();
    }
  });

  it("normal folder: still runs the on-demand fetch (behavior unchanged)", async () => {
    mockedFetch.mockResolvedValue(emptyPage());

    renderHook(() => {
      useDriveOnDemandFetch({ currentFolderId: "folder-1", token: "tok" });
    });

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(useDriveStore.getState().isLoadingTracks).toBe(false);
    });
  });

  it("requests resourceKey and capabilities in the folder listing fields", async () => {
    mockedFetch.mockResolvedValue(emptyPage());

    renderHook(() => {
      useDriveOnDemandFetch({ currentFolderId: "folder-1", token: "tok" });
    });

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    const firstCall = mockedFetch.mock.calls[0]?.[0];
    const url = new URL(
      typeof firstCall === "string" ? firstCall : (firstCall?.url ?? ""),
    );
    expect(url.searchParams.get("fields")).toBe(
      "nextPageToken,files(id,name,mimeType,parents,size,createdTime,modifiedTime,md5Checksum,resourceKey,capabilities(canDownload,canEdit,canAddChildren,canDelete))",
    );
  });

  it("persists capabilities and resourceKey from listing rows", async () => {
    mockedFetch.mockResolvedValue({
      ok: true,
      json: () => ({
        files: [
          {
            id: "shared-child",
            name: "child.mp3",
            mimeType: "audio/mpeg",
            size: "5",
            resourceKey: "rk-child",
            capabilities: {
              canDownload: true,
              canEdit: false,
              canAddChildren: false,
              canDelete: false,
            },
          },
        ],
      }),
    } as unknown as Response);

    renderHook(() => {
      useDriveOnDemandFetch({ currentFolderId: "folder-1", token: "tok" });
    });

    await waitFor(async () => {
      expect(
        await db.files.get([DEFAULT_USER_EMAIL, "shared-child"]),
      ).toBeDefined();
    });
    const row = await db.files.get([DEFAULT_USER_EMAIL, "shared-child"]);
    expect(row?.resourceKey).toBe("rk-child");
    expect(row?.capabilities).toEqual({
      canDownload: true,
      canEdit: false,
      canAddChildren: false,
      canDelete: false,
    });
  });

  it("skips Drive fetch for a telegram-source root even for a Google account", async () => {
    useDriveStore.setState({
      rootFolders: [{ id: "telegram-root", name: "Saved", source: "telegram" }],
    });
    try {
      renderHook(() => {
        useDriveOnDemandFetch({
          currentFolderId: "telegram-root",
          token: "tok",
        });
      });

      await waitFor(() => {
        expect(useDriveStore.getState().isLoadingTracks).toBe(false);
      });
      expect(mockedFetch).not.toHaveBeenCalled();
    } finally {
      useDriveStore.setState({ rootFolders: [] });
    }
  });

  it("skips Drive fetch for a Telegram forum topic folder even with a Google token", async () => {
    const whereSpy = vi.spyOn(db.files, "where");
    useDriveStore.setState({
      rootFolders: [
        {
          id: "telegram--1009",
          name: "Forum",
          source: "telegram",
          telegramPeerId: "-1009",
          telegramForum: true,
        },
      ],
      isLoadingTracks: true,
    });
    try {
      renderHook(() => {
        useDriveOnDemandFetch({
          currentFolderId: "telegram-topic:-1009:7",
          token: "tok",
        });
      });

      await waitFor(() => {
        expect(useDriveStore.getState().isLoadingTracks).toBe(false);
      });
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(whereSpy).not.toHaveBeenCalled();
    } finally {
      whereSpy.mockRestore();
      useDriveStore.setState({ rootFolders: [] });
    }
  });

  it("telegram-source root with token=null clears the skeleton and performs no Drive/Dexie work", async () => {
    const whereSpy = vi.spyOn(db.files, "where");
    useAuthStore.setState({ activeAccountId: null });
    useDriveStore.setState({
      rootFolders: [{ id: "telegram-root", name: "Saved", source: "telegram" }],
      isLoadingTracks: true,
    });
    try {
      renderHook(() => {
        useDriveOnDemandFetch({
          currentFolderId: "telegram-root",
          token: null,
        });
      });

      await waitFor(() => {
        expect(useDriveStore.getState().isLoadingTracks).toBe(false);
      });
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(whereSpy).not.toHaveBeenCalled();
    } finally {
      whereSpy.mockRestore();
      useDriveStore.setState({ rootFolders: [] });
    }
  });

  it("active Telegram account with token=null clears the skeleton and performs no Drive work", async () => {
    const whereSpy = vi.spyOn(db.files, "where");
    useAuthStore.setState({ activeAccountId: "telegram:42" });
    useDriveStore.setState({ isLoadingTracks: true });
    try {
      renderHook(() => {
        useDriveOnDemandFetch({
          currentFolderId: "telegram--1001",
          token: null,
        });
      });

      await waitFor(() => {
        expect(useDriveStore.getState().isLoadingTracks).toBe(false);
      });
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(whereSpy).not.toHaveBeenCalled();
    } finally {
      whereSpy.mockRestore();
      useAuthStore.setState({ activeAccountId: null });
    }
  });

  it("sends the shared root resourceKey header when listing its children", async () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          resourceKey: "rk-shared",
        },
      ],
    });
    mockedFetch.mockResolvedValue(emptyPage());
    try {
      renderHook(() => {
        useDriveOnDemandFetch({
          currentFolderId: "shared-root",
          token: "tok",
        });
      });

      await waitFor(() => {
        expect(mockedFetch).toHaveBeenCalledTimes(1);
      });
      const options = mockedFetch.mock.calls[0]?.[1];
      expect(options?.headers).toEqual({
        Authorization: "Bearer tok",
        "X-Goog-Drive-Resource-Keys": "shared-root/rk-shared",
      });
    } finally {
      useDriveStore.setState({ rootFolders: [] });
    }
  });

  it("writes a child with omitted parents under the listed folder and keeps the row's own parents", async () => {
    mockedFetch.mockResolvedValue({
      ok: true,
      json: () => ({
        files: [
          {
            id: "no-parents",
            name: "a.mp3",
            mimeType: "audio/mpeg",
            size: "5",
          },
          {
            id: "own-parents",
            name: "b.mp3",
            mimeType: "audio/mpeg",
            parents: ["folder-9"],
            size: "6",
          },
        ],
      }),
    } as unknown as Response);

    renderHook(() => {
      useDriveOnDemandFetch({ currentFolderId: "folder-1", token: "tok" });
    });

    await waitFor(async () => {
      expect(
        await db.files.get([DEFAULT_USER_EMAIL, "no-parents"]),
      ).toBeDefined();
      expect(
        await db.files.get([DEFAULT_USER_EMAIL, "own-parents"]),
      ).toBeDefined();
    });

    // The listing query proves direct membership; a response that omits
    // parents is persisted under the folder being listed, never "root".
    expect(
      (await db.files.get([DEFAULT_USER_EMAIL, "no-parents"]))?.parentId,
    ).toBe("folder-1");
    // The row's own parents still wins over the listing knownParents.
    expect(
      (await db.files.get([DEFAULT_USER_EMAIL, "own-parents"]))?.parentId,
    ).toBe("folder-9");
  });
});

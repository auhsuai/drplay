// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { db, type DriveFile } from "../../db/db";
import { useFolderMoveSearch } from "./useFolderMoveSearch";
import { useDriveStore } from "../../store/driveStore";
import { USER_EMAIL_KEY } from "../../utils/storageKeys";
import { resetSearchWorkerState } from "../../search/search.worker";
import en from "../../locales/en/translation.json";
import type { FolderItem } from "./folderSelectionHelpers";

const ACCOUNT = "move-search@drplay.test";
const ROOT_A = "root-a";
const FOLDER_MIME = "application/vnd.google-apps.folder";

const mocks = vi.hoisted(() => ({
  getValidToken: vi.fn(),
  driveFetch: vi.fn(),
  fetchWithAuth: vi.fn(),
  showErrorToast: vi.fn(),
  captureError: vi.fn(),
}));

vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

vi.mock("../../utils/apiClient", () => ({
  getValidToken: mocks.getValidToken,
  fetchWithAuth: mocks.fetchWithAuth,
}));
vi.mock("../../utils/driveHttp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/driveHttp")>();
  return { ...actual, driveFetch: mocks.driveFetch };
});
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));

import { driveFetch } from "../../utils/driveHttp";
const mockedDriveFetch = vi.mocked(driveFetch);

function makeFile(
  id: string,
  name: string,
  opts: {
    isFolder?: boolean;
    parentId?: string;
    mimeType?: string;
  } = {},
): DriveFile {
  const isFolder = opts.isFolder ?? false;
  return {
    id,
    name,
    mimeType: opts.mimeType ?? (isFolder ? FOLDER_MIME : "audio/mpeg"),
    parentId: opts.parentId ?? "root",
    trashed: false,
    isFolder,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    userEmail: ACCOUNT,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

async function waitMs(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

interface HookProps {
  token: string;
  folders: FolderItem[];
  currentFolderId: string;
}

const mounted: Array<{ unmount: () => void }> = [];

function mountHook(initialProps: HookProps) {
  const view = renderHook((props: HookProps) => useFolderMoveSearch(props), {
    initialProps,
  });
  mounted.push(view);
  return view;
}

function setQuery(view: ReturnType<typeof mountHook>, query: string): void {
  act(() => {
    view.result.current.setSearchQuery(query);
  });
}

function setMode(
  view: ReturnType<typeof mountHook>,
  mode: "global" | "recursive" | "folder",
): void {
  act(() => {
    view.result.current.setSearchMode(mode);
  });
}

function resultIds(view: ReturnType<typeof mountHook>): string[] {
  return view.result.current.folderResults.map((folder) => folder.id);
}

describe("useFolderMoveSearch (Move dialog 3-mode folder search)", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    resetSearchWorkerState();
    vi.clearAllMocks();
    mocks.getValidToken.mockResolvedValue("fresh-token");
    mockedDriveFetch.mockResolvedValue(jsonResponse({ files: [] }));
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: ROOT_A, name: "Root A" }],
      });
    });
    localStorage.setItem(USER_EMAIL_KEY, ACCOUNT);
  });

  afterEach(async () => {
    while (mounted.length > 0) {
      mounted.pop()?.unmount();
    }
    await db.files.clear();
    await db.metadataCache.clear();
    localStorage.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
    });
    resetSearchWorkerState();
  });

  it("defaults to global; empty query returns the current listing; clear keeps mode; folder change resets query only", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Alpha Root", { isFolder: true }),
      makeFile("child", "Alpha Child", { isFolder: true, parentId: ROOT_A }),
    ]);

    const folders: FolderItem[] = [{ id: "local", name: "Local Folder" }];
    const view = mountHook({
      token: "tok-1",
      folders,
      currentFolderId: ROOT_A,
    });

    expect(view.result.current.searchMode).toBe("global");
    expect(view.result.current.folderResults).toEqual(folders);
    expect(view.result.current.isSearching).toBe(false);

    setQuery(view, "alpha");
    await waitMs(300);
    expect(resultIds(view)).toContain("child");

    setMode(view, "recursive");
    expect(view.result.current.searchMode).toBe("recursive");
    expect(view.result.current.searchQuery).toBe("alpha");
    await waitMs(300);
    // Recursive excludes the current folder itself.
    expect(resultIds(view)).not.toContain(ROOT_A);
    expect(resultIds(view)).toContain("child");

    setQuery(view, "");
    expect(view.result.current.folderResults).toEqual(folders);
    expect(view.result.current.searchMode).toBe("recursive");

    setQuery(view, "alpha");
    await waitMs(300);
    const nextFolders: FolderItem[] = [{ id: "other", name: "Other Folder" }];
    view.rerender({
      token: "tok-1",
      folders: nextFolders,
      currentFolderId: "folder-b",
    });
    expect(view.result.current.searchQuery).toBe("");
    expect(view.result.current.searchMode).toBe("recursive");
    expect(view.result.current.folderResults).toEqual(nextFolders);
  });

  it("returns only folders per mode: global roots scope, recursive subtree minus itself, folder direct children", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Alpha Root", { isFolder: true }),
      makeFile("dir", "Alpha Direct", { isFolder: true, parentId: ROOT_A }),
      makeFile("deep", "Alpha Deep", { isFolder: true, parentId: "dir" }),
      makeFile("song", "Alpha Song.mp3", { isFolder: false, parentId: ROOT_A }),
      makeFile("outside", "Alpha Outside", {
        isFolder: true,
        parentId: "other",
      }),
    ]);

    const view = mountHook({
      token: "tok-1",
      folders: [],
      currentFolderId: ROOT_A,
    });

    setQuery(view, "alpha");
    await waitMs(300);
    const globalIds = resultIds(view);
    expect(globalIds).toContain(ROOT_A);
    expect(globalIds).toContain("dir");
    expect(globalIds).toContain("deep");
    expect(globalIds).not.toContain("song");
    expect(globalIds).not.toContain("outside");

    setMode(view, "folder");
    expect(view.result.current.searchQuery).toBe("alpha");
    await waitMs(300);
    expect(resultIds(view)).toEqual(["dir"]);

    setMode(view, "recursive");
    expect(view.result.current.searchQuery).toBe("alpha");
    await waitMs(300);
    const recursiveIds = resultIds(view);
    expect(recursiveIds).toContain("dir");
    expect(recursiveIds).toContain("deep");
    expect(recursiveIds).not.toContain(ROOT_A);
    expect(recursiveIds).not.toContain("song");
    expect(recursiveIds).not.toContain("outside");
  });

  it("remote runs only in global mode with all gates open, and its folder hits merge/dedupe with local winning", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Root A", { isFolder: true }),
      makeFile("dup", "Alpha Local", { isFolder: true, parentId: ROOT_A }),
    ]);
    mockedDriveFetch.mockResolvedValue(
      jsonResponse({
        files: [
          {
            id: "dup",
            name: "Alpha Remote Renamed",
            mimeType: FOLDER_MIME,
            parents: [ROOT_A],
          },
          {
            id: "remote-only",
            name: "Alpha Remote Only",
            mimeType: FOLDER_MIME,
            parents: [ROOT_A],
          },
          {
            id: "remote-file",
            name: "Alpha Remote Song.mp3",
            mimeType: "audio/mpeg",
            parents: [ROOT_A],
          },
        ],
      }),
    );

    const view = mountHook({
      token: "tok-1",
      folders: [],
      currentFolderId: ROOT_A,
    });

    setQuery(view, "a");
    await waitMs(650);
    expect(mockedDriveFetch).not.toHaveBeenCalled();

    setMode(view, "recursive");
    setQuery(view, "alpha");
    await waitMs(650);
    expect(mockedDriveFetch).not.toHaveBeenCalled();

    setMode(view, "folder");
    await waitMs(650);
    expect(mockedDriveFetch).not.toHaveBeenCalled();

    setMode(view, "global");
    await waitMs(800);
    expect(mockedDriveFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockedDriveFetch.mock.calls[0] ?? [];
    expect(String(url)).toContain("corpora=allDrives");
    expect(init?.headers).toEqual({ Authorization: "Bearer fresh-token" });

    const ids = resultIds(view);
    expect(ids.filter((id) => id === "dup")).toHaveLength(1);
    expect(ids).toContain("remote-only");
    expect(ids).not.toContain("remote-file");
    const dup = view.result.current.folderResults.find((f) => f.id === "dup");
    expect(dup?.name).toBe("Alpha Local");
  });

  it("keeps local folder results and toasts when the remote half fails", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Root A", { isFolder: true }),
      makeFile("local", "Alpha Local", { isFolder: true, parentId: ROOT_A }),
    ]);
    mockedDriveFetch.mockResolvedValue(jsonResponse({}, 500));

    const view = mountHook({
      token: "tok-1",
      folders: [],
      currentFolderId: ROOT_A,
    });

    setQuery(view, "alpha");
    await waitMs(800);

    expect(resultIds(view)).toContain("local");
    expect(view.result.current.isSearching).toBe(false);
    expect(mocks.showErrorToast).toHaveBeenCalledWith(
      en.folder_selection.search_error,
    );
  });

  it("token refresh failure is logged with context and falls back to the prop token for remote", async () => {
    await db.files.bulkPut([makeFile(ROOT_A, "Root A", { isFolder: true })]);
    mocks.getValidToken.mockRejectedValue(new Error("refresh down"));
    mockedDriveFetch.mockResolvedValue(jsonResponse({ files: [] }));

    const view = mountHook({
      token: "tok-prop",
      folders: [],
      currentFolderId: ROOT_A,
    });

    setQuery(view, "alpha");
    await waitMs(800);

    expect(mocks.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "token-refresh-failed",
        ) as unknown as string,
      }),
    );
    expect(mockedDriveFetch).toHaveBeenCalledTimes(1);
    const [, init] = mockedDriveFetch.mock.calls[0] ?? [];
    expect(init?.headers).toEqual({ Authorization: "Bearer tok-prop" });
  });

  it("remote gate stays closed for token-less, root-less, sentinel-account and short queries", async () => {
    await db.files.bulkPut([makeFile(ROOT_A, "Root A", { isFolder: true })]);

    // token-less (refresh returns null)
    mocks.getValidToken.mockResolvedValue(null);
    const noToken = mountHook({
      token: "",
      folders: [],
      currentFolderId: ROOT_A,
    });
    setQuery(noToken, "alpha");
    await waitMs(650);
    expect(mockedDriveFetch).not.toHaveBeenCalled();
    noToken.unmount();
    mounted.pop();

    // root-less
    mocks.getValidToken.mockResolvedValue("fresh-token");
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
    });
    const noRoots = mountHook({
      token: "tok-1",
      folders: [],
      currentFolderId: ROOT_A,
    });
    setQuery(noRoots, "alpha");
    await waitMs(650);
    expect(mockedDriveFetch).not.toHaveBeenCalled();
    noRoots.unmount();
    mounted.pop();

    // pre-hydration sentinel account
    localStorage.removeItem(USER_EMAIL_KEY);
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: ROOT_A, name: "Root A" }],
      });
    });
    const sentinel = mountHook({
      token: "tok-1",
      folders: [],
      currentFolderId: ROOT_A,
    });
    setQuery(sentinel, "alpha");
    await waitMs(650);
    expect(mockedDriveFetch).not.toHaveBeenCalled();
    sentinel.unmount();
    mounted.pop();
  });
});

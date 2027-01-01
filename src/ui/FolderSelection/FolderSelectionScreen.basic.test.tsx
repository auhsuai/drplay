// @vitest-environment jsdom
import "fake-indexeddb/auto";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Profiler } from "react";
import { FolderSelectionScreen } from "./FolderSelectionScreen";
import en from "../../locales/en/translation.json";
import { DEBUG_EVENTS } from "../debug/debugEvents";
import { db } from "../../db/db";
import {
  fixtureState,
  installListFolderChildrenMock,
  installSearchFoldersMock,
  backButton,
  deferredCallAt,
  renderScreen,
} from "./FolderSelectionScreen.testUtils";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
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

vi.mock("lucide-react", () => {
  const icons = [
    "Folder",
    "ArrowLeft",
    "HardDrive",
    "Check",
    "Search",
    "LoaderCircle",
    "X",
  ];
  const Stub = () => null;
  return Object.fromEntries(icons.map((n) => [n, Stub]));
});

const mocks = vi.hoisted(() => ({
  driveApi: {
    FOLDER_MIME: "application/vnd.google-apps.folder",
    listFolderChildren: vi.fn(),
    searchFolders: vi.fn(),
    getFileParents: vi.fn(),
    getFileName: vi.fn(),
  },
  getValidToken: vi.fn(),
  showErrorToast: vi.fn(),
  captureError: vi.fn(),
}));

vi.mock("../../utils/driveApi", () => mocks.driveApi);
vi.mock("../../utils/drivePagination", () => ({
  listFolderChildren: mocks.driveApi.listFolderChildren,
  searchFolders: mocks.driveApi.searchFolders,
}));
vi.mock("../../utils/apiClient", () => ({
  getValidToken: mocks.getValidToken,
}));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));

// Real Dexie (fake-indexeddb) — root reconciliation is asserted against the
// actual mirror rows instead of a stubbed query chain.
afterEach(async () => {
  await db.files.clear();
});

describe("FolderSelectionScreen", () => {
  beforeEach(() => {
    fixtureState.deferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.driveApi.getFileParents.mockResolvedValue(null);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps the latest folder listing when an older slower fetch resolves after navigation (race)", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    fireEvent.click(backButton());
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(2);
    });

    const newFolderFetch = deferredCallAt(1);
    await act(async () => {
      newFolderFetch.resolve([{ id: "f1", name: "Folder 1" }]);
      await Promise.resolve();
    });
    expect(screen.queryByText("Folder 1")).not.toBeNull();

    const staleFolderFetch = deferredCallAt(0);
    expect(staleFolderFetch.signal?.aborted).toBe(true);
    await act(async () => {
      staleFolderFetch.resolve([{ id: "stale", name: "STALE" }]);
      await Promise.resolve();
    });
    expect(screen.queryByText("STALE")).toBeNull();
    expect(screen.queryByText("Folder 1")).not.toBeNull();
  });

  it("aborts the in-flight fetch on unmount and never updates state afterward", async () => {
    const { unmount } = renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    unmount();

    const inFlight = deferredCallAt(0);
    expect(inFlight.signal?.aborted).toBe(true);

    await act(async () => {
      inFlight.resolve([{ id: "late", name: "LATE" }]);
      await Promise.resolve();
    });

    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    expect(mocks.captureError).not.toHaveBeenCalled();
  });

  it("does not toast when the in-flight folder fetch is aborted by navigation", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    fireEvent.click(backButton());
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(2);
    });

    await act(async () => {
      deferredCallAt(0).reject(
        new DOMException("The operation was aborted", "AbortError"),
      );
      deferredCallAt(1).resolve([{ id: "f1", name: "Folder 1" }]);
      await Promise.resolve();
    });

    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    expect(mocks.captureError).not.toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "failed-to-fetch-folders",
        ) as unknown as string,
      }),
    );
    expect(screen.queryByText("Folder 1")).not.toBeNull();
  });

  it("guards the localStorage root-folder read: SecurityError → warn + fallback null (no crash)", async () => {
    const getItemSpy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new DOMException("storage blocked", "SecurityError");
      });
    try {
      render(
        <FolderSelectionScreen
          token="test-token"
          onSelectFolder={vi.fn()}
          initialFolderId="folderB"
          initialFolderHistory={[{ id: "root", name: "My Drive" }]}
        />,
      );
      // Component still mounts and starts the normal folder fetch.
      await waitFor(() => {
        expect(fixtureState.deferredCalls).toHaveLength(1);
      });
      expect(mocks.captureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          source: "FolderSelectionScreen",
          message: expect.stringContaining(
            "root-folder-read-failed",
          ) as unknown as string,
        }),
      );
    } finally {
      getItemSpy.mockRestore();
    }
  });
});

describe("FolderSelectionScreen skeleton loading", () => {
  beforeEach(() => {
    fixtureState.deferredCalls = [];
    fixtureState.searchDeferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    installSearchFoldersMock(mocks);
    mocks.driveApi.getFileParents.mockResolvedValue(null);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
  });

  afterEach(() => {
    cleanup();
  });

  it("shows 6 skeleton rows inside a status region instead of the spinner while loading folders", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    const rows = await screen.findAllByTestId("skeleton-row");
    expect(rows).toHaveLength(6);
    expect(screen.getByRole("status", { name: "Loading…" })).toBeTruthy();
    expect(document.querySelector(".animate-spin")).toBeNull();
  });

  it('keeps the "Searching…" branch while an API search is in flight (no skeleton)', async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    fireEvent.change(screen.getByPlaceholderText("Search…"), {
      target: { value: "abc" },
    });
    await waitFor(() => {
      expect(fixtureState.searchDeferredCalls).toHaveLength(1);
    });

    expect(await screen.findByText("Searching…")).not.toBeNull();
    expect(screen.queryAllByTestId("skeleton-row")).toHaveLength(0);
    expect(document.querySelector(".animate-spin")).toBeNull();
  });

  it("renders the real folder list once loading finishes", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    await act(async () => {
      deferredCallAt(0).resolve([{ id: "f1", name: "Folder 1" }]);
      await Promise.resolve();
    });

    expect(await screen.findByText("Folder 1")).not.toBeNull();
    expect(screen.queryAllByTestId("skeleton-row")).toHaveLength(0);
  });

  it("keeps the empty state when no folders are returned", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    await act(async () => {
      deferredCallAt(0).resolve([]);
      await Promise.resolve();
    });

    expect(await screen.findByText("This folder is empty.")).not.toBeNull();
    expect(screen.queryAllByTestId("skeleton-row")).toHaveLength(0);
  });

  it('never flashes the "no folders" empty state before the skeleton (first commit is already loading)', async () => {
    // The flash lives in the FIRST commit (isLoading starts false) which
    // act() flushes away before returning. Profiler.onRender fires
    // synchronously after EVERY commit — reading the DOM there captures each
    // committed frame in order, including frame 1.
    const markers: string[] = [];
    const recordMarkers = () => {
      const hasSkeleton =
        document.querySelector('[data-testid="skeleton-row"]') !== null;
      const hasEmpty = (document.body.textContent ?? "").includes(
        "This folder is empty.",
      );
      if (hasSkeleton && !markers.includes("skeleton"))
        markers.push("skeleton");
      if (hasEmpty && !markers.includes("empty")) markers.push("empty");
    };

    const { unmount } = render(
      <Profiler id="folder-frame-probe" onRender={recordMarkers}>
        <FolderSelectionScreen
          token="test-token"
          onSelectFolder={vi.fn()}
          initialFolderId="folderB"
          initialFolderHistory={[{ id: "root", name: "My Drive" }]}
        />
      </Profiler>,
    );
    await screen.findAllByTestId("skeleton-row");
    unmount();

    expect(markers).toContain("skeleton");
    expect(markers).not.toContain("empty");
  });

  it("grid: the loading skeleton mirrors the real folder grid (3-col, natural row height)", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    const status = await screen.findByRole("status", { name: "Loading…" });
    // The folder list is a definite-height flex child (overlay root is
    // fixed inset-0, dialog h-[75vh]) so h-full resolves here.
    expect(status.className).toContain("h-full");
    const rows = screen.getAllByTestId("skeleton-row");
    expect(rows).toHaveLength(6);
    // The skeleton container mirrors the real list container
    // (FolderGrid.tsx:66 and FolderGrid.tsx:100 — grid grid-cols-1
    // sm:grid-cols-2 lg:grid-cols-3 gap-3) so the shape does not jump when
    // data loads. No h-full/auto-rows-fr: those stretched every row to split
    // the list height, making each skeleton ~3x taller than a FolderCard.
    const row = rows[0];
    if (row === undefined) throw new Error("expected skeleton row");
    const container = row.parentElement;
    expect(container).not.toBeNull();
    if (container) {
      expect(container.className).toContain(
        "grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3",
      );
      expect(container.className).not.toContain("auto-rows-fr");
      expect(container.className).not.toContain("h-full");
    }
  });

  it('never shows the empty "no folders" state while loading with a search query typed (API-search branch wins)', async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    // While the folder fetch is still pending, typing a query must not swap
    // into the empty state: the loading/API-search branches take precedence
    // over every empty-state branch (drive.no_folders).
    fireEvent.change(screen.getByPlaceholderText("Search…"), {
      target: { value: "abc" },
    });
    await waitFor(() => {
      expect(fixtureState.searchDeferredCalls).toHaveLength(1);
    });

    expect(await screen.findByText("Searching…")).not.toBeNull();
    expect(screen.queryByText("This folder is empty.")).toBeNull();
    expect(screen.queryAllByTestId("skeleton-row").length).toBe(0);
  });
});

describe("FolderSelectionScreen debug empty trigger", () => {
  beforeEach(() => {
    fixtureState.deferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.driveApi.getFileParents.mockResolvedValue(null);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
  });

  afterEach(() => {
    cleanup();
  });

  function dispatchFoldersEmpty() {
    act(() => {
      window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.FOLDERS_EMPTY));
    });
  }

  it("dispatches FOLDERS_EMPTY while the folder fetch is still pending -> no-folders empty state, no skeleton", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    expect(await screen.findAllByTestId("skeleton-row")).not.toHaveLength(0);

    dispatchFoldersEmpty();

    expect(screen.getByText("This folder is empty.")).not.toBeNull();
    expect(screen.queryAllByTestId("skeleton-row")).toHaveLength(0);
    expect(screen.queryByRole("status", { name: "Loading…" })).toBeNull();
  });

  it("dispatches FOLDERS_EMPTY after folders loaded -> grid replaced by the empty state", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([{ id: "f1", name: "Folder 1" }]);
      await Promise.resolve();
    });
    await screen.findByText("Folder 1");

    dispatchFoldersEmpty();

    expect(screen.getByText("This folder is empty.")).not.toBeNull();
    expect(screen.queryByText("Folder 1")).toBeNull();
    expect(screen.queryAllByTestId("skeleton-row")).toHaveLength(0);
  });

  it("unmount -> dispatching FOLDERS_EMPTY is a no-op (listener cleaned up)", async () => {
    const { unmount } = renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    unmount();
    expect(() => {
      dispatchFoldersEmpty();
    }).not.toThrow();
  });
});

describe("FolderSelectionScreen debug skeleton trigger", () => {
  beforeEach(() => {
    fixtureState.deferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.driveApi.getFileParents.mockResolvedValue(null);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
  });

  afterEach(() => {
    cleanup();
  });

  function dispatchSkeleton(target: unknown = "folders") {
    act(() => {
      window.dispatchEvent(
        new CustomEvent(DEBUG_EVENTS.SKELETON, { detail: { target } }),
      );
    });
  }

  it("SKELETON target folders after folders loaded -> grid replaced by the skeleton", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([{ id: "f1", name: "Folder 1" }]);
      await Promise.resolve();
    });
    await screen.findByText("Folder 1");
    expect(screen.queryAllByTestId("skeleton-row")).toHaveLength(0);

    dispatchSkeleton();

    expect(screen.queryByText("Folder 1")).toBeNull();
    expect(await screen.findAllByTestId("skeleton-row")).not.toHaveLength(0);
    expect(screen.getByRole("status", { name: "Loading…" })).not.toBeNull();
  });

  it("SKELETON with a non-folders target leaves the loaded grid untouched", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([{ id: "f1", name: "Folder 1" }]);
      await Promise.resolve();
    });
    await screen.findByText("Folder 1");

    dispatchSkeleton("home");

    expect(screen.getByText("Folder 1")).not.toBeNull();
    expect(screen.queryAllByTestId("skeleton-row")).toHaveLength(0);
  });

  it("unmount -> dispatching SKELETON is a no-op (listener cleaned up)", async () => {
    const { unmount } = renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    unmount();
    expect(() => {
      dispatchSkeleton();
    }).not.toThrow();
  });
});

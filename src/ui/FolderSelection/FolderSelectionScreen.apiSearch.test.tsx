// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FolderSelectionScreen } from "./FolderSelectionScreen";
import en from "../../locales/en/translation.json";
import { ROOT_FOLDER_ID } from "../../utils/driveConstants";
import { USER_EMAIL_KEY } from "../../utils/storageKeys";
import { db } from "../../db/db";
import { fixtureState, installListFolderChildrenMock, installSearchFoldersMock, deferredCallAt, renderScreen } from "./FolderSelectionScreen.testUtils";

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

describe("FolderSelectionScreen API search gating", () => {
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

  it("fires the deeper Drive search even when local folders match (gating regression) and renders both sections", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([{ id: "local", name: "ABC Local" }]);
      await Promise.resolve();
    });
    expect(screen.getByText("ABC Local")).not.toBeNull();

    fireEvent.change(screen.getByPlaceholderText("Search…"), {
      target: { value: "abc" },
    });
    // Regression: the old effect gate (filteredFolders.length > 0) skipped
    // the API search whenever a local folder matched, so folders outside the
    // current directory were unreachable.
    await waitFor(() => {
      expect(fixtureState.searchDeferredCalls).toHaveLength(1);
    });

    expect(screen.getByText("ABC Local")).not.toBeNull();
    expect(screen.getByText("Include subfolders")).not.toBeNull();
    expect(screen.getByText("Searching subfolders…")).not.toBeNull();

    const apiCall = fixtureState.searchDeferredCalls[0];
    if (apiCall === undefined)
      throw new Error("expected deferred api search call");
    await act(async () => {
      apiCall.resolve([{ id: "deep", name: "Deep Folder" }]);
      await Promise.resolve();
    });

    expect(screen.getByText("ABC Local")).not.toBeNull();
    expect(screen.getByText("Deep Folder")).not.toBeNull();
    expect(screen.queryByText("Searching subfolders…")).toBeNull();
  });

  it("renders API folder hits as a parent/child tree inside the deeper section while local stays first", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([{ id: "local", name: "ABC Local" }]);
      await Promise.resolve();
    });

    fireEvent.change(screen.getByPlaceholderText("Search…"), {
      target: { value: "abc" },
    });
    await waitFor(() => {
      expect(fixtureState.searchDeferredCalls).toHaveLength(1);
    });

    const apiCall = fixtureState.searchDeferredCalls[0];
    if (apiCall === undefined) {
      throw new Error("expected deferred api search call");
    }
    await act(async () => {
      apiCall.resolve([
        { id: "api-parent", name: "ABC Parent", parents: ["folderB"] },
        { id: "api-child", name: "ABC Child", parents: ["api-parent"] },
        { id: "api-orphan", name: "ABC Orphan", parents: ["missing"] },
      ]);
      await Promise.resolve();
    });

    const rowOf = (text: string): HTMLElement | null =>
      screen.getByText(text).closest<HTMLElement>("[data-folder-tree-row]");
    const parentRow = rowOf("ABC Parent");
    const childRow = rowOf("ABC Child");
    const orphanRow = rowOf("ABC Orphan");
    expect(childRow?.getAttribute("data-tree-depth")).toBe("1");
    expect(childRow?.querySelectorAll("[data-tree-guide]")).toHaveLength(1);
    expect(orphanRow?.getAttribute("data-tree-depth")).toBeNull();
    expect(orphanRow?.querySelectorAll("[data-tree-guide]")).toHaveLength(0);
    expect(parentRow?.getAttribute("data-tree-depth")).toBeNull();

    const text = document.body.textContent ?? "";
    expect(text.indexOf("ABC Local")).toBeLessThan(
      text.indexOf("Include subfolders"),
    );
    expect(text.indexOf("Include subfolders")).toBeLessThan(
      text.indexOf("ABC Parent"),
    );
    expect(text.indexOf("ABC Parent")).toBeLessThan(text.indexOf("ABC Child"));
  });

  it("drops an API search hit whose id already renders in the local listing (no duplicate card)", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([
        { id: "dup", name: "ABC Local" },
        { id: "other", name: "Other" },
      ]);
      await Promise.resolve();
    });

    fireEvent.change(screen.getByPlaceholderText("Search…"), {
      target: { value: "abc" },
    });
    await waitFor(() => {
      expect(fixtureState.searchDeferredCalls).toHaveLength(1);
    });

    const apiCall = fixtureState.searchDeferredCalls[0];
    if (apiCall === undefined)
      throw new Error("expected deferred api search call");
    await act(async () => {
      // The deeper Drive search can repeat a direct child that already
      // matched locally (same id) alongside genuinely deeper folders.
      apiCall.resolve([
        { id: "dup", name: "ABC Local" },
        { id: "deep", name: "Deep ABC" },
      ]);
      await Promise.resolve();
    });

    // The overlapping id renders exactly ONCE — the local section keeps it,
    // only the API section drops it — and section order is untouched.
    expect(screen.getAllByText("ABC Local")).toHaveLength(1);
    expect(screen.getByText("Deep ABC")).not.toBeNull();
    const text = document.body.textContent ?? "";
    expect(text.indexOf("ABC Local")).toBeLessThan(
      text.indexOf("Include subfolders"),
    );
    expect(text.indexOf("Include subfolders")).toBeLessThan(
      text.indexOf("Deep ABC"),
    );
  });

  it("passes the refreshed getValidToken token to the deeper search (token symmetry with fetchFolders)", async () => {
    mocks.getValidToken.mockResolvedValue("fresh-token");
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([]);
      await Promise.resolve();
    });

    fireEvent.change(screen.getByPlaceholderText("Search…"), {
      target: { value: "abc" },
    });
    await waitFor(() => {
      expect(fixtureState.searchDeferredCalls).toHaveLength(1);
    });

    expect(mocks.driveApi.searchFolders).toHaveBeenCalledWith(
      "fresh-token",
      expect.stringContaining("name contains 'abc'"),
      expect.anything(),
    );
  });

  it("clicking an API search result rebuilds the breadcrumb from its real parent (not the open folder)", async () => {
    const email = "api-picker@example.com";
    localStorage.setItem(USER_EMAIL_KEY, email);
    await db.files.put({
      id: "movie",
      name: "Movie",
      mimeType: mocks.driveApi.FOLDER_MIME,
      parentId: ROOT_FOLDER_ID,
      trashed: false,
      isFolder: true,
      userEmail: email,
    });
    const onSelectFolder = vi.fn();
    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={onSelectFolder}
        initialFolderId="folderB"
        initialFolderHistory={[{ id: "root", name: "My Drive" }]}
      />,
    );
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([]);
      await Promise.resolve();
    });

    fireEvent.change(screen.getByPlaceholderText("Search…"), {
      target: { value: "rem" },
    });
    await waitFor(() => {
      expect(fixtureState.searchDeferredCalls).toHaveLength(1);
    });
    const apiCall = fixtureState.searchDeferredCalls[0];
    if (apiCall === undefined) {
      throw new Error("expected deferred api search call");
    }
    await act(async () => {
      apiCall.resolve([
        { id: "api-target", name: "Remote Folder", parents: ["movie"] },
      ]);
      await Promise.resolve();
    });
    expect(screen.getByText("Remote Folder")).not.toBeNull();

    fireEvent.click(screen.getByText("Remote Folder"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Movie" })).toBeTruthy();
    });
    // The open folder ("My Drive" root crumb) is not fabricated as a second
    // parent for the search hit.
    expect(screen.getAllByRole("button", { name: "My Drive" })).toHaveLength(1);
    fireEvent.click(screen.getByText(en.folder_selection.choose_folder));
    expect(onSelectFolder).toHaveBeenCalledWith("api-target");
    localStorage.removeItem(USER_EMAIL_KEY);
  });

  it("matches local folders diacritics-insensitively ('doi' finds 'Đổi mới')", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([{ id: "doi-moi", name: "Đổi mới" }]);
      await Promise.resolve();
    });

    fireEvent.change(screen.getByPlaceholderText("Search…"), {
      target: { value: "doi" },
    });

    expect(screen.getByText("Đổi mới")).not.toBeNull();
  });

  it("never calls the Drive API search for a 1-character query (min-length 2)", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([]);
      await Promise.resolve();
    });

    fireEvent.change(screen.getByPlaceholderText("Search…"), {
      target: { value: "a" },
    });
    // Longer than SEARCH_DEBOUNCE_MS (300) so the debounced callback ran.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    expect(mocks.driveApi.searchFolders).not.toHaveBeenCalled();
    expect(screen.getByText("No matching folders found.")).not.toBeNull();
    expect(screen.queryByText("This folder is empty.")).toBeNull();
  });
});

describe("FolderSelectionScreen search spinner race (P2-10-3)", () => {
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

  it("an aborted search resolving during the token wait must not clear the newer search's spinner", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([]);
      await Promise.resolve();
    });

    // Park every subsequent search at `await getValidToken()` — the token
    // refresh window where the abort of the older search has no effect yet.
    let resolveToken: (value: string) => void = () => {
      throw new Error("token deferred not armed");
    };
    const tokenPromise = new Promise<string>((resolve) => {
      resolveToken = resolve;
    });
    mocks.getValidToken.mockReturnValue(tokenPromise);

    // Search A ("ab") starts and waits for the token.
    fireEvent.change(screen.getByPlaceholderText("Search…"), {
      target: { value: "ab" },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(screen.getByText("Searching subfolders…")).not.toBeNull();

    // Query change aborts A while it still waits for the token; search B
    // ("abc") starts and waits for the SAME token promise.
    fireEvent.change(screen.getByPlaceholderText("Search…"), {
      target: { value: "abc" },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(screen.getByText("Searching subfolders…")).not.toBeNull();

    // Token refresh resolves: the stale search must bail out on its aborted
    // signal instead of running to its finally and clearing the spinner.
    await act(async () => {
      resolveToken("fresh-token");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Simulate the network abort landing for any stale (already-aborted) call.
    await act(async () => {
      for (const call of fixtureState.searchDeferredCalls) {
        if (call.signal?.aborted) {
          call.reject(
            new DOMException("The operation was aborted", "AbortError"),
          );
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // B is still in flight: the spinner must stay on, the stale search must
    // not have fired a Drive request and the abort path must not toast.
    expect(screen.getByText("Searching subfolders…")).not.toBeNull();
    expect(mocks.driveApi.searchFolders).toHaveBeenCalledTimes(1);
    expect(mocks.driveApi.searchFolders.mock.calls[0]?.[1]).toContain(
      "name contains 'abc'",
    );
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
  });
});

describe("FolderSelectionScreen search clear button (P2-10-8)", () => {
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

  it("renders an accessible clear button while a query is typed; clicking it empties the input", async () => {
    renderScreen();
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve([]);
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();

    const input = screen.getByPlaceholderText("Search…");
    fireEvent.change(input, { target: { value: "abc" } });

    const clear = screen.getByRole("button", { name: "Clear search" });
    fireEvent.click(clear);

    expect((input as HTMLInputElement).value).toBe("");
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
  });
});

// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FolderSelectionScreen } from "./FolderSelectionScreen";
import en from "../../locales/en/translation.json";
import { ROOT_FOLDER_ID } from "../../utils/driveConstants";
import { ROOT_FOLDER_KEY, USER_EMAIL_KEY } from "../../utils/storageKeys";
import { db } from "../../db/db";
import { fixtureState, installListFolderChildrenMock, backButton, deferredCallAt } from "./FolderSelectionScreen.testUtils";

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

describe("FolderSelectionScreen startAtDriveRoot (root selection)", () => {
  beforeEach(() => {
    fixtureState.deferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.driveApi.getFileParents.mockResolvedValue(null);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  function renderRootPicker(startAtDriveRoot: boolean) {
    return render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={vi.fn()}
        initialFolderId={ROOT_FOLDER_ID}
        initialFolderName="Old Root"
        initialFolderHistory={[]}
        startAtDriveRoot={startAtDriveRoot}
      />,
    );
  }

  async function openChild() {
    await act(async () => {
      deferredCallAt(0).resolve([{ id: "child", name: "Child" }]);
      await Promise.resolve();
    });
    fireEvent.click(await screen.findByRole("button", { name: /Child/ }));
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(2);
    });
  }

  it("starts at the real Drive root and labels it My Drive instead of the stored app root", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "old-root");

    renderRootPicker(true);
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    expect(mocks.driveApi.listFolderChildren).toHaveBeenCalledWith(
      "test-token",
      ROOT_FOLDER_ID,
      expect.anything(),
    );
    expect(screen.getByText(en.drive.my_drive)).not.toBeNull();
    expect(screen.queryByText("Old Root")).toBeNull();
  });

  it("without the flag still redirects to the stored app root (bulk-move scope preserved)", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "old-root");

    renderRootPicker(false);
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });

    expect(mocks.driveApi.listFolderChildren).toHaveBeenCalledWith(
      "test-token",
      "old-root",
      expect.anything(),
    );
  });

  it("Back from a child folder returns to the Drive root, not the stored app root", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "old-root");

    renderRootPicker(true);
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await openChild();

    fireEvent.click(backButton());
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(3);
    });

    expect(mocks.driveApi.listFolderChildren).toHaveBeenLastCalledWith(
      "test-token",
      ROOT_FOLDER_ID,
      expect.anything(),
    );
  });

  it("the breadcrumb root stays on the Drive root (history never points at the old root)", async () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "old-root");

    renderRootPicker(true);
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await openChild();

    expect(screen.queryByText("Old Root")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: en.drive.my_drive }));

    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(3);
    });
    expect(mocks.driveApi.listFolderChildren).toHaveBeenLastCalledWith(
      "test-token",
      ROOT_FOLDER_ID,
      expect.anything(),
    );
  });
});

describe("FolderSelectionScreen onSelectFolderWithName (Slice C)", () => {
  beforeEach(() => {
    fixtureState.deferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.getValidToken.mockResolvedValue("test-token");
  });

  afterEach(() => {
    cleanup();
  });

  it("prefers onSelectFolderWithName and passes the current id and real name", () => {
    const onSelectFolder = vi.fn();
    const onSelectFolderWithName = vi.fn();
    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={onSelectFolder}
        onSelectFolderWithName={onSelectFolderWithName}
        initialFolderId="folderB"
        initialFolderName="Folder B"
        initialFolderHistory={[]}
      />,
    );

    fireEvent.click(screen.getByText(en.folder_selection.choose_folder));

    expect(onSelectFolderWithName).toHaveBeenCalledWith("folderB", "Folder B");
    expect(onSelectFolder).not.toHaveBeenCalled();
  });

  it("falls back to onSelectFolder(id) when onSelectFolderWithName is absent", () => {
    const onSelectFolder = vi.fn();
    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={onSelectFolder}
        initialFolderId="folderB"
        initialFolderName="Folder B"
        initialFolderHistory={[]}
      />,
    );

    fireEvent.click(screen.getByText(en.folder_selection.choose_folder));

    expect(onSelectFolder).toHaveBeenCalledWith("folderB");
  });
});

describe("FolderSelectionScreen root cache authority", () => {
  const ROOT_EMAIL = "root-cache@example.com";

  beforeEach(async () => {
    fixtureState.deferredCalls = [];
    vi.clearAllMocks();
    installListFolderChildrenMock(mocks);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.driveApi.getFileParents.mockResolvedValue(null);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
    localStorage.clear();
    localStorage.setItem(USER_EMAIL_KEY, ROOT_EMAIL);
    await db.files.clear();
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    await db.files.clear();
  });

  function folderRow(id: string, name: string, parentId: string) {
    return {
      id,
      name,
      mimeType: mocks.driveApi.FOLDER_MIME,
      parentId,
      trashed: false,
      isFolder: true,
      userEmail: ROOT_EMAIL,
    };
  }

  // A poisoned root bucket: both rows claim My Drive root, but only "legit"
  // actually comes back from the live root listing.
  async function seedRootRows() {
    await db.files.bulkPut([
      folderRow("legit", "Legit Folder", ROOT_FOLDER_ID),
      folderRow("poison", "Poison Folder", ROOT_FOLDER_ID),
    ]);
  }

  function renderRootPicker(startAtDriveRoot: boolean) {
    return render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={vi.fn()}
        initialFolderId={ROOT_FOLDER_ID}
        initialFolderName="Old Root"
        initialFolderHistory={[]}
        startAtDriveRoot={startAtDriveRoot}
      />,
    );
  }

  async function resolveRootList(files: { id: string; name: string }[]) {
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).resolve(files);
      await Promise.resolve();
    });
  }

  it("startAtDriveRoot: renders exactly the API root folders and prunes poisoned cached root rows", async () => {
    await seedRootRows();
    renderRootPicker(true);
    await resolveRootList([{ id: "legit", name: "Legit Folder" }]);

    expect(mocks.driveApi.listFolderChildren).toHaveBeenCalledWith(
      "test-token",
      ROOT_FOLDER_ID,
      expect.anything(),
    );
    expect(await screen.findByText("Legit Folder")).not.toBeNull();
    expect(screen.queryByText("Poison Folder")).toBeNull();

    await waitFor(async () => {
      expect(await db.files.get([ROOT_EMAIL, "poison"])).toBeUndefined();
    });
    expect(await db.files.get([ROOT_EMAIL, "legit"])).toBeDefined();
    await waitFor(() => {
      expect(mocks.captureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          source: "db/pruneRootRows",
          message: expect.stringContaining(
            "deletedCount=1",
          ) as unknown as string,
        }),
      );
    });
  });

  it("root open without startAtDriveRoot is authoritative too (no stored app root)", async () => {
    localStorage.removeItem(ROOT_FOLDER_KEY);
    await seedRootRows();
    renderRootPicker(false);
    await resolveRootList([{ id: "legit", name: "Legit Folder" }]);

    expect(mocks.driveApi.listFolderChildren).toHaveBeenCalledWith(
      "test-token",
      ROOT_FOLDER_ID,
      expect.anything(),
    );
    expect(screen.queryByText("Poison Folder")).toBeNull();
    expect(screen.getByText("Legit Folder")).not.toBeNull();
  });

  it("root API failure keeps the error state and never falls back to cached root rows", async () => {
    await seedRootRows();
    renderRootPicker(true);
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      deferredCallAt(0).reject(new Error("HTTP 500"));
      await Promise.resolve();
    });

    expect(mocks.showErrorToast).toHaveBeenCalled();
    expect(screen.queryByText("Poison Folder")).toBeNull();
    expect(screen.queryByText("Legit Folder")).toBeNull();
    // Reconcile only runs after a successful list — cached rows stay put.
    expect(await db.files.get([ROOT_EMAIL, "poison"])).toBeDefined();
  });

  it("non-root folders stay cache-first and never call the API when cached children exist", async () => {
    await db.files.bulkPut([
      folderRow("cached-child", "Cached Child", "folderB"),
    ]);

    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={vi.fn()}
        initialFolderId="folderB"
        initialFolderHistory={[{ id: ROOT_FOLDER_ID, name: "My Drive" }]}
      />,
    );

    expect(await screen.findByText("Cached Child")).not.toBeNull();
    expect(mocks.driveApi.listFolderChildren).not.toHaveBeenCalled();
  });

  it("selects an intentionally chosen shared root by its real Drive id", async () => {
    const onSelectFolder = vi.fn();
    const onSelectFolderWithName = vi.fn();
    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={onSelectFolder}
        onSelectFolderWithName={onSelectFolderWithName}
        initialFolderId={ROOT_FOLDER_ID}
        initialFolderName="Old Root"
        initialFolderHistory={[]}
        startAtDriveRoot
      />,
    );

    // The picker's folder listing carries no ownership/shared metadata — a
    // shared folder is just another folder with a real Drive id.
    await resolveRootList([{ id: "shared-root-id", name: "Shared Music" }]);

    fireEvent.click(
      await screen.findByRole("button", { name: /Shared Music/ }),
    );
    await waitFor(() => {
      expect(fixtureState.deferredCalls).toHaveLength(2);
    });
    await act(async () => {
      deferredCallAt(1).resolve([]);
      await Promise.resolve();
    });

    fireEvent.click(screen.getByText(en.folder_selection.choose_folder));

    expect(onSelectFolderWithName).toHaveBeenCalledWith(
      "shared-root-id",
      "Shared Music",
    );
    expect(onSelectFolder).not.toHaveBeenCalled();
  });
});

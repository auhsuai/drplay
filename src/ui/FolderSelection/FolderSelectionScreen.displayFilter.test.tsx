// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FolderSelectionScreen } from "./FolderSelectionScreen";
import { db } from "../../db/db";
import type { DriveFile } from "../../db/db";
import { writeDisplayFilterQuery } from "../../utils/displayFilter";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    i18n: { language: "en" },
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock("lucide-react", () => {
  const Stub = () => null;
  return Object.fromEntries(
    [
      "Folder",
      "ArrowLeft",
      "HardDrive",
      "Check",
      "Search",
      "LoaderCircle",
      "X",
    ].map((name) => [name, Stub]),
  );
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

function file(
  id: string,
  name: string,
  parentId: string,
  isFolder = false,
): DriveFile {
  return {
    id,
    name,
    mimeType: isFolder ? "application/vnd.google-apps.folder" : "audio/mpeg",
    parentId,
    trashed: false,
    isFolder,
    userEmail: "default",
  };
}

describe("FolderSelectionScreen display filter", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    vi.clearAllMocks();
    mocks.driveApi.listFolderChildren.mockResolvedValue([]);
    mocks.driveApi.searchFolders.mockResolvedValue([]);
    mocks.driveApi.getFileParents.mockResolvedValue(null);
    mocks.driveApi.getFileName.mockResolvedValue(null);
    mocks.getValidToken.mockResolvedValue("test-token");
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    await db.files.clear();
  });

  it("filters folder picker rows live while retaining folders with matching descendants or unloaded children", async () => {
    await db.files.bulkPut([
      file("albumA", "Album A", "folderB", true),
      file("noMatch", "No Match", "folderB", true),
      file("unloadedFolder", "Unloaded Folder", "folderB", true),
      file("deep.flac", "deep.flac", "albumA"),
      file("onlyMp3.mp3", "onlyMp3.mp3", "noMatch"),
    ]);
    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={vi.fn()}
        initialFolderId="folderB"
        initialFolderHistory={[{ id: "root", name: "My Drive" }]}
      />,
    );

    expect(await screen.findByText("Album A")).not.toBeNull();
    expect(screen.getByText("No Match")).not.toBeNull();
    expect(screen.getByText("Unloaded Folder")).not.toBeNull();

    act(() => {
      writeDisplayFilterQuery("type:flac");
    });

    await waitFor(() => {
      expect(screen.getByText("Album A")).not.toBeNull();
      expect(screen.queryByText("No Match")).toBeNull();
      expect(screen.getByText("Unloaded Folder")).not.toBeNull();
    });

    act(() => {
      writeDisplayFilterQuery("type:audio");
    });
    await waitFor(() => {
      expect(screen.getByText("No Match")).not.toBeNull();
      expect(screen.getByText("Album A")).not.toBeNull();
    });
  });
});

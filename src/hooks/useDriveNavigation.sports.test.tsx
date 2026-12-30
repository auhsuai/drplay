// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useDriveStore } from "../store/driveStore";
import { useDriveNavigation } from "./useDriveNavigation";
import {
  SPORTS_ROOT_ID,
  sportsMatchFolderId,
} from "../utils/sportsRoot";

vi.mock("../utils/history", () => ({
  recordFolderVisit: vi.fn(),
}));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const VIRTUAL = "__virtual_root__";

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  act(() => {
    useDriveStore.setState({
      rootFolders: [
        { id: "root-A", name: "Root A" },
        { id: SPORTS_ROOT_ID, name: "Thể thao", source: "sports" },
      ],
      appRootFolder: "root-A",
      currentFolderId: SPORTS_ROOT_ID,
      currentFolderName: "Thể thao",
      folderHistory: [{ id: VIRTUAL, name: "Root Folders" }],
    });
  });
});

afterEach(() => {
  localStorage.clear();
});

describe("useDriveNavigation sports match detail history", () => {
  it("opens the match folder with parent=sports root and back/breadcrumb return to the sports root", () => {
    const { result } = renderHook(() => useDriveNavigation());
    const matchId = sportsMatchFolderId("abc123");
    act(() => {
      result.current.handleOpenFolder(matchId, "Home vs Away", SPORTS_ROOT_ID);
    });
    expect(useDriveStore.getState().currentFolderId).toBe(matchId);
    expect(useDriveStore.getState().currentFolderName).toBe("Home vs Away");
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: VIRTUAL, name: "Root Folders" },
      { id: SPORTS_ROOT_ID, name: "Thể thao" },
    ]);

    act(() => {
      result.current.handleBreadcrumbClick(SPORTS_ROOT_ID, "Thể thao", 1);
    });
    expect(useDriveStore.getState().currentFolderId).toBe(SPORTS_ROOT_ID);
    expect(useDriveStore.getState().currentFolderName).toBe("Thể thao");
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: VIRTUAL, name: "Root Folders" },
    ]);

    act(() => {
      result.current.handleOpenFolder(matchId, "Home vs Away", SPORTS_ROOT_ID);
    });
    act(() => {
      result.current.handleBack();
    });
    expect(useDriveStore.getState().currentFolderId).toBe(SPORTS_ROOT_ID);
    expect(useDriveStore.getState().currentFolderName).toBe("Thể thao");
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: VIRTUAL, name: "Root Folders" },
    ]);
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useDriveNavigation } from "./useDriveNavigation";
import { useDriveStore } from "../store/driveStore";
import {
  peekLocateReturnContext,
  resetLocateReturnState,
  setLocateReturnContext,
  type LocateReturnContext,
} from "../utils/locateReturn";

vi.mock("../utils/history", () => ({
  recordFolderVisit: vi.fn(),
}));

function makeContext(): LocateReturnContext {
  return {
    activeTab: "My Drive",
    currentFolderId: "source-folder",
    currentFolderName: "Source",
    folderHistory: [{ id: "root", name: "My Drive" }],
    sortOption: "name_natural",
    sourceScrollTop: null,
    myDrive: null,
  };
}

describe("manual folder navigation cancels the pending locate return context", () => {
  beforeEach(() => {
    resetLocateReturnState();
    act(() => {
      useDriveStore.setState({
        appRootFolder: "root",
        rootFolders: [],
        currentFolderId: "root",
        currentFolderName: "My Drive",
        folderHistory: [],
        sortOption: "name_natural",
      });
    });
  });

  afterEach(() => {
    resetLocateReturnState();
  });

  it("handleOpenFolder clears the pending context", () => {
    const { result } = renderHook(() => useDriveNavigation());
    setLocateReturnContext(makeContext());

    act(() => {
      result.current.handleOpenFolder("child", "Child");
    });

    expect(peekLocateReturnContext()).toBeNull();
    expect(useDriveStore.getState().currentFolderId).toBe("child");
  });

  it("handleBack clears the pending context", () => {
    act(() => {
      useDriveStore.setState({
        currentFolderId: "child",
        currentFolderName: "Child",
        folderHistory: [{ id: "root", name: "My Drive" }],
      });
    });
    const { result } = renderHook(() => useDriveNavigation());
    setLocateReturnContext(makeContext());

    act(() => {
      result.current.handleBack();
    });

    expect(peekLocateReturnContext()).toBeNull();
    expect(useDriveStore.getState().currentFolderId).toBe("root");
  });

  it("handleBreadcrumbClick clears the pending context", () => {
    act(() => {
      useDriveStore.setState({
        currentFolderId: "child",
        currentFolderName: "Child",
        folderHistory: [
          { id: "root", name: "My Drive" },
          { id: "mid", name: "Mid" },
        ],
      });
    });
    const { result } = renderHook(() => useDriveNavigation());
    setLocateReturnContext(makeContext());

    act(() => {
      result.current.handleBreadcrumbClick("root", "My Drive", 0);
    });

    expect(peekLocateReturnContext()).toBeNull();
    expect(useDriveStore.getState().currentFolderId).toBe("root");
  });
});

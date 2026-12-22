// @vitest-environment jsdom
import {
  makeItems,
  makeExplorerState,
  baseProps,
  headerRow,
  __hoisted,
} from "./searchSortTestUtils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import {
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../../../utils/driveConstants";
const { useDriveExplorerMock } = __hoisted();

describe("MainContent header visibility during search (Phase B)", () => {
  beforeEach(() => {
    baseProps.onSortChange = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("empty query: header renders with the LISTING sortOption (old behavior kept)", () => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    render(<MainContent {...baseProps} />);

    expect(headerRow()).toBeTruthy();
    // Name column owns the listing sort → ascending indicator present.
    expect(
      screen.getByRole("columnheader", { name: "drive.col_name" }),
    ).toHaveAttribute("aria-sort", "ascending");
  });

  it("global search active: header STAYS visible with the SEARCH sort state", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "song" }),
    );
    render(<MainContent {...baseProps} />);

    expect(headerRow()).toBeTruthy();
    // Relevance default → unknown base → every column aria-sort "none".
    for (const label of [
      "drive.col_name",
      "drive.col_date_modified",
      "drive.col_size",
    ]) {
      expect(screen.getByRole("columnheader", { name: label })).toHaveAttribute(
        "aria-sort",
        "none",
      );
    }
  });

  it("recursive search active: header STAYS visible", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "song", searchMode: "recursive" }),
    );
    render(<MainContent {...baseProps} />);

    expect(headerRow()).toBeTruthy();
    expect(
      screen.getByRole("columnheader", { name: "drive.col_name" }),
    ).toBeTruthy();
  });

  it("search with 0 results: header STAYS visible", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "zzz",
        currentItems: [],
        filteredItems: [],
      }),
    );
    render(<MainContent {...baseProps} />);

    expect(screen.getByText("drive.no_search_results")).toBeTruthy();
    expect(headerRow()).toBeTruthy();
  });

  it("search with folders + files mix: header STAYS visible", () => {
    const mixed: DriveItem[] = [
      {
        id: "folder-1",
        title: "Mix Folder",
        isFolder: true,
        parentId: "root",
      },
      ...makeItems(1),
    ];
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "mix",
        currentItems: mixed,
        filteredItems: mixed,
      }),
    );
    render(<MainContent {...baseProps} />);

    expect(headerRow()).toBeTruthy();
  });

  it("normal virtual root listing (no search): header STAYS hidden", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ isVirtualRoot: true }),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName={VIRTUAL_ROOT_NAME}
      />,
    );

    // Root rows are all folders with no date/size — no sortable columns.
    expect(screen.queryByRole("presentation")).toBeNull();
  });

  it("virtual root + global search active: header VISIBLE", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "song",
        searchMode: "global",
        isVirtualRoot: true,
      }),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName={VIRTUAL_ROOT_NAME}
      />,
    );

    expect(headerRow()).toBeTruthy();
    // Relevance default → unknown base → every column aria-sort "none".
    expect(
      screen.getByRole("columnheader", { name: "drive.col_name" }),
    ).toHaveAttribute("aria-sort", "none");
  });

  it("virtual root + recursive search active: header VISIBLE", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "song",
        searchMode: "recursive",
        isVirtualRoot: true,
      }),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName={VIRTUAL_ROOT_NAME}
      />,
    );

    expect(headerRow()).toBeTruthy();
  });

  it("virtual root + search with 0 results: header STILL visible", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "zzz",
        isVirtualRoot: true,
        currentItems: [],
        filteredItems: [],
      }),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName={VIRTUAL_ROOT_NAME}
      />,
    );

    expect(screen.getByText("drive.no_search_results")).toBeTruthy();
    expect(headerRow()).toBeTruthy();
  });

  it("selection mode during search: header STAYS hidden (guard kept)", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "song", isSelectionMode: true }),
    );
    render(<MainContent {...baseProps} />);

    expect(screen.queryByRole("presentation")).toBeNull();
  });

  it("virtual root + search + selection mode: header STAYS hidden", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "song",
        isVirtualRoot: true,
        isSelectionMode: true,
      }),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName={VIRTUAL_ROOT_NAME}
      />,
    );

    expect(screen.queryByRole("presentation")).toBeNull();
  });
});

describe("MainContent search sort isolation (Phase B)", () => {
  beforeEach(() => {
    baseProps.onSortChange = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("search active: clicking Name routes through setSearchSort, NOT the listing onSortChange", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} sortOption="modifiedTime desc" />);

    fireEvent.click(screen.getByRole("button", { name: "drive.col_name" }));
    expect(explorer.setSearchSort).toHaveBeenCalledWith({
      field: "name",
      dir: "asc",
    });
    expect(baseProps.onSortChange).not.toHaveBeenCalled();
  });

  it("search active: click Date applies newest-first (modifiedTime desc) through setSearchSort", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    fireEvent.click(
      screen.getByRole("button", { name: "drive.col_date_modified" }),
    );
    expect(explorer.setSearchSort).toHaveBeenCalledWith({
      field: "modifiedTime",
      dir: "desc",
    });
    expect(baseProps.onSortChange).not.toHaveBeenCalled();
  });

  it("search active: click Size applies largest-first (size desc); active column toggles direction", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    fireEvent.click(screen.getByRole("button", { name: "drive.col_size" }));
    expect(explorer.setSearchSort).toHaveBeenCalledWith({
      field: "size",
      dir: "desc",
    });

    // Active column flip: searchSort = size desc → header shows "size desc"
    // → clicking Size again routes "size" (asc). Fresh render (the first
    // root stays mounted; unmount it so the size button is unique).
    const explorer2 = makeExplorerState({
      searchQuery: "song",
      searchSort: { field: "size", dir: "desc" },
    });
    useDriveExplorerMock.mockReturnValue(explorer2);
    cleanup();
    render(<MainContent {...baseProps} />);
    fireEvent.click(screen.getByRole("button", { name: "drive.col_size" }));
    expect(explorer2.setSearchSort).toHaveBeenCalledWith({
      field: "size",
      dir: "asc",
    });
  });

  it("search active: header reflects explorer.searchSort (name asc → aria-sort ascending on Name)", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "song",
        searchSort: { field: "name", dir: "asc" },
      }),
    );
    render(<MainContent {...baseProps} sortOption="modifiedTime desc" />);

    expect(
      screen.getByRole("columnheader", { name: "drive.col_name" }),
    ).toHaveAttribute("aria-sort", "ascending");
    expect(
      screen.getByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toHaveAttribute("aria-sort", "none");
  });

  it("search sort changes NEVER write the listing sortOption (prop untouched after clicks)", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} sortOption="name" />);

    fireEvent.click(screen.getByRole("button", { name: "drive.col_size" }));
    fireEvent.click(screen.getByRole("button", { name: "drive.col_name" }));
    expect(baseProps.onSortChange).not.toHaveBeenCalled();
  });

  it("virtual root + search active: clicking a column routes setSearchSort only, listing sortOption untouched", () => {
    const explorer = makeExplorerState({
      searchQuery: "song",
      isVirtualRoot: true,
    });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName={VIRTUAL_ROOT_NAME}
        sortOption="name"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "drive.col_size" }));
    expect(explorer.setSearchSort).toHaveBeenCalledWith({
      field: "size",
      dir: "desc",
    });
    expect(baseProps.onSortChange).not.toHaveBeenCalled();
  });

  it("empty query: clicks still route through the LISTING onSortChange (unchanged)", () => {
    const explorer = makeExplorerState();
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} sortOption="name" />);

    fireEvent.click(screen.getByRole("button", { name: "drive.col_size" }));
    expect(baseProps.onSortChange).toHaveBeenCalledWith("size desc");
    expect(explorer.setSearchSort).not.toHaveBeenCalled();
  });

  it("search settings panel wiring: choosing recursive flips explorer.searchMode, query untouched", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    fireEvent.click(
      screen.getByRole("button", {
        name: "search.settings_title: search.mode_global",
      }),
    );
    fireEvent.click(
      screen.getByRole("radio", { name: "search.mode_recursive" }),
    );
    expect(explorer.setSearchMode).toHaveBeenCalledWith("recursive");
    expect(explorer.setSearchQuery).not.toHaveBeenCalled();
  });
});

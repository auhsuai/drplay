// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { HhpandaListingRefreshState } from "../../../hooks/useHhpandaListingRefresh";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("./TopNavigationBar", () => ({ TopNavigationBar: () => null }));
vi.mock("./SelectionToolbar", () => ({ SelectionToolbar: () => null }));

import { FileListHeader } from "./FileListHeader";
import { MainHeaderChrome } from "./MainHeaderChrome";

function state(
  overrides: Partial<HhpandaListingRefreshState> = {},
): HhpandaListingRefreshState {
  return {
    active: true,
    loading: false,
    error: false,
    refreshing: false,
    retry: vi.fn(),
    refreshNow: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

describe("FileListHeader HHPanda refresh placement", () => {
  it("renders the refresh button in the leading icon track, before the Name column", () => {
    const refreshNow = vi.fn();
    const { container } = render(
      <FileListHeader
        sortOption="name"
        onSortChange={vi.fn()}
        hhpandaRefresh={state({ refreshNow })}
      />,
    );

    const button = screen.getByTestId("hhpanda-refresh-button");
    expect(button.getAttribute("aria-label")).toBe("hhpanda.refresh");
    expect(button.getAttribute("title")).toBe("hhpanda.refresh");
    expect(button.hasAttribute("disabled")).toBe(false);

    const root = container.firstElementChild as HTMLElement;
    const leadingTrack = root.firstElementChild as HTMLElement;
    expect(leadingTrack.className).toContain("w-12");
    expect(leadingTrack.contains(button)).toBe(true);
    const nameHeader = screen.getByRole("columnheader", {
      name: "drive.col_name",
    });
    expect(
      Boolean(
        nameHeader.compareDocumentPosition(button) &
        Node.DOCUMENT_POSITION_PRECEDING,
      ),
    ).toBe(true);

    fireEvent.click(button);
    expect(refreshNow).toHaveBeenCalledTimes(1);
  });

  it("keeps the leading track empty without a refresh state", () => {
    const { container } = render(
      <FileListHeader sortOption="name" onSortChange={vi.fn()} />,
    );
    expect(screen.queryByTestId("hhpanda-refresh-button")).toBeNull();
    const leadingTrack = (container.firstElementChild as HTMLElement)
      .firstElementChild as HTMLElement;
    expect(leadingTrack.className).toContain("w-12");
    expect(leadingTrack.querySelector("button")).toBeNull();
  });

  it("keeps the leading track empty for non-HHPanda folders", () => {
    const { container } = render(
      <FileListHeader
        sortOption="name"
        onSortChange={vi.fn()}
        hhpandaRefresh={state({ active: false })}
      />,
    );
    expect(screen.queryByTestId("hhpanda-refresh-button")).toBeNull();
    const leadingTrack = (container.firstElementChild as HTMLElement)
      .firstElementChild as HTMLElement;
    expect(leadingTrack.className).toContain("w-12");
    expect(leadingTrack.querySelector("button")).toBeNull();
  });

  it("disables the header refresh button and spins while refreshing", () => {
    render(
      <FileListHeader
        sortOption="name"
        onSortChange={vi.fn()}
        hhpandaRefresh={state({ refreshing: true })}
      />,
    );
    const button = screen.getByTestId("hhpanda-refresh-button");
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(button.querySelector(".animate-spin")).not.toBeNull();
  });
});

function renderChrome({
  isSearchActive,
  hhpandaRefresh = state(),
}: {
  isSearchActive: boolean;
  hhpandaRefresh?: HhpandaListingRefreshState;
}) {
  const explorer = {
    isSelectionMode: false,
    selectedIds: new Set<string>(),
    exitSelection: vi.fn(),
    searchQuery: isSearchActive ? "song" : "",
    setSearchQuery: vi.fn(),
    searchMode: "global",
    isVirtualRoot: false,
    filteredItems: [],
    isBulkOperating: false,
    handleToggleSelectAll: vi.fn(),
  };
  const bulkDownload = {
    cancelBulkDownload: vi.fn(),
    isBulkDownloading: false,
  };
  return render(
    <MainHeaderChrome
      explorer={explorer as never}
      bulkDownload={bulkDownload as never}
      onBack={vi.fn()}
      hasHistory={false}
      folderHistory={[]}
      currentFolderName="Root"
      onBreadcrumbClick={vi.fn()}
      onSelectSearchMode={vi.fn()}
      sortOption="name"
      onSortChange={vi.fn()}
      token={null}
      onNewFolderClick={vi.fn()}
      isInitialMount={{ current: false }}
      searchInputRef={{ current: null }}
      onBulkMoveClick={vi.fn()}
      onBulkDeleteClick={vi.fn()}
      onBulkDownloadClick={vi.fn()}
      canAddChildren={false}
      canBulkMove={false}
      canBulkDelete={false}
      canBulkDownload={false}
      headerSortOption="name"
      headerOnSortChange={vi.fn()}
      isSearchActive={isSearchActive}
      hhpandaRefresh={hhpandaRefresh}
    />,
  );
}

describe("MainHeaderChrome HHPanda refresh gating", () => {
  it("shows the refresh button for an HHPanda folder when search is inactive", () => {
    renderChrome({ isSearchActive: false });
    expect(screen.getByTestId("hhpanda-refresh-button")).toBeTruthy();
  });

  it("hides the refresh button while search is active (even on an HHPanda folder)", () => {
    renderChrome({ isSearchActive: true });
    expect(screen.queryByTestId("hhpanda-refresh-button")).toBeNull();
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { SportsListingRefreshState } from "../../../hooks/useSportsListingRefresh";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("./TopNavigationBar", () => ({ TopNavigationBar: () => null }));
vi.mock("./SelectionToolbar", () => ({ SelectionToolbar: () => null }));

import { MainHeaderChrome } from "./MainHeaderChrome";

function refreshState(): SportsListingRefreshState {
  return {
    active: true,
    loading: false,
    error: false,
    refreshing: false,
    retry: vi.fn(),
    refreshNow: vi.fn(),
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

function renderChrome({
  isSearchActive = false,
  sportsRootActive = true,
  sportsMatchActive = false,
}: {
  isSearchActive?: boolean;
  sportsRootActive?: boolean;
  sportsMatchActive?: boolean;
} = {}) {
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
      currentFolderName="Thể thao"
      onBreadcrumbClick={vi.fn()}
      onSelectSearchMode={vi.fn()}
      sortOption="modifiedTime desc"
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
      headerSortOption="modifiedTime desc"
      headerOnSortChange={vi.fn()}
      isSearchActive={isSearchActive}
      sportsRefresh={refreshState()}
      sportsRootActive={sportsRootActive}
      sportsMatchActive={sportsMatchActive}
    />,
  );
}

describe("MainHeaderChrome sports header", () => {
  it("renders the 3-column sports header instead of the Drive header in the sports root", () => {
    renderChrome();
    expect(screen.getByTestId("sports-list-header")).toBeTruthy();
    expect(screen.getByTestId("sports-sort-name")).toBeTruthy();
    expect(screen.getByTestId("sports-sort-league")).toBeTruthy();
    expect(screen.getByTestId("sports-sort-time")).toBeTruthy();
    expect(screen.getByTestId("sports-refresh-button")).toBeTruthy();
    expect(screen.queryByText("drive.col_name")).toBeNull();
  });

  it("falls back to the Drive header outside the sports root", () => {
    renderChrome({ sportsRootActive: false });
    expect(screen.queryByTestId("sports-list-header")).toBeNull();
    expect(screen.getByText("drive.col_name")).toBeTruthy();
  });

  it("hides both list headers while inside a sports match detail", () => {
    renderChrome({ sportsRootActive: false, sportsMatchActive: true });
    expect(screen.queryByTestId("sports-list-header")).toBeNull();
    expect(screen.queryByText("drive.col_name")).toBeNull();
  });

  it("uses the Drive header while searching even in the sports root", () => {
    renderChrome({ isSearchActive: true });
    expect(screen.queryByTestId("sports-list-header")).toBeNull();
    expect(screen.getByText("drive.col_name")).toBeTruthy();
  });
});

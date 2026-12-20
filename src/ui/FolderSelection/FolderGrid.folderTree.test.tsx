// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { FolderGrid } from "./FolderGrid";
import type { FolderItem } from "./folderSelectionHelpers";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function folder(id: string, name: string, parentId?: string): FolderItem {
  return {
    id,
    name,
    ...(parentId !== undefined ? { parentId } : {}),
  };
}

function renderGrid(overrides: Record<string, unknown> = {}) {
  return render(
    <FolderGrid
      isLoading={false}
      isSearchingApi={false}
      searchQuery="alpha"
      filteredFolders={[]}
      apiSearchResults={[]}
      onOpenFolder={vi.fn()}
      unifiedSearch
      {...overrides}
    />,
  );
}

function treeRows(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>("[data-folder-tree-row]"),
  );
}

function rowNames(container: HTMLElement): string[] {
  return treeRows(container).map(
    (row) => row.querySelector("h3")?.textContent ?? "",
  );
}

function rowByName(container: HTMLElement, name: string): HTMLElement {
  const row = treeRows(container).find(
    (candidate) => candidate.querySelector("h3")?.textContent === name,
  );
  if (!row) throw new Error(`missing tree row ${name}`);
  return row;
}

describe("FolderGrid search folder tree UI", () => {
  afterEach(() => {
    cleanup();
  });

  it("unified search nests children under their parent, keeps group rank, and leaves orphan top-level", () => {
    const filteredFolders = [
      folder("orphan", "Orphan", "missing"),
      folder("p1", "Parent 1"),
      folder("p2", "Parent 2"),
      folder("c1", "Child 1", "p1"),
      folder("c2", "Child 2", "p2"),
      folder("g1", "Grand 1", "c1"),
    ];

    const { container } = renderGrid({ filteredFolders });

    expect(rowNames(container)).toEqual([
      "Orphan",
      "Parent 1",
      "Child 1",
      "Grand 1",
      "Parent 2",
      "Child 2",
    ]);

    const orphan = rowByName(container, "Orphan");
    const p1 = rowByName(container, "Parent 1");
    const c1 = rowByName(container, "Child 1");
    const g1 = rowByName(container, "Grand 1");
    const c2 = rowByName(container, "Child 2");

    expect(orphan.getAttribute("data-tree-depth")).toBeNull();
    expect(p1.getAttribute("data-tree-depth")).toBeNull();
    expect(c1.getAttribute("data-tree-depth")).toBe("1");
    expect(g1.getAttribute("data-tree-depth")).toBe("2");
    expect(c2.getAttribute("data-tree-depth")).toBe("1");

    expect(orphan.querySelectorAll("[data-tree-guide]")).toHaveLength(0);
    expect(p1.querySelectorAll("[data-tree-guide]")).toHaveLength(0);
    expect(c1.querySelectorAll("[data-tree-guide]")).toHaveLength(1);
    expect(g1.querySelectorAll("[data-tree-guide]")).toHaveLength(2);
    expect(c2.querySelectorAll("[data-tree-guide]")).toHaveLength(1);
    for (const guide of Array.from(
      container.querySelectorAll<HTMLElement>("[data-tree-guide]"),
    )) {
      expect(guide.className).toContain("border-l-2");
      expect(guide.closest('[aria-hidden="true"]')).not.toBeNull();
    }

    expect(c1.style.paddingLeft).toBe("24px");
    expect(g1.style.paddingLeft).toBe("48px");
    expect(orphan.style.paddingLeft).toBe("");
    expect(p1.style.paddingLeft).toBe("");
  });

  it("keeps the normal 3-column grid for the empty-query listing", () => {
    const filteredFolders = [
      folder("p1", "Parent 1"),
      folder("c1", "Child 1", "p1"),
    ];

    const { container } = renderGrid({
      searchQuery: "",
      filteredFolders,
    });

    expect(treeRows(container)).toHaveLength(0);
    const grid = container.querySelector(".grid");
    expect(grid?.className).toContain(
      "grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3",
    );
    expect(screen.getByText("Parent 1")).toBeTruthy();
    expect(screen.getByText("Child 1")).toBeTruthy();
  });

  it("legacy search groups each section separately and keeps local -> divider -> API order", () => {
    const local = [
      folder("lp", "Local Parent"),
      folder("lc", "Local Child", "lp"),
    ];
    const api = [
      folder("ap", "API Parent"),
      folder("ac", "API Child", "ap"),
      folder("cross", "Cross Child", "lp"),
    ];

    const { container } = renderGrid({
      unifiedSearch: false,
      filteredFolders: local,
      apiSearchResults: api,
    });

    expect(rowNames(container)).toEqual([
      "Local Parent",
      "Local Child",
      "API Parent",
      "API Child",
      "Cross Child",
    ]);

    expect(
      rowByName(container, "Local Child").getAttribute("data-tree-depth"),
    ).toBe("1");
    expect(
      rowByName(container, "API Child").getAttribute("data-tree-depth"),
    ).toBe("1");
    // The local parent is in another section, so it must not capture this row.
    expect(
      rowByName(container, "Cross Child").getAttribute("data-tree-depth"),
    ).toBeNull();

    const text = container.textContent ?? "";
    expect(text.indexOf("Local Child")).toBeLessThan(
      text.indexOf("folder_selection.from_subfolders"),
    );
    expect(text.indexOf("folder_selection.from_subfolders")).toBeLessThan(
      text.indexOf("API Parent"),
    );
    expect(text.indexOf("API Parent")).toBeLessThan(text.indexOf("API Child"));
  });
});

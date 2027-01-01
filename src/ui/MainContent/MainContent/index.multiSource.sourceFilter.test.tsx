// @vitest-environment jsdom
import {
  makeRootItems,
  makeFileItems,
  makeExplorerState,
  baseProps,
  cardIds,
  makeStoredRoots,
  __hoisted,
} from "./multiSourceTestUtils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import { MainContent } from "./index";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";
import { VIRTUAL_ROOT_ID } from "../../../utils/driveConstants";
import type { DriveItem } from "../../../types";
import type { RootFolder } from "../../../utils/rootFolders";
const { useDriveExplorerMock } = __hoisted();

describe("MainContent virtual-root source filter bar", () => {
  beforeEach(() => {
    useAuthStore.setState({ googleConnected: true, telegramConnected: true });
  });

  afterEach(() => {
    useAuthStore.setState({ googleConnected: false, telegramConnected: false });
  });

  it("hides source icons for source types with no root folders", () => {
    useDriveStore.setState({
      rootFolders: [{ id: "root-google", name: "Google root" }],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(
        [
          {
            id: "root-google",
            title: "Google root",
            isFolder: true,
            parentId: VIRTUAL_ROOT_ID,
          },
        ],
        true,
      ),
    );

    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    const bar = screen.getByTestId("root-source-bar");
    expect(bar.querySelectorAll("button")).toHaveLength(1);
    expect(screen.getByTestId("root-source-filter-google")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Google" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Telegram" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Shared with me" })).toBeNull();
    // The bar lives in the header row, immediately left of the search box.
    const header = screen.getByTestId("main-header-chrome");
    expect(header.contains(bar)).toBe(true);
    const searchInput = screen.getByLabelText(en.omnibox.placeholder);
    expect(bar.parentElement).toBe(searchInput.parentElement?.parentElement);
    expect(
      bar.compareDocumentPosition(searchInput) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("hides the source filter bar when no roots exist", () => {
    useDriveStore.setState({ rootFolders: [] });
    useDriveExplorerMock.mockReturnValue(makeExplorerState([], true));

    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    expect(screen.queryByTestId("root-source-bar")).toBeNull();
  });

  it("is not rendered inside a real folder", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );
    render(<MainContent {...baseProps} currentFolderId="folder-1" />);
    expect(screen.queryByTestId("root-source-bar")).toBeNull();
  });

  it("filters rendered root rows by category, toggles back to all, and never touches the store", () => {
    const rootsBefore = makeStoredRoots();
    useDriveStore.setState({ rootFolders: rootsBefore });
    const rootFoldersRef = useDriveStore.getState().rootFolders;
    const items = makeRootItems();
    useDriveExplorerMock.mockReturnValue(makeExplorerState(items, true));

    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    // Default: all roots, original order.
    expect(cardIds()).toEqual(["root-google", "root-telegram", "root-shared"]);

    const google = screen.getByRole("button", { name: "Google" });
    const telegram = screen.getByRole("button", { name: "Telegram" });
    expect(telegram.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(telegram);
    expect(cardIds()).toEqual(["root-telegram"]);
    expect(telegram.getAttribute("aria-pressed")).toBe("true");

    // Switching category shows only the new category.
    fireEvent.click(google);
    expect(cardIds()).toEqual(["root-google", "root-shared"]);

    // Clicking the active icon clears the filter.
    fireEvent.click(google);
    expect(cardIds()).toEqual(["root-google", "root-telegram", "root-shared"]);
    expect(google.getAttribute("aria-pressed")).toBe("false");

    // Filter is pure display: no store/persistence mutation, no list mutation.
    expect(useDriveStore.getState().rootFolders).toBe(rootFoldersRef);
    expect(useDriveStore.getState().rootFolders).toEqual(rootsBefore);
    expect(items.map((item) => item.id)).toEqual([
      "root-google",
      "root-telegram",
      "root-shared",
    ]);
  });

  it("drops a selected source that loses all its roots and falls back to showing remaining roots", () => {
    useDriveStore.setState({
      rootFolders: [
        { id: "root-google", name: "Google root" },
        { id: "root-telegram", name: "Telegram root", source: "telegram" },
      ],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeRootItems().slice(0, 2), true),
    );

    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Telegram" }));
    expect(cardIds()).toEqual(["root-telegram"]);

    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeRootItems().slice(0, 1), true),
    );
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: "root-google", name: "Google root" }],
      });
    });
    expect(screen.queryByRole("button", { name: "Telegram" })).toBeNull();
    expect(cardIds()).toEqual(["root-google"]);
  });

  it("supports ctrl+click multi-select: plain click single, ctrl adds/removes categories", () => {
    useDriveStore.setState({ rootFolders: makeStoredRoots() });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeRootItems(), true),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    const google = screen.getByRole("button", { name: "Google" });
    const telegram = screen.getByRole("button", { name: "Telegram" });
    const pressed = () =>
      [google, telegram].map((b) => b.getAttribute("aria-pressed"));

    // Ctrl+click from the unfiltered state selects that category.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-telegram"]);
    expect(pressed()).toEqual(["false", "true"]);

    // Plain click selects only that category.
    fireEvent.click(google);
    expect(cardIds()).toEqual(["root-google", "root-shared"]);
    expect(pressed()).toEqual(["true", "false"]);

    // Ctrl+click adds a second category.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-telegram", "root-shared"]);
    expect(pressed()).toEqual(["true", "true"]);

    // Ctrl+click again removes that category.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-shared"]);
    expect(pressed()).toEqual(["true", "false"]);

    // Plain click from a multi-selection selects only the clicked category.
    fireEvent.click(telegram);
    expect(cardIds()).toEqual(["root-telegram"]);
    expect(pressed()).toEqual(["false", "true"]);
  });

  it("keeps the last selected source when ctrl+click would empty the selection", () => {
    useDriveStore.setState({ rootFolders: makeStoredRoots() });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeRootItems(), true),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    const google = screen.getByRole("button", { name: "Google" });
    const telegram = screen.getByRole("button", { name: "Telegram" });
    fireEvent.click(google);
    expect(cardIds()).toEqual(["root-google", "root-shared"]);

    // Guard: ctrl+click on the only selected category keeps it selected.
    fireEvent.click(google, { ctrlKey: true });
    expect(google.getAttribute("aria-pressed")).toBe("true");
    expect(cardIds()).toEqual(["root-google", "root-shared"]);

    // Same guard after reducing a two-category selection down to one.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-telegram", "root-shared"]);
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-shared"]);
    fireEvent.click(google, { ctrlKey: true });
    expect(google.getAttribute("aria-pressed")).toBe("true");
    expect(cardIds()).toEqual(["root-google", "root-shared"]);
  });

  it("keeps the selected circle background but removes ring/border from source filter buttons", () => {
    useDriveStore.setState({ rootFolders: makeStoredRoots() });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeRootItems(), true),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    const google = screen.getByRole("button", { name: "Google" });
    const telegram = screen.getByRole("button", { name: "Telegram" });
    fireEvent.click(google);

    const restingClasses = (el: HTMLElement) =>
      el.className
        .split(/\s+/)
        .filter((c) => c.length > 0 && !c.startsWith("focus-visible:"));
    for (const button of [google, telegram]) {
      expect(
        restingClasses(button).some(
          (c) => c.includes("ring") || c.includes("border"),
        ),
      ).toBe(false);
    }
    expect(restingClasses(google)).toContain("bg-brand-primary/10");
    expect(restingClasses(google)).toContain("text-brand-text");
    expect(google.getAttribute("aria-pressed")).toBe("true");
    expect(restingClasses(telegram)).not.toContain("bg-brand-primary/10");
    expect(telegram.getAttribute("aria-pressed")).toBe("false");
  });

  it("collapses the 3 web link roots into one Link button and keeps sports separate", () => {
    const roots: RootFolder[] = [
      { id: "root-google", name: "Google root" },
      { id: "root-hhpanda", name: "HHPanda root", source: "hhpanda" },
      { id: "root-stp", name: "SieuTamPhim root", source: "sieutamphim" },
      { id: "root-source3", name: "Rophim root", source: "source3" },
      { id: "root-sports", name: "Sports root", source: "sports" },
    ];
    const items: DriveItem[] = [
      {
        id: "root-google",
        title: "Google root",
        isFolder: true,
        parentId: VIRTUAL_ROOT_ID,
      },
      {
        id: "root-hhpanda",
        title: "HHPanda root",
        isFolder: true,
        sourceKind: "hhpanda",
        parentId: VIRTUAL_ROOT_ID,
      },
      {
        id: "root-stp",
        title: "SieuTamPhim root",
        isFolder: true,
        sourceKind: "sieutamphim",
        parentId: VIRTUAL_ROOT_ID,
      },
      {
        id: "root-source3",
        title: "Rophim root",
        isFolder: true,
        sourceKind: "source3",
        parentId: VIRTUAL_ROOT_ID,
      },
      {
        id: "root-sports",
        title: "Sports root",
        isFolder: true,
        sourceKind: "sports",
        parentId: VIRTUAL_ROOT_ID,
      },
    ];
    useDriveStore.setState({ rootFolders: roots });
    useDriveExplorerMock.mockReturnValue(makeExplorerState(items, true));

    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    const bar = screen.getByTestId("root-source-bar");
    expect(bar.querySelectorAll("button")).toHaveLength(3);
    const google = screen.getByTestId("root-source-filter-google");
    const link = screen.getByRole("button", { name: "Link (3)" });
    const sports = screen.getByTestId("root-source-filter-sports");
    expect(link.getAttribute("data-testid")).toBe("root-source-filter-link");
    expect(screen.queryByRole("button", { name: "Telegram" })).toBeNull();
    expect(screen.queryByTestId("root-source-filter-hhpanda")).toBeNull();
    expect(screen.queryByTestId("root-source-filter-sieutamphim")).toBeNull();
    expect(screen.queryByTestId("root-source-filter-source3")).toBeNull();

    expect(cardIds()).toEqual([
      "root-google",
      "root-hhpanda",
      "root-stp",
      "root-source3",
      "root-sports",
    ]);

    fireEvent.click(link);
    expect(cardIds()).toEqual(["root-hhpanda", "root-stp", "root-source3"]);
    expect(link.getAttribute("aria-pressed")).toBe("true");

    // Clicking the active Link icon clears the filter.
    fireEvent.click(link);
    expect(cardIds()).toEqual([
      "root-google",
      "root-hhpanda",
      "root-stp",
      "root-source3",
      "root-sports",
    ]);
    expect(link.getAttribute("aria-pressed")).toBe("false");

    // Ctrl+click Link then Google keeps both categories, still excluding sports.
    fireEvent.click(link);
    fireEvent.click(google, { ctrlKey: true });
    expect(cardIds()).toEqual([
      "root-google",
      "root-hhpanda",
      "root-stp",
      "root-source3",
    ]);
    expect(google.getAttribute("aria-pressed")).toBe("true");
    expect(link.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(sports);
    expect(cardIds()).toEqual(["root-sports"]);
    expect(sports.getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the Google button for a shared-only root list and filters to Shared", () => {
    const roots: RootFolder[] = [
      { id: "root-shared", name: "Shared root", source: "shared" },
    ];
    const items: DriveItem[] = [
      {
        id: "root-shared",
        title: "Shared root",
        isFolder: true,
        sourceKind: "shared",
        parentId: VIRTUAL_ROOT_ID,
      },
    ];
    useDriveStore.setState({ rootFolders: roots });
    useDriveExplorerMock.mockReturnValue(makeExplorerState(items, true));

    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    const bar = screen.getByTestId("root-source-bar");
    expect(bar.querySelectorAll("button")).toHaveLength(1);
    const google = screen.getByRole("button", { name: "Google" });
    expect(google.getAttribute("data-testid")).toBe(
      "root-source-filter-google",
    );

    fireEvent.click(google);
    expect(cardIds()).toEqual(["root-shared"]);
    expect(google.getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps one Link button with count 1 when only one web link root exists", () => {
    const roots: RootFolder[] = [
      { id: "root-hhpanda", name: "HHPanda root", source: "hhpanda" },
    ];
    const items: DriveItem[] = [
      {
        id: "root-hhpanda",
        title: "HHPanda root",
        isFolder: true,
        sourceKind: "hhpanda",
        parentId: VIRTUAL_ROOT_ID,
      },
    ];
    useDriveStore.setState({ rootFolders: roots });
    useDriveExplorerMock.mockReturnValue(makeExplorerState(items, true));

    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    const bar = screen.getByTestId("root-source-bar");
    expect(bar.querySelectorAll("button")).toHaveLength(1);
    const link = screen.getByRole("button", { name: "Link (1)" });
    expect(link.getAttribute("data-testid")).toBe("root-source-filter-link");

    fireEvent.click(link);
    expect(cardIds()).toEqual(["root-hhpanda"]);
  });
});

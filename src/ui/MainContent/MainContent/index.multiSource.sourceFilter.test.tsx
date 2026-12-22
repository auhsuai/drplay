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

  it("filters rendered root rows by source, toggles back to all, and never touches the store", () => {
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

    const telegram = screen.getByRole("button", { name: "Telegram" });
    expect(telegram.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(telegram);
    expect(cardIds()).toEqual(["root-telegram"]);
    expect(telegram.getAttribute("aria-pressed")).toBe("true");

    // Switching source shows only the new source.
    fireEvent.click(screen.getByRole("button", { name: "Shared with me" }));
    expect(cardIds()).toEqual(["root-shared"]);

    // Clicking the active icon clears the filter.
    fireEvent.click(screen.getByRole("button", { name: "Shared with me" }));
    expect(cardIds()).toEqual(["root-google", "root-telegram", "root-shared"]);
    expect(
      screen
        .getByRole("button", { name: "Shared with me" })
        .getAttribute("aria-pressed"),
    ).toBe("false");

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

  it("supports ctrl+click multi-select: plain click single, ctrl adds/removes sources", () => {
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
    const shared = screen.getByRole("button", { name: "Shared with me" });
    const pressed = () =>
      [google, telegram, shared].map((b) => b.getAttribute("aria-pressed"));

    // Ctrl+click from the unfiltered state selects that source.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-telegram"]);
    expect(pressed()).toEqual(["false", "true", "false"]);

    // Plain click selects only that source.
    fireEvent.click(google);
    expect(cardIds()).toEqual(["root-google"]);
    expect(pressed()).toEqual(["true", "false", "false"]);

    // Ctrl+click adds a second source.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-telegram"]);
    expect(pressed()).toEqual(["true", "true", "false"]);

    // Ctrl+click adds a third source.
    fireEvent.click(shared, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-telegram", "root-shared"]);
    expect(pressed()).toEqual(["true", "true", "true"]);

    // Ctrl+click again removes that source.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-shared"]);
    expect(pressed()).toEqual(["true", "false", "true"]);

    // Plain click from a multi-selection selects only the clicked source.
    fireEvent.click(shared);
    expect(cardIds()).toEqual(["root-shared"]);
    expect(pressed()).toEqual(["false", "false", "true"]);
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
    expect(cardIds()).toEqual(["root-google"]);

    // Guard: ctrl+click on the only selected source keeps it selected.
    fireEvent.click(google, { ctrlKey: true });
    expect(google.getAttribute("aria-pressed")).toBe("true");
    expect(cardIds()).toEqual(["root-google"]);

    // Same guard after reducing a two-source selection down to one.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-telegram"]);
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google"]);
    fireEvent.click(google, { ctrlKey: true });
    expect(google.getAttribute("aria-pressed")).toBe("true");
    expect(cardIds()).toEqual(["root-google"]);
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
    const shared = screen.getByRole("button", { name: "Shared with me" });
    fireEvent.click(google);

    const restingClasses = (el: HTMLElement) =>
      el.className
        .split(/\s+/)
        .filter((c) => c.length > 0 && !c.startsWith("focus-visible:"));
    for (const button of [google, telegram, shared]) {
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
});

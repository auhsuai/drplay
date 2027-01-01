// @vitest-environment jsdom
import {
  makeRootItems,
  makeFileItems,
  makeExplorerState,
  baseProps,
  makeStoredRoots,
  __hoisted,
} from "./multiSourceTestUtils";
import { afterEach, describe, expect, it } from "vitest";
import { act, render, screen } from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import viLocale from "../../../locales/vi/translation.json";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";
import { VIRTUAL_ROOT_ID } from "../../../utils/driveConstants";
import { requestLibraryCommand } from "../../../utils/libraryCommands";
const { useDriveExplorerMock } = __hoisted();

describe("MainContent virtual-root signed-out root rows", () => {
  afterEach(() => {
    useAuthStore.setState({ googleConnected: false, telegramConnected: false });
  });

  function rootRowNeedsLogin(): Record<string, string | null> {
    return Object.fromEntries(
      screen
        .getAllByTestId("song-card")
        .map((card) => [
          card.getAttribute("data-item-id") ?? "",
          card.getAttribute("data-needs-login"),
        ]),
    );
  }

  function renderVirtualRoot(): void {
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
  }

  it("marks signed-out Google, Shared and Telegram roots for login and restores them live on sign-in", () => {
    useAuthStore.setState({ googleConnected: false, telegramConnected: false });
    renderVirtualRoot();

    expect(rootRowNeedsLogin()).toEqual({
      "root-google": "true",
      "root-telegram": "true",
      "root-shared": "true",
    });

    act(() => {
      useAuthStore.setState({ googleConnected: true, telegramConnected: true });
    });
    expect(rootRowNeedsLogin()).toEqual({
      "root-google": "false",
      "root-telegram": "false",
      "root-shared": "false",
    });
  });

  it("marks a shared root for login when Google is signed out even if Telegram is connected", () => {
    useAuthStore.setState({ googleConnected: false, telegramConnected: true });
    renderVirtualRoot();

    expect(rootRowNeedsLogin()).toEqual({
      "root-google": "true",
      "root-telegram": "false",
      "root-shared": "true",
    });

    act(() => {
      useAuthStore.setState({ googleConnected: true, telegramConnected: true });
    });
    expect(rootRowNeedsLogin()).toEqual({
      "root-google": "false",
      "root-telegram": "false",
      "root-shared": "false",
    });
  });

  it("only dims the service that is signed out", () => {
    useAuthStore.setState({ googleConnected: true, telegramConnected: false });
    renderVirtualRoot();

    expect(rootRowNeedsLogin()).toEqual({
      "root-google": "false",
      "root-telegram": "true",
      "root-shared": "false",
    });
  });

  it("provides Needs login copy in en and vi", () => {
    expect(en.drive.needs_login).toBe("Needs login");
    expect(viLocale.drive.needs_login).toBe("Cần đăng nhập");
  });
});

describe("MainContent shared-root capability gating", () => {
  it("hides New Folder and Upload in a read-only shared root", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: {
            canDownload: true,
            canEdit: false,
            canAddChildren: false,
            canDelete: false,
          },
        },
      ],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );

    render(<MainContent {...baseProps} currentFolderId="shared-root" />);

    expect(screen.queryByText(en.drive.new_folder)).toBeNull();
    expect(screen.queryByTestId("upload-button")).toBeNull();
    expect(
      screen.getByTestId("song-card").getAttribute("data-shared-context"),
    ).toBe("true");
  });

  it("hides New Folder and Upload in a shared root with missing capabilities", () => {
    useDriveStore.setState({
      rootFolders: [{ id: "shared-root", name: "Shared", source: "shared" }],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );

    render(<MainContent {...baseProps} currentFolderId="shared-root" />);

    expect(screen.queryByText(en.drive.new_folder)).toBeNull();
    expect(screen.queryByTestId("upload-button")).toBeNull();
  });

  it("keeps New Folder and Upload for a non-shared root even when its capability fields are false", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "root",
          name: "My Drive",
          capabilities: {
            canDownload: false,
            canEdit: false,
            canAddChildren: false,
            canDelete: false,
          },
        },
      ],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );

    render(<MainContent {...baseProps} currentFolderId="root" />);

    expect(screen.getByText(en.drive.new_folder)).toBeTruthy();
    expect(screen.getByTestId("upload-button")).toBeTruthy();
    expect(
      screen.getByTestId("song-card").getAttribute("data-shared-context"),
    ).toBe("false");
  });

  it("shows New Folder and Upload in a shared root whose capabilities are explicitly true", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: {
            canDownload: true,
            canEdit: true,
            canAddChildren: true,
            canDelete: true,
          },
        },
      ],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );

    render(<MainContent {...baseProps} currentFolderId="shared-root" />);

    expect(screen.getByText(en.drive.new_folder)).toBeTruthy();
    expect(screen.getByTestId("upload-button")).toBeTruthy();
  });

  it("hides selection Move/Delete in a read-only shared root but keeps allowed Download", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: {
            canDownload: true,
            canEdit: false,
            canAddChildren: false,
            canDelete: false,
          },
        },
      ],
    });
    const items: DriveItem[] = [
      {
        ...makeFileItems()[0],
        capabilities: {
          canDownload: true,
          canEdit: false,
          canAddChildren: false,
          canDelete: false,
        },
      } as DriveItem,
    ];
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(items, false, {
        isSelectionMode: true,
        selectedIds: new Set(["file-1"]),
      }),
    );

    render(<MainContent {...baseProps} currentFolderId="shared-root" />);

    expect(
      screen.queryByRole("button", { name: en.drive.bulk_move }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: en.drive.delete })).toBeNull();
    expect(screen.getByRole("button", { name: en.menu.download })).toBeTruthy();
  });

  it("hides selection Download when a selected item lacks explicit canDownload", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: {
            canDownload: true,
            canEdit: true,
            canAddChildren: true,
            canDelete: true,
          },
        },
      ],
    });
    const items: DriveItem[] = [
      {
        ...makeFileItems()[0],
        capabilities: {
          canDownload: false,
          canEdit: true,
          canDelete: true,
        },
      } as DriveItem,
    ];
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(items, false, {
        isSelectionMode: true,
        selectedIds: new Set(["file-1"]),
      }),
    );

    render(<MainContent {...baseProps} currentFolderId="shared-root" />);

    expect(screen.queryByRole("button", { name: en.menu.download })).toBeNull();
    expect(
      screen.getByRole("button", { name: en.drive.bulk_move }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: en.drive.delete })).toBeTruthy();
  });

  it("keeps selection Move/Delete/Download in a non-shared root even if item capabilities deny", () => {
    useDriveStore.setState({
      rootFolders: [{ id: "root", name: "My Drive" }],
    });
    const items: DriveItem[] = [
      {
        ...makeFileItems()[0],
        capabilities: {
          canDownload: false,
          canEdit: false,
          canDelete: false,
        },
      } as DriveItem,
    ];
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(items, false, {
        isSelectionMode: true,
        selectedIds: new Set(["file-1"]),
      }),
    );

    render(<MainContent {...baseProps} currentFolderId="root" />);

    expect(
      screen.getByRole("button", { name: en.drive.bulk_move }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: en.drive.delete })).toBeTruthy();
    expect(screen.getByRole("button", { name: en.menu.download })).toBeTruthy();
  });

  it("Ctrl+Shift+N command is a no-op in a read-only shared root and works when canAddChildren is true", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );
    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: { canAddChildren: false },
        },
      ],
    });

    const { rerender } = render(
      <MainContent {...baseProps} currentFolderId="shared-root" />,
    );
    act(() => {
      requestLibraryCommand("newFolder");
    });
    expect(screen.queryByRole("dialog")).toBeNull();

    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: { canAddChildren: true },
        },
      ],
    });
    rerender(<MainContent {...baseProps} currentFolderId="shared-root" />);
    act(() => {
      requestLibraryCommand("newFolder");
    });
    expect(
      screen.getByRole("dialog", { name: en.drive.new_folder_title }),
    ).toBeTruthy();
  });
});

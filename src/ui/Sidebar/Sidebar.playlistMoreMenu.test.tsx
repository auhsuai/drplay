// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Sidebar } from "./Sidebar";
import en from "../../locales/en/translation.json";
import { makeQuota, baseProps } from "./testUtils";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    // Stub the plugin used by src/i18n.ts at module load (reached transitively
    // via MoreMenu → PinMenuItem → utils/pins → syncSettings → i18n).
    initReactI18next: { type: "3rdParty", init: () => undefined },
    useTranslation: () => ({
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

vi.mock("lucide-react", () => {
  const icons = [
    "Home",
    "HardDrive",
    "Settings",
    "Heart",
    "AudioLines",
    "Plus",
    "ListMusic",
    "LogOut",
    "Gauge",
    // Pulled in by the playlist row MoreMenu (trigger + sidebarPlaylist items).
    "Ellipsis",
    "Trash2",
    "Pencil",
    "Pin",
    "PinOff",
    // DownloadToast icons (MoreMenu → DownloadToast).
    "Check",
    "CircleAlert",
    "Info",
    // DriveToTelegramDialog icons (MoreMenu → Telegram dialog).
    "Bookmark",
    "Megaphone",
    "MessageCircle",
    "Users",
  ];
  const Stub = () => null;
  return Object.fromEntries(icons.map((n) => [n, Stub]));
});

const mocks = vi.hoisted(() => ({
  getPlaylists: vi.fn(),
  createPlaylist: vi.fn(),
  deletePlaylist: vi.fn(),
  updatePlaylist: vi.fn(),
  getDriveStorageQuota: vi.fn(),
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
}));

vi.mock("../../utils/playlists", () => ({
  getPlaylists: mocks.getPlaylists,
  createPlaylist: mocks.createPlaylist,
  deletePlaylist: mocks.deletePlaylist,
  updatePlaylist: mocks.updatePlaylist,
}));
vi.mock("../../utils/driveApi", () => ({
  getDriveStorageQuota: mocks.getDriveStorageQuota,
  // Imported (not called) by the MoreMenu delete hook.
  deleteFile: vi.fn(),
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

describe("Sidebar playlist more menu", () => {
  const ALPHA = {
    id: "pl-1",
    name: "Alpha",
    userEmail: "u",
    createdAt: 1,
    tracks: [],
  };
  const BETA = {
    id: "pl-2",
    name: "Beta",
    userEmail: "u",
    createdAt: 2,
    tracks: [],
  };

  beforeEach(() => {
    mocks.getPlaylists.mockResolvedValue([ALPHA, BETA]);
    mocks.deletePlaylist.mockReset();
    mocks.updatePlaylist.mockReset();
    mocks.getDriveStorageQuota.mockResolvedValue(makeQuota());
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function playlistMenu(): HTMLElement {
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]');
    if (!menu) throw new Error("playlist menu not found");
    return menu;
  }

  function menuItemNames(menu: HTMLElement): string[] {
    return within(menu)
      .getAllByRole("menuitem")
      .map((b) => b.textContent?.trim() ?? "");
  }

  function openMenuByRightClick(name: string): HTMLElement {
    fireEvent.contextMenu(screen.getByText(name));
    return playlistMenu();
  }

  it("renders one More actions trigger per playlist only while the sidebar is expanded", async () => {
    const { rerender } = render(<Sidebar {...baseProps()} />);
    await screen.findByText("Alpha");
    expect(
      screen.getAllByRole("button", { name: "More actions" }),
    ).toHaveLength(2);

    rerender(<Sidebar {...baseProps({ isSidebarOpen: false })} />);
    // Collapsed: no trigger, no invisible hit area left behind.
    expect(
      screen.queryAllByRole("button", { name: "More actions" }),
    ).toHaveLength(0);
  });

  it("keeps playlist rows selectable when collapsed and opens no menu on right-click", async () => {
    const onTabChange = vi.fn();
    render(<Sidebar {...baseProps({ isSidebarOpen: false, onTabChange })} />);
    await screen.findByText("Alpha");

    fireEvent.click(screen.getByText("Alpha"));
    expect(onTabChange).toHaveBeenCalledWith("playlist_pl-1");

    fireEvent.contextMenu(screen.getByText("Beta"));
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it("opens the playlist menu on right-click (Delete/Rename/Pin), never the track menu", async () => {
    render(<Sidebar {...baseProps()} />);
    await screen.findByText("Alpha");

    const menu = openMenuByRightClick("Beta");
    expect(menuItemNames(menu)).toEqual(["Delete", "Rename", "Pin to top"]);
    for (const absent of [
      "Remove from playlist",
      "Show file location",
      "Select multiple items",
      "Add to queue",
      "Move to…",
      "Download file",
    ]) {
      expect(within(menu).queryByRole("menuitem", { name: absent })).toBeNull();
    }
  });

  it("keeps a single menu open when right-clicking two different playlists", async () => {
    render(<Sidebar {...baseProps()} />);
    await screen.findByText("Alpha");

    openMenuByRightClick("Alpha");
    fireEvent.contextMenu(screen.getByText("Beta"));

    expect(document.body.querySelectorAll('[role="menu"]')).toHaveLength(1);
  });

  it("opens the menu from the More actions trigger without selecting the playlist", async () => {
    const onTabChange = vi.fn();
    render(<Sidebar {...baseProps({ onTabChange })} />);
    await screen.findByText("Alpha");

    const firstTrigger = screen.getAllByRole("button", {
      name: "More actions",
    })[0];
    if (!firstTrigger) throw new Error("trigger missing");
    fireEvent.click(firstTrigger);

    expect(onTabChange).not.toHaveBeenCalled();
    expect(menuItemNames(playlistMenu())).toEqual([
      "Delete",
      "Rename",
      "Pin to top",
    ]);
  });

  it("Pin to top persists pinned=true and the pinned playlist sorts first (stable groups)", async () => {
    render(<Sidebar {...baseProps()} />);
    await screen.findByText("Alpha");

    fireEvent.click(
      within(openMenuByRightClick("Beta")).getByRole("menuitem", {
        name: "Pin to top",
      }),
    );

    await waitFor(() => {
      expect(mocks.updatePlaylist).toHaveBeenCalledWith("pl-2", {
        pinned: true,
      });
    });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();

    // The store write dispatches playlists-updated; the sidebar re-reads the
    // data layer, so simulate the persisted pinned row.
    mocks.getPlaylists.mockResolvedValue([{ ...BETA, pinned: true }, ALPHA]);
    act(() => {
      window.dispatchEvent(new CustomEvent("playlists-updated"));
    });

    await waitFor(() => {
      expect(
        screen.getAllByText(/^(Alpha|Beta)$/).map((el) => el.textContent),
      ).toEqual(["Beta", "Alpha"]);
    });
  });

  it("chỉ playlist pinned mới có pin marker đứng ngay trước tên", async () => {
    mocks.getPlaylists.mockResolvedValue([{ ...BETA, pinned: true }, ALPHA]);
    render(<Sidebar {...baseProps()} />);
    await screen.findByText("Beta");

    const pin = screen.getByTestId("playlist-pin-pl-2");
    // Marker nằm trong cùng block tên, ngay trước text của playlist.
    expect(pin.nextElementSibling?.textContent).toBe("Beta");
    expect(screen.queryByTestId("playlist-pin-pl-1")).toBeNull();
  });

  it("Rename opens the inline input prefilled; Enter saves the trimmed name", async () => {
    render(<Sidebar {...baseProps()} />);
    await screen.findByText("Alpha");

    fireEvent.click(
      within(openMenuByRightClick("Alpha")).getByRole("menuitem", {
        name: "Rename",
      }),
    );

    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Rename",
    });
    expect(input.value).toBe("Alpha");

    const user = userEvent.setup();
    await user.clear(input);
    await user.type(input, "  Alpha Renamed  {Enter}");

    await waitFor(() => {
      expect(mocks.updatePlaylist).toHaveBeenCalledWith("pl-1", {
        name: "Alpha Renamed",
      });
    });
    expect(mocks.createPlaylist).not.toHaveBeenCalled();
  });

  it("Rename cancel: unchanged name writes nothing and closes the input", async () => {
    render(<Sidebar {...baseProps()} />);
    await screen.findByText("Alpha");

    fireEvent.click(
      within(openMenuByRightClick("Alpha")).getByRole("menuitem", {
        name: "Rename",
      }),
    );
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Rename",
    });
    fireEvent.blur(input);

    await waitFor(() => {
      expect(screen.queryByRole("textbox", { name: "Rename" })).toBeNull();
    });
    expect(mocks.updatePlaylist).not.toHaveBeenCalled();
  });

  it("Delete opens the in-app confirm modal; confirming removes the playlist and redirects the open tab", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const onTabChange = vi.fn();
    render(
      <Sidebar {...baseProps({ activeTab: "playlist_pl-1", onTabChange })} />,
    );
    await screen.findByText("Alpha");

    fireEvent.click(
      within(openMenuByRightClick("Alpha")).getByRole("menuitem", {
        name: "Delete",
      }),
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain(
      "Only the playlist will be removed; your music files will stay in Google Drive.",
    );
    // Least destructive control owns the initial focus (APG dialog-modal).
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(mocks.deletePlaylist).toHaveBeenCalledWith("pl-1");
    });
    await waitFor(() => {
      expect(onTabChange).toHaveBeenCalledWith("Home");
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    // The delete confirmation is in-app now — no native script dialog.
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("Cancel in the confirm modal closes it without deleting", async () => {
    render(<Sidebar {...baseProps()} />);
    await screen.findByText("Alpha");

    fireEvent.click(
      within(openMenuByRightClick("Alpha")).getByRole("menuitem", {
        name: "Delete",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.deletePlaylist).not.toHaveBeenCalled();
    expect(screen.getByText("Alpha")).toBeTruthy();
  });

  it("Escape closes the confirm modal without deleting", async () => {
    render(<Sidebar {...baseProps()} />);
    await screen.findByText("Alpha");

    fireEvent.click(
      within(openMenuByRightClick("Alpha")).getByRole("menuitem", {
        name: "Delete",
      }),
    );
    expect(screen.getByRole("dialog")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.deletePlaylist).not.toHaveBeenCalled();
  });

  it("backdrop click (but not dialog click) closes the confirm modal without deleting", async () => {
    render(<Sidebar {...baseProps()} />);
    await screen.findByText("Alpha");

    fireEvent.click(
      within(openMenuByRightClick("Alpha")).getByRole("menuitem", {
        name: "Delete",
      }),
    );

    const dialog = screen.getByRole("dialog");
    fireEvent.click(dialog);
    expect(screen.getByRole("dialog")).toBeTruthy();

    const backdrop = dialog.parentElement;
    if (!backdrop) throw new Error("confirm backdrop missing");
    fireEvent.click(backdrop);

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.deletePlaylist).not.toHaveBeenCalled();
  });

  it("deleting a playlist that is not the open tab does not redirect", async () => {
    const onTabChange = vi.fn();
    render(
      <Sidebar {...baseProps({ activeTab: "playlist_pl-1", onTabChange })} />,
    );
    await screen.findByText("Alpha");

    fireEvent.click(
      within(openMenuByRightClick("Beta")).getByRole("menuitem", {
        name: "Delete",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(mocks.deletePlaylist).toHaveBeenCalledWith("pl-2");
    });
    expect(onTabChange).not.toHaveBeenCalled();
  });
});
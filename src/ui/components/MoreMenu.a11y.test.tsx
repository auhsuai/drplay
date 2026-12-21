// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  within,
  cleanup,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { MoreMenu } from "./MoreMenu";
import en from "../../locales/en/translation.json";
import { makeTrack, makeDriveItem, menuEl, triggerEl, openTrigger } from "./testUtils";

const mocks = vi.hoisted(() => ({
  driveApi: {
    deleteFile: vi.fn(),
    moveFile: vi.fn(),
  },
  db: {
    files: { delete: vi.fn(), update: vi.fn() },
  },
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  getPlaylists: vi.fn(),
  addTrackToPlaylist: vi.fn(),
  emitPlayerUi: vi.fn(),
  pinItem: vi.fn(),
  unpinItem: vi.fn(),
  pinnedIds: new Set<string>(),
}));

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
    useTranslation: () => ({
      // Mirrors i18next for the call shapes the code uses: a string
      // second arg is a fallback, an object is interpolation options
      // (incl. `count`, which picks the _one/_other plural form).
      // A naive `(key, fallback) => ...` mock returns the options
      // OBJECT for plural keys, which React then tries to render.
      t: (key: string, options?: Record<string, unknown> | string) => {
        let template = resolveKey(key);
        if (
          template === undefined &&
          typeof options === "object" &&
          typeof options.count === "number"
        ) {
          template = resolveKey(
            `${key}_${options.count === 1 ? "one" : "other"}`,
          );
        }
        if (template === undefined) {
          return typeof options === "string" ? options : key;
        }
        if (typeof options !== "object") {
          return template;
        }
        return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
          const value = options[name];
          return typeof value === "string" || typeof value === "number"
            ? String(value)
            : "";
        });
      },
    }),
  };
});

vi.mock("../../utils/driveApi", () => mocks.driveApi);
vi.mock("../../db/db", () => ({ db: mocks.db }));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: mocks.showSuccessToast,
}));
// The Skip segments rows open the editor through the player-UI bus instead of
// a prop, so the spy is the assertion point for "which scope was requested".
vi.mock("../../player/playerUiBus", () => ({
  emitPlayerUi: mocks.emitPlayerUi,
  onPlayerUi: () => () => undefined,
}));
vi.mock("../../utils/playlists", () => ({
  getPlaylists: mocks.getPlaylists,
  addTrackToPlaylist: mocks.addTrackToPlaylist,
}));
// Pin UI is integration-tested against the real Dexie pin table in
// MoreMenu.pin.test.tsx; here the pin store is a simple in-memory set so the
// menu-row assertions stay synchronous and independent of liveQuery.
vi.mock("../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set(mocks.pinnedIds),
}));
vi.mock("../../utils/pins", () => ({
  pinItem: mocks.pinItem,
  unpinItem: mocks.unpinItem,
}));
vi.mock("../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: ({
    searchModesEnabled,
  }: {
    searchModesEnabled?: boolean;
  }) => (
    <div
      data-testid="move-picker-stub"
      data-search-modes-enabled={String(searchModesEnabled === true)}
    />
  ),
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pinnedIds.clear();
  mocks.pinItem.mockImplementation((id: string) => {
    mocks.pinnedIds.add(id);
    return Promise.resolve(true);
  });
  mocks.unpinItem.mockImplementation((id: string) => {
    mocks.pinnedIds.delete(id);
    return Promise.resolve(true);
  });
  mocks.getPlaylists.mockResolvedValue([]);
  mocks.driveApi.deleteFile.mockResolvedValue({
    id: "track-1",
    name: "My Song",
    mimeType: "audio/mpeg",
    trashed: true,
    isFolder: false,
    parentId: "parent-1",
  });
});

afterEach(() => {
  cleanup();
});

describe("MoreMenu WAI-ARIA roles + keyboard navigation (P2-08)", () => {
  function renderRecent(): void {
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
      />,
    );
  }

  function menuItems(): HTMLElement[] {
    return within(menuEl()).getAllByRole("menuitem");
  }

  function pressOnActive(key: string): void {
    fireEvent.keyDown(document.activeElement as HTMLElement, { key });
  }

  it("names the menu container and exposes items as buttons with role=menuitem", () => {
    renderRecent();
    openTrigger();
    expect(screen.getByRole("menu", { name: "More actions" })).toBe(menuEl());
    expect(
      within(menuEl())
        .getByRole("menuitem", { name: "Delete" })
        .getAttribute("type"),
    ).toBe("button");
  });

  it("focuses the first enabled menuitem when opened from the trigger", () => {
    renderRecent();
    openTrigger();
    expect(menuItems()[0]).toBe(document.activeElement);
    expect(document.activeElement?.textContent?.trim()).toBe("Delete");
  });

  it("focuses the first enabled menuitem when opened as an anchor context menu", () => {
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
        forceOpen
        anchorPoint={{ x: 40, y: 40 }}
      />,
    );
    expect(menuItems()[0]).toBe(document.activeElement);
  });

  it("keeps tabIndex=0 on the active item only (roving tabindex)", () => {
    renderRecent();
    openTrigger();
    const items = menuItems();
    expect(items[0]?.tabIndex).toBe(0);
    expect(items[1]?.tabIndex).toBe(-1);
    expect(items[2]?.tabIndex).toBe(-1);

    pressOnActive("ArrowDown");

    expect(items[0]?.tabIndex).toBe(-1);
    expect(items[1]?.tabIndex).toBe(0);
  });

  it("ArrowDown/ArrowUp wrap around the enabled items", () => {
    renderRecent();
    openTrigger();
    const items = menuItems();

    pressOnActive("ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    pressOnActive("ArrowDown");
    expect(document.activeElement).toBe(items[2]);
    pressOnActive("ArrowDown");
    expect(document.activeElement).toBe(items[3]); // Show file location
    pressOnActive("ArrowDown");
    expect(document.activeElement).toBe(items[4]); // Pin to top
    pressOnActive("ArrowDown");
    expect(document.activeElement).toBe(items[5]); // Add to playlist (last)
    pressOnActive("ArrowDown"); // last -> first
    expect(document.activeElement).toBe(items[0]);
    pressOnActive("ArrowUp"); // first -> last
    expect(document.activeElement).toBe(items[5]);
  });

  it("Home/End jump to the first/last enabled item", () => {
    renderRecent();
    openTrigger();
    const items = menuItems();

    pressOnActive("End");
    expect(document.activeElement).toBe(items[5]);
    pressOnActive("Home");
    expect(document.activeElement).toBe(items[0]);
  });

  it("roving skips disabled items (queue variant)", () => {
    render(
      <MoreMenu
        variant="queue"
        track={makeTrack()}
        disableRemoveFromQueue
        onRemoveFromQueue={() => {}}
        onRemoveFolderFromQueue={() => {}}
      />,
    );
    openTrigger();
    const items = menuItems();
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      "Download file",
      "Copy link",
      "Show file location",
      "Remove from Queue",
      "Remove Folder from Queue",
      "Add to playlist",
    ]);
    expect(items[3]?.tabIndex).toBe(-1);
    // P2-08-5: disable is now announced (aria-disabled) instead of the
    // native attribute, which would hide the item from keyboard/SR.
    expect(items[3]?.getAttribute("aria-disabled")).toBe("true");
    expect(items[3]?.hasAttribute("disabled")).toBe(false);

    pressOnActive("ArrowDown"); // -> Copy link
    pressOnActive("ArrowDown"); // -> Show file location
    pressOnActive("ArrowDown"); // skips the disabled entry -> Remove Folder
    expect(document.activeElement).toBe(items[4]);
  });

  it("ArrowDown/ArrowUp on the trigger open the menu and focus first/last item", () => {
    renderRecent();
    const trigger = triggerEl();

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(menuItems()[0]).toBe(document.activeElement);

    pressOnActive("Escape");
    expect(document.body.querySelector('[role="menu"]')).toBeNull();

    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    const items = menuItems();
    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it("Enter on the focused item activates it (native button)", async () => {
    const user = userEvent.setup();
    renderRecent();
    openTrigger();
    expect(document.activeElement).toBe(menuItems()[0]);

    await user.keyboard("{Enter}");

    expect(screen.getByText("Move to Trash?")).toBeTruthy();
  });

  it("Space on the focused item activates it (native button)", async () => {
    const user = userEvent.setup();
    renderRecent();
    openTrigger();
    pressOnActive("ArrowDown"); // Download file

    await user.keyboard(" ");

    // The dialog's name field is pre-filled with the track name.
    expect(screen.getByRole("textbox")).toHaveValue("My Song - Artist");
  });

  it("does not hijack arrow keys while typing in the playlists search input", () => {
    renderRecent();
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Add to playlist" }),
    );
    const input = screen.getByRole("textbox", { name: "Search…" });
    input.focus();

    fireEvent.keyDown(input, { key: "ArrowDown" });

    expect(document.activeElement).toBe(input);
  });
});

describe("MoreMenu close-path focus return + resize + Esc submenu (P2-08b)", () => {
  function renderRecent(): void {
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
      />,
    );
  }

  function menuItems(): HTMLElement[] {
    return within(menuEl()).getAllByRole("menuitem");
  }

  function toggleItem(): HTMLElement {
    return within(menuEl()).getByRole("menuitem", { name: "Add to playlist" });
  }

  function menuClosed(): boolean {
    return document.body.querySelector('[role="menu"]') === null;
  }

  it("returns focus to the trigger when Escape closes the menu (item handler)", () => {
    renderRecent();
    openTrigger();
    expect(document.activeElement).toBe(menuItems()[0]);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });

    expect(menuClosed()).toBe(true);
    expect(document.activeElement).toBe(triggerEl());
  });

  it("returns focus to the trigger when Escape is dispatched on document", () => {
    renderRecent();
    openTrigger();

    fireEvent.keyDown(document, { key: "Escape" });

    expect(menuClosed()).toBe(true);
    expect(document.activeElement).toBe(triggerEl());
  });

  it("returns focus to the trigger on an outside mousedown while focus sits in the dropdown", () => {
    renderRecent();
    openTrigger();
    expect(document.activeElement).toBe(menuItems()[0]);

    fireEvent.mouseDown(document.body);

    expect(menuClosed()).toBe(true);
    expect(document.activeElement).toBe(triggerEl());
  });

  it("does not steal focus on an outside mousedown when another control owns it", () => {
    renderRecent();
    openTrigger();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();

    fireEvent.mouseDown(outside);

    expect(menuClosed()).toBe(true);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("closes the menu on window resize (stale-rect policy)", () => {
    renderRecent();
    openTrigger();
    expect(menuClosed()).toBe(false);

    fireEvent(window, new Event("resize"));

    expect(menuClosed()).toBe(true);
  });

  it("Escape closes the playlists submenu first and returns focus to its toggle, then closes the menu", () => {
    renderRecent();
    openTrigger();
    const toggle = toggleItem();
    fireEvent.click(toggle);
    const input = screen.getByRole("textbox", { name: "Search…" });
    input.focus();

    fireEvent.keyDown(input, { key: "Escape" });

    expect(screen.queryByText("Playlists")).toBeNull();
    expect(menuClosed()).toBe(false);
    expect(document.activeElement).toBe(toggle);

    fireEvent.keyDown(toggle, { key: "Escape" });

    expect(menuClosed()).toBe(true);
    expect(document.activeElement).toBe(triggerEl());
  });

  it("does not return focus when the menu was opened as an anchor context menu", () => {
    const onClose = vi.fn();
    function AnchorHarness() {
      const [open, setOpen] = useState(true);
      return (
        <MoreMenu
          variant="recent"
          track={makeTrack()}
          driveItem={makeDriveItem()}
          token="tok"
          forceOpen={open}
          anchorPoint={{ x: 40, y: 40 }}
          onClose={() => {
            setOpen(false);
            onClose();
          }}
        />
      );
    }
    render(<AnchorHarness />);
    const first = menuItems()[0];
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first as HTMLElement, { key: "Escape" });

    expect(menuClosed()).toBe(true);
    expect(onClose).toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });

  it("marks the Add to playlist toggle as a menuitem exposing haspopup + expanded", () => {
    renderRecent();
    openTrigger();
    const toggle = toggleItem();
    expect(toggle.getAttribute("aria-haspopup")).toBe("menu");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

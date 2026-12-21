// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  screen,
  within } from "@testing-library/react";
import { afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi } from "vitest";
import en from "../../../locales/en/translation.json";
import { MENU_ITEM_BASE_CLASS } from "./constants";
import { MENU_IDS } from "../../../player/menuModel";
import {
  renderMenu,
  rootMenu,
  rows,
  itemLabels,
  rowByLabel,
  setupVideoMenuLayout,
  teardownVideoMenuLayout,
} from "./VideoMenu.testUtils";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
const nativeMenuMock = vi.hoisted(() => ({ showContextMenu: vi.fn() }));
vi.mock("../../../lib/nativeMenu", () => nativeMenuMock);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));


afterEach(() => {
  cleanup();
  invokeMock.mockReset();
  nativeMenuMock.showContextMenu.mockReset();
});

/**
 * jsdom implements no scrollIntoView (it exists in every real browser). The menu
 * calls it to centre the playing track in the queue box, so give it a no-op
 * unless a test replaces it with a spy.
 */
beforeEach(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: () => {},
  });
});

beforeAll(setupVideoMenuLayout);
afterAll(teardownVideoMenuLayout);

describe("VideoMenu rendering (DrPlay design system)", () => {
  it("portals a role=menu with the DrPlay panel styling and no trigger button", () => {
    const { container } = renderMenu();

    const menu = rootMenu();
    expect(menu.className).toContain("bg-white");
    expect(menu.className).toContain("dark:bg-[#2a2b2f]");
    expect(menu.className).toContain("rounded-xl");
    expect(menu.className).toContain("w-60");
    // The trigger belongs to the video bar; the menu renders no trigger of its
    // own (MoreMenu's own trigger would add a second ? button here).
    expect(container.querySelector("button")).toBeNull();
    expect(document.body.querySelector(".lucide-ellipsis")).toBeNull();
    expect(
      document.body.querySelector('[aria-label="common.more_actions"]'),
    ).toBeNull();
  });

  it("renders every entry with its label and marks separators", () => {
    renderMenu();

    const menu = rootMenu();
    expect(itemLabels(menu)).toEqual(["Play", "Mute", "Crop", "Audio"]);
    expect(within(menu).getAllByRole("separator")).toHaveLength(1);
  });

  it("renders a checked state as a checkmark icon, not just a data attribute", () => {
    renderMenu();

    const menu = rootMenu();
    // Checked rows show the checkmark in the leading slot (the native menu's
    // check column) AND announce it, so the state is not colour/icon-only.
    const mute = rowByLabel(menu, /Mute/);
    expect(mute.querySelector(".lucide-check")).not.toBeNull();
    expect(mute).toHaveAttribute("aria-checked", "true");
    // A row with no `checked` value is not checkable at all: plain role, no
    // aria-checked (the attribute is only valid on menuitemcheckbox).
    const play = rowByLabel(menu, /Play/);
    expect(play.querySelector(".lucide-check")).toBeNull();
    expect(play).not.toHaveAttribute("aria-checked");
  });

  it("maps ids and prefixes to distinct DrPlay icons with a sane default", () => {
    renderMenu();

    const menu = rootMenu();
    const iconOf = (name: RegExp) =>
      rowByLabel(menu, name).querySelector("svg")?.getAttribute("class");
    // Mute is checked in the fixture, so its leading slot is the checkmark;
    // Play (a PLAYER_* command id) and Audio (a section id) are not.
    expect(iconOf(/Play/)).toContain("lucide-play");
    expect(iconOf(/Audio/)).toContain("lucide-volume-2");
  });

  it("gives the PiP row its own glyph, not the default circle", () => {
    // The row's id is the MENU-owned `menu:pip`, not the PLAYER_PIP_TOGGLE
    // command id: mapping only the command left this row on the default
    // `Circle`, which reads as an empty bullet next to real icons.
    renderMenu({
      entries: [
        { kind: "item", id: MENU_IDS.pip, label: "Picture in Picture" },
      ],
    });

    const icon = rowByLabel(rootMenu(), /Picture in Picture/).querySelector(
      "svg",
    );
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("class")).toContain(
      "lucide-picture-in-picture-2",
    );
    expect(icon?.getAttribute("class")).not.toContain("lucide-circle");
  });

  it("falls back to a default icon for an id the map does not know", () => {
    renderMenu({
      entries: [{ kind: "item", id: "menu:brand-new", label: "Brand new" }],
    });

    const icon = rowByLabel(rootMenu(), /Brand new/).querySelector("svg");
    // The default keeps the leading slot occupied (never a blank row).
    expect(icon).not.toBeNull();
  });

  it("renders a disabled entry as aria-disabled and never activates it", () => {
    const { props } = renderMenu();

    const crop = rowByLabel(rootMenu(), /Crop/);
    expect(crop).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(crop);

    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it("never calls the native menu or any Tauri invoke", () => {
    const { props } = renderMenu();

    fireEvent.click(rowByLabel(rootMenu(), /Play/));
    fireEvent.contextMenu(rootMenu());

    expect(nativeMenuMock.showContextMenu).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(props.onSelect).toHaveBeenCalledWith("PLAYER_PLAY_PAUSE");
  });
});

describe("VideoMenu row density (compact, video menu only)", () => {
  it("uses a tighter vertical rhythm than the shared menu row", () => {
    renderMenu();

    for (const row of rows(rootMenu())) {
      expect(row.className).toContain("py-1.5");
      expect(row.className).not.toContain("py-2");
      expect(row.className).toContain("mb-0.5");
    }
  });

  it("leaves the shared row class alone, so no other menu restyles", () => {
    renderMenu();

    // MENU_ITEM_BASE_CLASS still backs every OTHER menu (queue, playlist,
    // sidebar, player bar, recent) � it must keep its own rhythm.
    expect(MENU_ITEM_BASE_CLASS).toContain("py-2");
    expect(MENU_ITEM_BASE_CLASS).not.toContain("py-1.5");
  });

  it("keeps the compact row visually identical otherwise (theme, radius, hover)", () => {
    renderMenu();

    const row = rowByLabel(rootMenu(), /Play/);
    for (const token of [
      "rounded-md",
      "text-gray-700",
      "dark:text-gray-200",
      "hover:bg-gray-50",
      "dark:hover:bg-[#33343a]",
      "px-3",
      "text-sm",
      "gap-2",
    ]) {
      expect(MENU_ITEM_BASE_CLASS).toContain(token);
      expect(row.className).toContain(token);
    }
  });
});

describe("VideoMenu i18n label", () => {
  it("names the menu for assistive tech through the i18n key", () => {
    // The stub returns the key, which proves the lookup goes through
    // react-i18next with the locale key (and not a hard-coded string).
    renderMenu();

    expect(screen.getByRole("menu", { name: "player.menu.video_menu" })).toBe(
      rootMenu(),
    );
    expect(en.player.menu.video_menu).toBeTruthy();
  });
});

import { render } from "@testing-library/react";
import { vi } from "vitest";
import type { NativeMenuEntry } from "../../../lib/nativeMenu";
import { VideoMenu } from "./VideoMenu";

export function stubPointer(hover: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: hover,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
}

export const RECT: DOMRect = {
  top: 700,
  right: 1280,
  bottom: 740,
  left: 1240,
  x: 1240,
  y: 700,
  width: 40,
  height: 40,
  toJSON: () => ({}),
};

export const ENTRIES: NativeMenuEntry[] = [
  { kind: "item", id: "PLAYER_PLAY_PAUSE", label: "Play" },
  { kind: "item", id: "PLAYER_MUTE", label: "Mute", checked: true },
  {
    kind: "item",
    id: "menu:crop",
    label: "Crop",
    enabled: false,
    children: [
      { kind: "item", id: "menu:crop:none", label: "None", checked: true },
      { kind: "item", id: "menu:crop:16/9", label: "16:9" },
    ],
  },
  { kind: "separator" },
  {
    kind: "item",
    id: "menu:audio",
    label: "Audio",
    children: [
      { kind: "item", id: "menu:audio:no", label: "No audio" },
      { kind: "item", id: "menu:audio:1", label: "Commentary" },
    ],
  },
];

export function renderMenu(over: Partial<Parameters<typeof VideoMenu>[0]> = {}) {
  const props = {
    isOpen: true,
    entries: ENTRIES,
    anchorPoint: { x: 100, y: 100 } as { x: number; y: number } | null,
    buttonRect: null,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    ...over,
  };
  return { props, ...render(<VideoMenu {...props} />) };
}

export function rootMenu(): HTMLElement {
  const menus = document.body.querySelectorAll<HTMLElement>('[role="menu"]');
  const root = Array.from(menus).find((m) => m.dataset.submenu !== "true");
  if (!root) throw new Error("video menu not rendered");
  return root;
}

/**
 * Every row of a panel. Checkable rows are `menuitemcheckbox` (APG: aria-checked
 * is only valid there), so both roles are collected � the same selector the
 * shared roving-focus helper uses.
 */
export function rows(menu: HTMLElement): HTMLElement[] {
  return Array.from(
    menu.querySelectorAll<HTMLElement>(
      '[role="menuitem"],[role="menuitemcheckbox"]',
    ),
  );
}

export function itemLabels(menu: HTMLElement): string[] {
  return rows(menu).map((el) => el.textContent?.trim() ?? "");
}

export function rowByLabel(menu: HTMLElement, name: RegExp): HTMLElement {
  const found = rows(menu).find((el) => name.test(el.textContent ?? ""));
  if (!found) throw new Error(`no row matching ${String(name)}`);
  return found;
}

/**
 * The `relative` wrapper that holds a parent row TOGETHER WITH its flyout � the
 * hover boundary. React builds onMouseEnter/onMouseLeave from mouseover/mouseout
 * (a raw `mouseenter` event never reaches the handler), so the tests drive the
 * bubbling pair instead.
 */
export function hoverArea(row: HTMLElement): HTMLElement {
  const wrapper = row.parentElement;
  if (!wrapper) throw new Error("row is not wrapped");
  return wrapper;
}

export function flyouts(): HTMLElement[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      '[role="menu"][data-submenu="true"]',
    ),
  );
}

/** A three-level tree (audio > audio track > tracks) plus a sibling parent. */
export const NESTED_ENTRIES: NativeMenuEntry[] = [
  {
    kind: "item",
    id: "menu:audio",
    label: "Audio",
    children: [
      {
        kind: "item",
        id: "menu:audio:track",
        label: "Audio track",
        children: [
          { kind: "item", id: "menu:audio:track:1", label: "Track one" },
          { kind: "item", id: "menu:audio:track:2", label: "Track two" },
        ],
      },
      { kind: "item", id: "menu:audio:delay", label: "Delay" },
    ],
  },
  {
    kind: "item",
    id: "menu:video",
    label: "Video",
    children: [{ kind: "item", id: "menu:video:track", label: "Video track" }],
  },
];

export const PANEL_W = 240;
export const PANEL_H = 200;

export function setupVideoMenuLayout(): void {
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get(this: HTMLElement) {
      return this.parentElement;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get: () => PANEL_H,
  });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get: () => PANEL_W,
  });
}

export function teardownVideoMenuLayout(): void {
  for (const prop of ["offsetParent", "offsetHeight", "offsetWidth"]) {
    Reflect.deleteProperty(HTMLElement.prototype, prop);
  }
}

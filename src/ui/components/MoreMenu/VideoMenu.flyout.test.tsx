// @vitest-environment jsdom
import {
  cleanup,
  fireEvent } from "@testing-library/react";
import { afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi } from "vitest";
import {
  stubPointer,
  RECT,
  renderMenu,
  rootMenu,
  rowByLabel,
  hoverArea,
  flyouts,
  NESTED_ENTRIES,
  setupVideoMenuLayout,
  teardownVideoMenuLayout,
  PANEL_H,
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


describe("VideoMenu flyout is placed against the viewport, not just the row", () => {
  const VW = 1280;
  const VH = 800;
  const MARGIN = 8;
  const GAP = 12;

  const originalVw = window.innerWidth;
  const originalVh = window.innerHeight;

  afterAll(() => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: originalVw,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: originalVh,
    });
  });

  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: VW,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: VH,
    });
  });

  /** Put the parent row's wrapper at a known viewport rect, then open its flyout. */
  function rowRect(box: { top: number; left: number; right: number }): DOMRect {
    return {
      top: box.top,
      bottom: box.top + 34,
      left: box.left,
      right: box.right,
      width: box.right - box.left,
      height: 34,
      x: box.left,
      y: box.top,
      toJSON: () => ({}),
    };
  }

  function openAt(rect: { top: number; right: number }): HTMLElement {
    renderMenu({ entries: NESTED_ENTRIES });
    const row = rowByLabel(rootMenu(), /Audio/);
    hoverArea(row).getBoundingClientRect = () => rowRect({ ...rect, left: 0 });
    fireEvent.click(row);
    return flyouts()[0] as HTMLElement;
  }

  it("sits beside its row when there is room on both sides", () => {
    const flyout = openAt({ top: 300, right: 400 });

    // No vertical shift: the panel's top tracks the row's top.
    expect(flyout.style.top).toBe("0px");
    expect(flyout.style.left).toBe(`calc(100% + ${String(GAP)}px)`);
    expect(flyout.style.right).toBe("auto");
  });

  it("slides UP so a row near the BOTTOM edge stays fully on screen", () => {
    const flyout = openAt({ top: VH - 40, right: 400 });

    // The panel would end at 800 + 200; it is pulled up until its bottom clears
    // the margin: top = 800 - 200 - 8 = 592, i.e. 168px above the row.
    const shift = Number.parseFloat(flyout.style.top);
    expect(shift).toBe(-(VH - 40 - (VH - PANEL_H - MARGIN)));
    expect(VH - 40 + shift + PANEL_H).toBeLessThanOrEqual(VH - MARGIN);
  });

  it("slides DOWN so a row at the TOP edge stays fully on screen", () => {
    const flyout = openAt({ top: 0, right: 400 });

    expect(flyout.style.top).toBe(`${String(MARGIN)}px`);
    expect(0 + Number.parseFloat(flyout.style.top)).toBeGreaterThanOrEqual(0);
  });

  it("keeps a TALL panel inside a short viewport", () => {
    // The queue flyout is ~280px; opening from a row near the bottom of a
    // 1080p window still has to fit.
    const flyout = openAt({ top: 900, right: 400 });
    const shift = Number.parseFloat(flyout.style.top);
    expect(900 + shift + PANEL_H).toBeLessThanOrEqual(VH - MARGIN);
  });

  it("flips to the LEFT when the right side has no room", () => {
    const flyout = openAt({ top: 300, right: VW - 10 });

    expect(flyout.style.right).toBe(`calc(100% + ${String(GAP)}px)`);
    expect(flyout.style.left).toBe("auto");
  });

  it("stays on the right while there is still room for the whole panel", () => {
    // 500 + 12 + 240 + 8 = 760 <= 1280.
    const flyout = openAt({ top: 300, right: 500 });

    expect(flyout.style.left).toBe(`calc(100% + ${String(GAP)}px)`);
    expect(flyout.style.right).toBe("auto");
  });

  it("keeps cascading LEFT once the first flyout went left", () => {
    // The bug: level 2 measured on its own, saw room on the right (it now sits
    // at the far LEFT of the screen) and flipped back � zig-zagging and landing
    // on top of the root panel. The cascade direction is inherited instead.
    renderMenu({ entries: NESTED_ENTRIES });

    const root = rootMenu();
    const audio = rowByLabel(root, /Audio/);
    // Flush against the right edge: no room on the right, so level 1 goes left.
    hoverArea(audio).getBoundingClientRect = () =>
      rowRect({ top: 300, left: 740, right: 1274 });
    fireEvent.click(audio);

    const level1 = flyouts()[0] as HTMLElement;
    expect(level1.style.right).toBe(`calc(100% + ${String(GAP)}px)`);

    // Its child now sits around x=470, where the right side looks wide open �
    // it must not take the bait.
    const childRow = rowByLabel(level1, /Audio track/);
    hoverArea(childRow).getBoundingClientRect = () =>
      rowRect({ top: 340, left: 240, right: 474 });
    fireEvent.click(childRow);

    const level2 = flyouts()[1] as HTMLElement;
    expect(level2).toBeDefined();
    expect(level2.style.right).toBe(`calc(100% + ${String(GAP)}px)`);
    expect(level2.style.left).toBe("auto");
  });

  it("cascades RIGHT the same way when the first flyout had room", () => {
    renderMenu({ entries: NESTED_ENTRIES });

    const audio = rowByLabel(rootMenu(), /Audio/);
    hoverArea(audio).getBoundingClientRect = () =>
      rowRect({ top: 300, left: 100, right: 400 });
    fireEvent.click(audio);
    expect((flyouts()[0] as HTMLElement).style.left).toBe(
      `calc(100% + ${String(GAP)}px)`,
    );

    const childRow = rowByLabel(flyouts()[0] as HTMLElement, /Audio track/);
    hoverArea(childRow).getBoundingClientRect = () =>
      rowRect({ top: 340, left: 412, right: 646 });
    fireEvent.click(childRow);

    const level2 = flyouts()[1] as HTMLElement;
    expect(level2.style.left).toBe(`calc(100% + ${String(GAP)}px)`);
    expect(level2.style.right).toBe("auto");
  });

  it("flips to the left even when the row is also near the top", () => {
    const flyout = openAt({ top: 0, right: VW - 5 });

    expect(flyout.style.right).toBe(`calc(100% + ${String(GAP)}px)`);
    expect(flyout.style.top).toBe(`${String(MARGIN)}px`);
  });

  it("does not shift when the pointer travels from the row into its own flyout", () => {
    stubPointer(true);
    try {
      renderMenu({ entries: NESTED_ENTRIES });
      const row = rowByLabel(rootMenu(), /Audio/);
      const wrapper = hoverArea(row);
      wrapper.getBoundingClientRect = () => ({
        top: 300,
        bottom: 334,
        left: 0,
        right: 400,
        width: 400,
        height: 34,
        x: 0,
        y: 300,
        toJSON: () => ({}),
      });
      fireEvent.mouseOver(wrapper);
      const flyout = flyouts()[0] as HTMLElement;
      const before = { top: flyout.style.top, left: flyout.style.left };

      fireEvent.mouseOut(row, { relatedTarget: flyout });
      fireEvent.mouseOver(flyout);
      // Leaving the row for its own flyout is not a close, and nothing about the
      // layout changed, so the placement must be byte-identical.
      expect(flyouts()).toHaveLength(1);
      expect({ top: flyout.style.top, left: flyout.style.left }).toEqual(
        before,
      );
    } finally {
      Reflect.deleteProperty(window, "matchMedia");
    }
  });

  it("re-places a flyout when a different parent opens", () => {
    stubPointer(true);
    try {
      renderMenu({ entries: NESTED_ENTRIES });
      const root = rootMenu();
      const audio = hoverArea(rowByLabel(root, /Audio/));
      const video = hoverArea(rowByLabel(root, /^Video$/));
      video.getBoundingClientRect = () => ({
        top: VH - 40,
        bottom: VH - 6,
        left: 0,
        right: VW - 10,
        width: VW,
        height: 34,
        x: 0,
        y: VH - 40,
        toJSON: () => ({}),
      });

      fireEvent.mouseOver(audio);
      expect(flyouts()[0]?.style.top).toBe(`${String(MARGIN)}px`);

      fireEvent.mouseOver(video);
      const swapped = flyouts()[0] as HTMLElement;
      expect(swapped.getAttribute("aria-label")).toBe("Video");
      expect(Number.parseFloat(swapped.style.top)).toBeLessThan(0);
      expect(swapped.style.right).toBe(`calc(100% + ${String(GAP)}px)`);
    } finally {
      Reflect.deleteProperty(window, "matchMedia");
    }
  });
});

describe("VideoMenu positioning", () => {
  const originalVw = window.innerWidth;
  const originalVh = window.innerHeight;

  function setViewport(vw: number, vh: number): void {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: vw,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: vh,
    });
  }

  afterEach(() => {
    setViewport(originalVw, originalVh);
  });

  it("a point anchor positions at the pointer", () => {
    setViewport(1280, 800);
    renderMenu({ anchorPoint: { x: 100, y: 100 } });

    const menu = rootMenu();
    expect(menu.style.left).toBe("100px");
    expect(menu.style.top).toBe("100px");
  });

  it("a button anchor positions against the trigger rect", () => {
    setViewport(1280, 800);
    renderMenu({ anchorPoint: null, buttonRect: RECT });

    const menu = rootMenu();
    // Right-aligned to the trigger (which touches the right edge here) and
    // opened upwards, 8px above it � the bar's More button lives at the bottom.
    expect(menu.style.right).toBe("0px");
    expect(menu.style.bottom).toBe("108px");
  });

  it("a submenu from that right-edge button opens LEFT � there is no room right", () => {
    setViewport(1280, 800);
    renderMenu({ anchorPoint: null, buttonRect: RECT });

    // Tie the two halves together: read where the panel actually landed, then
    // feed the row the geometry it really has there. The panel is flush against
    // the right edge (right: 0), so its rows have zero clearance on the right
    // and the submenu cascades LEFT � which is the native Windows/macOS rule
    // and the wanted behaviour. The panel itself must NOT move to make room:
    // it stays anchored to the button that opened it.
    const panelRight = 1280 - Number.parseFloat(rootMenu().style.right);
    const row = rowByLabel(rootMenu(), /Audio/);
    hoverArea(row).getBoundingClientRect = () => ({
      top: 300,
      bottom: 334,
      left: panelRight - 300,
      right: panelRight - 6, // the panel's own right padding
      width: 300,
      height: 34,
      x: panelRight - 300,
      y: 300,
      toJSON: () => ({}),
    });

    fireEvent.click(row);

    const flyout = flyouts()[0] as HTMLElement;
    expect(flyout.style.right).toBe("calc(100% + 12px)");
    expect(flyout.style.left).toBe("auto");
    // The panel never shifted to make room for the submenu.
    expect(rootMenu().style.right).toBe("0px");
  });

  it("clamps inside a small viewport instead of spilling off-screen", () => {
    setViewport(360, 640);
    renderMenu({ anchorPoint: { x: 350, y: 630 } });

    const menu = rootMenu();
    // The 240px panel is wider than the space right of the pointer, so the
    // shared positioning utility shifts it back inside instead of clipping.
    expect(menu.style.right).toBe("10px");
    expect(menu.style.left).toBe("");
    expect(menu.style.bottom).toBe("10px");
    expect(menu.style.top).toBe("");
  });

  it("clamps at the opposite corner too (pointer near the left/top edge)", () => {
    setViewport(300, 200);
    renderMenu({ anchorPoint: { x: 0, y: 0 } });

    const menu = rootMenu();
    expect(menu.style.left).toBe("0px");
    expect(menu.style.top).toBe("0px");
  });
});

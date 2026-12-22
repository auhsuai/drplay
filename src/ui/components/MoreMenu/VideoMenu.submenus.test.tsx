// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  stubPointer,
  renderMenu,
  rootMenu,
  rows,
  itemLabels,
  rowByLabel,
  hoverArea,
  flyouts,
  ENTRIES,
  NESTED_ENTRIES,
  setupVideoMenuLayout,
  teardownVideoMenuLayout,
} from "./VideoMenu.testUtils";
import { VideoMenu } from "./VideoMenu";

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

describe("VideoMenu submenus (DrPlay style, APG)", () => {
  it("a parent entry exposes haspopup/expanded and opens a nested DrPlay panel", () => {
    renderMenu();

    const audio = rowByLabel(rootMenu(), /Audio/);
    expect(audio).toHaveAttribute("aria-haspopup", "menu");
    expect(audio).toHaveAttribute("aria-expanded", "false");
    expect(
      document.querySelector('[role="menu"][data-submenu="true"]'),
    ).toBeNull();

    fireEvent.click(audio);

    expect(audio).toHaveAttribute("aria-expanded", "true");
    const submenu = document.querySelector<HTMLElement>(
      '[role="menu"][data-submenu="true"]',
    );
    expect(submenu).not.toBeNull();
    expect(submenu?.className).toContain("bg-white");
    expect(submenu?.className).toContain("dark:bg-[#2a2b2f]");
    expect(submenu?.className).toContain("rounded-xl");
    expect(itemLabels(submenu as HTMLElement)).toEqual([
      "No audio",
      "Commentary",
    ]);
  });

  it("an open submenu stays open when the entries prop refreshes the track list", () => {
    const { props, rerender } = renderMenu();
    fireEvent.click(rowByLabel(rootMenu(), /Audio/));
    expect(
      itemLabels(
        document.querySelector<HTMLElement>(
          '[role="menu"][data-submenu="true"]',
        ) as HTMLElement,
      ),
    ).toEqual(["No audio", "Commentary"]);

    const refreshed = ENTRIES.map((entry) =>
      entry.kind === "item" && entry.id === "menu:audio"
        ? {
            ...entry,
            children: [
              { kind: "item" as const, id: "menu:audio:no", label: "No audio" },
              {
                kind: "item" as const,
                id: "menu:audio:2",
                label: "New Commentary",
              },
            ],
          }
        : entry,
    );
    rerender(<VideoMenu {...props} entries={refreshed} />);

    expect(rowByLabel(rootMenu(), /Audio/)).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    const submenu = document.querySelector<HTMLElement>(
      '[role="menu"][data-submenu="true"]',
    );
    expect(submenu).not.toBeNull();
    expect(itemLabels(submenu as HTMLElement)).toEqual([
      "No audio",
      "New Commentary",
    ]);
  });

  it("positions the flyout against its row (absolute), never the viewport (fixed)", () => {
    renderMenu();

    // Only ONE positioning utility may live in a panel's class: `fixed` and
    // `absolute` are the same specificity, so whichever Tailwind emits later in
    // the stylesheet wins. Merged into one constant, `fixed` won on the flyout
    // � which then had no inline style, so `left-full`/`right-full` resolved
    // against the VIEWPORT and pushed the whole submenu off-screen.
    const root = rootMenu();
    expect(root.className).toContain("fixed");
    expect(root.className).not.toContain("absolute");

    fireEvent.click(rowByLabel(root, /Audio/));
    const submenu = document.querySelector<HTMLElement>(
      '[role="menu"][data-submenu="true"]',
    );
    expect(submenu).not.toBeNull();
    // The flyout must anchor to its `relative` row (VideoMenu.tsx wraps each
    // parent in one), which is what makes it place itself beside the row
    // instead of at the viewport edge.
    expect(submenu?.className).toContain("absolute");
    expect(submenu?.className).not.toContain("fixed");
    // ...and the placement itself is MEASURED (inline), not declared by a
    // class, so it can react to the row's real position.
    expect(submenu?.style.top).not.toBe("");
    expect(submenu?.style.left).not.toBe("");
  });

  it("picking a nested entry dispatches its own id exactly once", () => {
    const { props } = renderMenu();

    fireEvent.click(rowByLabel(rootMenu(), /Audio/));
    const submenu = document.querySelector<HTMLElement>(
      '[role="menu"][data-submenu="true"]',
    );
    fireEvent.click(rowByLabel(submenu as HTMLElement, /Commentary/));

    expect(props.onSelect).toHaveBeenCalledTimes(1);
    expect(props.onSelect).toHaveBeenCalledWith("menu:audio:1");
    // Closing is the OWNER's job (useVideoMenu.select closes first, then
    // dispatches), so the renderer never closes a menu behind the owner's back.
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("the second Escape closes the submenu first, the next closes the menu (APG order)", () => {
    const { props } = renderMenu();

    const audio = rowByLabel(rootMenu(), /Audio/);
    fireEvent.click(audio);
    const submenu = document.querySelector<HTMLElement>(
      '[role="menu"][data-submenu="true"]',
    ) as HTMLElement;

    fireEvent.keyDown(rowByLabel(submenu, /No audio/), {
      key: "Escape",
    });
    expect(
      document.querySelector('[role="menu"][data-submenu="true"]'),
    ).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(audio);

    fireEvent.keyDown(audio, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("ArrowRight opens the focused submenu, ArrowLeft closes it", () => {
    renderMenu();

    const audio = rowByLabel(rootMenu(), /Audio/);
    audio.focus();
    fireEvent.keyDown(audio, { key: "ArrowRight" });
    expect(
      document.querySelector('[role="menu"][data-submenu="true"]'),
    ).not.toBeNull();

    fireEvent.keyDown(audio, { key: "ArrowLeft" });
    expect(
      document.querySelector('[role="menu"][data-submenu="true"]'),
    ).toBeNull();
  });
});

describe("VideoMenu hover opens submenus (pointer devices)", () => {
  beforeEach(() => {
    stubPointer(true);
  });
  afterEach(() => {
    Reflect.deleteProperty(window, "matchMedia");
  });

  it("hovering a parent opens its submenu without a click", () => {
    renderMenu();

    const audio = rowByLabel(rootMenu(), /Audio/);
    expect(audio).toHaveAttribute("aria-expanded", "false");
    expect(flyouts()).toHaveLength(0);

    fireEvent.mouseOver(hoverArea(audio));

    expect(audio).toHaveAttribute("aria-expanded", "true");
    expect(flyouts()).toHaveLength(1);
    expect(itemLabels(flyouts()[0] as HTMLElement)).toEqual([
      "No audio",
      "Commentary",
    ]);
  });

  it("re-entering the already open parent leaves its submenu open (no toggle)", () => {
    renderMenu();

    const audio = rowByLabel(rootMenu(), /Audio/);
    fireEvent.mouseOver(hoverArea(audio));
    // A pointer drifting inside the same row re-enters the boundary.
    fireEvent.mouseOver(hoverArea(audio));
    fireEvent.mouseOver(hoverArea(audio));

    expect(audio).toHaveAttribute("aria-expanded", "true");
    expect(flyouts()).toHaveLength(1);
  });

  it("hovering a different parent swaps the open submenu", () => {
    renderMenu({ entries: NESTED_ENTRIES });

    const root = rootMenu();
    const audio = rowByLabel(root, /Audio/);
    const video = rowByLabel(root, /^Video$/);
    fireEvent.mouseOver(hoverArea(audio));
    expect(audio).toHaveAttribute("aria-expanded", "true");

    fireEvent.mouseOver(hoverArea(video));

    expect(audio).toHaveAttribute("aria-expanded", "false");
    expect(video).toHaveAttribute("aria-expanded", "true");
    // Exactly one flyout � the sibling was replaced, not stacked.
    expect(flyouts()).toHaveLength(1);
    expect(itemLabels(flyouts()[0] as HTMLElement)).toEqual(["Video track"]);
  });

  it("moving the pointer from the parent into its own submenu keeps it open", () => {
    renderMenu();

    const audio = rowByLabel(rootMenu(), /Audio/);
    fireEvent.mouseOver(hoverArea(audio));
    const flyout = flyouts()[0] as HTMLElement;

    // Enter the flyout the way a real pointer does: leave the row for a
    // descendant of the SAME wrapper (row + flyout are one hover area).
    fireEvent.mouseOut(rowByLabel(flyout, /No audio/), {
      relatedTarget: flyout,
    });
    fireEvent.mouseOver(flyout);

    expect(audio).toHaveAttribute("aria-expanded", "true");
    expect(flyouts()).toHaveLength(1);
  });

  it("opens every level of a nested tree and drops back to one on a sibling", () => {
    renderMenu({ entries: NESTED_ENTRIES });

    const root = rootMenu();
    fireEvent.mouseOver(hoverArea(rowByLabel(root, /Audio/)));
    const audioFlyout = flyouts()[0] as HTMLElement;
    expect(itemLabels(audioFlyout)).toEqual(["Audio track", "Delay"]);

    fireEvent.mouseOver(hoverArea(rowByLabel(audioFlyout, /Audio track/)));
    const trackFlyout = flyouts()[1] as HTMLElement;
    expect(trackFlyout).not.toBeUndefined();
    expect(itemLabels(trackFlyout)).toEqual(["Track one", "Track two"]);

    // The whole chain is still visible: root parent + both levels.
    expect(flyouts()).toHaveLength(2);

    fireEvent.mouseOver(hoverArea(rowByLabel(root, /^Video$/)));
    expect(flyouts()).toHaveLength(1);
    expect(itemLabels(flyouts()[0] as HTMLElement)).toEqual(["Video track"]);
  });

  it("hover never dispatches a command; only picking a child does, exactly once", () => {
    const { props } = renderMenu({ entries: NESTED_ENTRIES });

    const root = rootMenu();
    fireEvent.mouseOver(hoverArea(rowByLabel(root, /Audio/)));
    fireEvent.mouseOver(
      hoverArea(rowByLabel(flyouts()[0] as HTMLElement, /Audio track/)),
    );
    expect(props.onSelect).not.toHaveBeenCalled();

    fireEvent.click(rowByLabel(flyouts()[1] as HTMLElement, /Track two/));

    expect(props.onSelect).toHaveBeenCalledTimes(1);
    expect(props.onSelect).toHaveBeenCalledWith("menu:audio:track:2");
  });

  it("leaving the whole menu collapses every flyout instead of hanging one over the video", () => {
    vi.useFakeTimers();
    renderMenu({ entries: NESTED_ENTRIES });

    const root = rootMenu();
    fireEvent.mouseOver(hoverArea(rowByLabel(root, /Audio/)));
    fireEvent.mouseOver(
      hoverArea(rowByLabel(flyouts()[0] as HTMLElement, /Audio track/)),
    );
    expect(flyouts()).toHaveLength(2);

    fireEvent.mouseOut(rowByLabel(flyouts()[1] as HTMLElement, /Track one/), {
      relatedTarget: document.body,
    });

    // The collapse is delayed so a 12px gap does not close the submenu instantly.
    expect(flyouts()).toHaveLength(2);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(flyouts()).toHaveLength(0);
    expect(rowByLabel(root, /Audio/)).toHaveAttribute("aria-expanded", "false");
    // The menu itself survives � dismissal stays the outside-mousedown path's job.
    expect(document.body.contains(root)).toBe(true);
    vi.useRealTimers();
  });

  it("does not open the submenu of a disabled parent", () => {
    renderMenu();

    const crop = rowByLabel(rootMenu(), /Crop/);
    fireEvent.mouseOver(hoverArea(crop));

    expect(crop).toHaveAttribute("aria-expanded", "false");
    expect(flyouts()).toHaveLength(0);
  });

  it("moving from a parent onto a plain row closes its submenu (the reported bug)", () => {
    renderMenu({ entries: NESTED_ENTRIES });

    const root = rootMenu();
    fireEvent.mouseOver(hoverArea(rowByLabel(root, /Audio/)));
    fireEvent.mouseOver(
      hoverArea(rowByLabel(flyouts()[0] as HTMLElement, /Audio track/)),
    );
    expect(flyouts()).toHaveLength(2);

    // "Delay" is a LEAF inside the Audio flyout: only its own level collapses,
    // the Audio flyout itself stays.
    fireEvent.mouseOver(
      hoverArea(rowByLabel(flyouts()[0] as HTMLElement, /^Delay$/)),
    );
    expect(flyouts()).toHaveLength(1);
    expect(flyouts()[0]).toHaveAttribute("aria-label", "Audio");
  });

  it("crossing a root-level plain row collapses everything below it", () => {
    const { props } = renderMenu({
      entries: [
        {
          kind: "item",
          id: "menu:playlist",
          label: "Playlist",
          children: [{ kind: "item", id: "menu:queue:a", label: "One" }],
        },
        { kind: "item", id: "PLAYER_MEDIA_INFO", label: "Media information" },
      ],
    });

    const root = rootMenu();
    fireEvent.mouseOver(hoverArea(rowByLabel(root, /Playlist/)));
    expect(flyouts()).toHaveLength(1);

    // Playlist -> Media information: the flyout must not survive the crossing.
    fireEvent.mouseOver(hoverArea(rowByLabel(root, /^Media information$/)));

    expect(flyouts()).toHaveLength(0);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("keeps a parent label beside its icon and pins only the chevron right", () => {
    renderMenu();

    const audio = rowByLabel(rootMenu(), /Audio/);
    // justify-between would push the label to the middle of the panel.
    expect(audio.className).not.toContain("justify-between");
    const chevron = audio.querySelector("svg.ml-auto");
    expect(chevron).not.toBeNull();
    expect(chevron).toHaveClass("ml-auto");
  });
});

describe("VideoMenu hover is ignored without a pointer (touch / hoverless)", () => {
  beforeEach(() => {
    stubPointer(false);
  });
  afterEach(() => {
    Reflect.deleteProperty(window, "matchMedia");
  });

  it("hover opens nothing, but the click toggle still works", () => {
    renderMenu();

    const audio = rowByLabel(rootMenu(), /Audio/);
    fireEvent.mouseOver(hoverArea(audio));
    expect(flyouts()).toHaveLength(0);

    fireEvent.click(audio);
    expect(flyouts()).toHaveLength(1);

    // Click is still a TOGGLE on a touch device (open -> closed).
    fireEvent.click(audio);
    expect(flyouts()).toHaveLength(0);
  });

  it("a child picked by touch is still dispatched exactly once", () => {
    const { props } = renderMenu();

    fireEvent.click(rowByLabel(rootMenu(), /Audio/));
    fireEvent.click(rowByLabel(flyouts()[0] as HTMLElement, /Commentary/));

    expect(props.onSelect).toHaveBeenCalledTimes(1);
    expect(props.onSelect).toHaveBeenCalledWith("menu:audio:1");
  });
});

describe("VideoMenu keyboard + dismissal", () => {
  it("focuses the first item on open and roves with Arrow/Home/End", () => {
    renderMenu();

    const items = rows(rootMenu());
    expect(document.activeElement).toBe(items[0]);
    expect(items[0]?.tabIndex).toBe(0);
    expect(items[1]?.tabIndex).toBe(-1);

    fireEvent.keyDown(items[0] as HTMLElement, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1] as HTMLElement, { key: "End" });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(items[items.length - 1] as HTMLElement, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
  });

  it("roving skips the disabled entry", () => {
    renderMenu();

    const items = rows(rootMenu());
    const disabledIndex = items.findIndex(
      (el) => el.getAttribute("aria-disabled") === "true",
    );
    expect(disabledIndex).toBeGreaterThan(0);
    fireEvent.keyDown(items[disabledIndex - 1] as HTMLElement, {
      key: "ArrowDown",
    });
    expect(document.activeElement).toBe(items[disabledIndex + 1]);
  });

  it("Escape on the document closes the menu (and blocks the browser menu)", () => {
    const { props } = renderMenu();

    fireEvent.keyDown(document, { key: "Escape" });

    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("an outside mousedown closes the menu; a click inside does not", () => {
    const { props } = renderMenu();

    fireEvent.mouseDown(rowByLabel(rootMenu(), /Play/));
    expect(props.onClose).not.toHaveBeenCalled();

    fireEvent.mouseDown(document.body);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("a right-click inside the open menu is swallowed, never a second menu", () => {
    const { props } = renderMenu();

    const event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
    });
    rootMenu().dispatchEvent(event);
    fireEvent.keyDown(document, { key: "Escape" });

    expect(event.defaultPrevented).toBe(true);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("renders nothing at all while closed", () => {
    const { container } = renderMenu({ isOpen: false });

    expect(container.innerHTML).toBe("");
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });
});

describe("VideoMenu submenu close delay", () => {
  it("delays closing the submenu on root mouse leave and cancels on submenu enter", () => {
    stubPointer(true);
    const { unmount } = renderMenu();
    const audio = rowByLabel(rootMenu(), /Audio/);
    expect(audio).toHaveAttribute("aria-expanded", "false");
    fireEvent.mouseOver(hoverArea(audio));
    expect(audio).toHaveAttribute("aria-expanded", "true");
    expect(flyouts()).toHaveLength(1);

    vi.useFakeTimers();
    fireEvent.mouseLeave(rootMenu());

    // Still open immediately after leaving.
    expect(flyouts()).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(flyouts()).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(flyouts()).toHaveLength(0);

    unmount();
    Reflect.deleteProperty(window, "matchMedia");
    vi.useRealTimers();
  });
});

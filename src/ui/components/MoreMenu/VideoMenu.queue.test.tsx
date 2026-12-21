// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render } from "@testing-library/react";
import { afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi } from "vitest";
import type { NativeMenuEntry } from "../../../lib/nativeMenu";
import { VideoMenu } from "./VideoMenu";
import {
  stubPointer,
  renderMenu,
  rootMenu,
  rowByLabel,
  hoverArea,
  flyouts,
  NESTED_ENTRIES,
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

describe("VideoMenu queue list is not a wall of repeated icons", () => {
  const QUEUE_ENTRIES: NativeMenuEntry[] = [
    {
      kind: "item",
      id: "menu:queue:one",
      label: "38. [AEQG][1080p] Dragon Ball",
    },
    {
      kind: "item",
      id: "menu:queue:two",
      label: "39. [AEQG][1080p] Dragon Ball Super",
    },
    {
      kind: "item",
      id: "PLAYER_QUEUE_TOGGLE",
      label: "Toggle queue",
    },
  ];

  it("hides the repeated glyph on a queue row but keeps the icon column", () => {
    renderMenu({ entries: QUEUE_ENTRIES });

    const menu = rootMenu();
    const one = rowByLabel(menu, /^38\./);
    const toggle = rowByLabel(menu, /Toggle queue/);
    // The glyph is present but invisible � no more 50 repeated ListMusic icons.
    const glyph = one.querySelector("svg");
    expect(glyph).not.toBeNull();
    expect(glyph).toHaveClass("opacity-0");
    // Sizing classes are unchanged, so the label sits in the same column as the
    // rows below that DO draw a glyph.
    expect(glyph?.getAttribute("class")).toContain("w-4");
    expect(glyph?.getAttribute("class")).toContain("h-4");
    // The neighbouring row keeps its visible icon.
    expect(toggle.querySelector("svg")).toHaveClass("opacity-60");
  });

  it("highlights the track that is playing instead of putting a checkmark on it", () => {
    renderMenu({
      entries: [
        { kind: "item", id: "menu:queue:one", label: "38. One" },
        {
          kind: "item",
          id: "menu:queue:two",
          label: "39. Two",
          checked: true,
        },
      ],
    });

    const menu = rootMenu();
    const current = rowByLabel(menu, /^39\./);
    // No checkmark anywhere on the row � the queue icon column stays blank.
    expect(current.querySelector(".lucide-check")).toBeNull();
    expect(current.querySelector("svg")).toHaveClass("opacity-0");
    // The brand highlight replaces it: blue text on a subtle blue wash.
    expect(current).toHaveClass("text-brand-text!");
    expect(current).toHaveClass("bg-brand-primary/10!");
    expect(current).toHaveClass("dark:bg-brand-primary/15!");
    expect(current).toHaveClass("hover:bg-brand-primary/20!");
    // Still announced to assistive tech: the state did not change, only how it
    // is drawn.
    expect(current).toHaveAttribute("aria-checked", "true");
    expect(current).toHaveAttribute("role", "menuitemcheckbox");
    // Other queue rows keep neither the highlight nor a check.
    const other = rowByLabel(menu, /^38\./);
    expect(other).not.toHaveClass("text-brand-text!");
    expect(other.querySelector(".lucide-check")).toBeNull();
  });

  it("keeps the checkmark on every checked row OUTSIDE the queue", () => {
    renderMenu({
      entries: [
        {
          kind: "item",
          id: "PLAYER_MUTE",
          label: "Mute",
          checked: true,
        },
        {
          kind: "item",
          id: "menu:audio",
          label: "Audio",
          checked: true,
          children: [{ kind: "item", id: "menu:audio:1", label: "Main" }],
        },
      ],
    });

    const menu = rootMenu();
    for (const label of [/Mute/, /Audio/]) {
      const row = rowByLabel(menu, label);
      expect(row.querySelector(".lucide-check")).not.toBeNull();
      expect(row).not.toHaveClass("text-brand-text!");
      expect(row).not.toHaveClass("bg-brand-primary/10!");
    }
  });

  it("leaves every other menu's icons untouched", () => {
    renderMenu();

    // The rows around the queue list keep their glyphs.
    const audio = rowByLabel(rootMenu(), /Audio/);
    expect(audio.querySelector(".lucide-volume-2")).not.toBeNull();
    expect(
      rowByLabel(rootMenu(), /Play/).querySelector(".lucide-play"),
    ).not.toBeNull();
  });

  it("moves the highlight when the playing track changes � it is never remembered", () => {
    const base = {
      isOpen: true,
      anchorPoint: { x: 100, y: 100 },
      buttonRect: null,
      onSelect: vi.fn(),
      onClose: vi.fn(),
    };
    const entries = (current: string): NativeMenuEntry[] => [
      {
        kind: "item",
        id: "menu:queue:a",
        label: "1. A",
        checked: current === "a",
      },
      {
        kind: "item",
        id: "menu:queue:b",
        label: "2. B",
        checked: current === "b",
      },
    ];
    // Re-rendering with a different currentTrackId is what a new menu snapshot
    // looks like; the highlight must follow it with no local state involved.
    const { rerender } = render(<VideoMenu {...base} entries={entries("a")} />);
    expect(rowByLabel(rootMenu(), /1\. A/)).toHaveClass("text-brand-text!");

    rerender(<VideoMenu {...base} entries={entries("b")} />);

    expect(rowByLabel(rootMenu(), /1\. A/)).not.toHaveClass("text-brand-text!");
    expect(rowByLabel(rootMenu(), /2\. B/)).toHaveClass("text-brand-text!");
  });

  it("keeps the playing track highlighted while the pointer is on another one", () => {
    stubPointer(true);
    try {
      renderMenu({
        entries: [
          { kind: "item", id: "menu:queue:a", label: "1. A" },
          { kind: "item", id: "menu:queue:b", label: "2. B", checked: true },
        ],
      });

      const menu = rootMenu();
      const current = rowByLabel(menu, /2\. B/);
      fireEvent.mouseOver(hoverArea(rowByLabel(menu, /1\. A/)));

      // Hover is a separate concern: the brand classes are unconditional, so
      // pointing at another row cannot strip the playing track's cue.
      expect(current).toHaveClass("text-brand-text!");
      expect(current).toHaveClass("bg-brand-primary/10!");
      // ...and the hovered row stays a plain hover row.
      expect(rowByLabel(menu, /1\. A/)).not.toHaveClass("bg-brand-primary/10!");
    } finally {
      Reflect.deleteProperty(window, "matchMedia");
    }
  });
});

describe("VideoMenu queue list is bounded and scrolled to the current track", () => {
  function queueEntries(count: number, checkedAt = -1): NativeMenuEntry[] {
    return [
      ...Array.from({ length: count }, (_unused, index) => ({
        kind: "item" as const,
        id: `menu:queue:t${String(index)}`,
        label: `${String(index + 1)}. [AEQG][1080p] Dragon Ball Z`,
        detail: String(index + 1).padStart(2, "0"),
        ...(index === checkedAt ? { checked: true } : {}),
      })),
      { kind: "item", id: "PLAYER_QUEUE_TOGGLE", label: "Toggle queue" },
    ];
  }

  function openPlaylist(children: NativeMenuEntry[]): void {
    renderMenu({
      entries: [
        {
          kind: "item",
          id: "menu:playlist",
          label: "Playlist",
          children,
        },
      ],
    });
    fireEvent.click(rowByLabel(rootMenu(), /Playlist/));
  }

  it("is placed by measurement, not by a bottom-anchored class", () => {
    renderMenu({ entries: NESTED_ENTRIES });

    fireEvent.click(rowByLabel(rootMenu(), /Audio/));
    const flyout = flyouts()[0] as HTMLElement;
    // `bottom-0` anchored the flyout's bottom to the row's bottom, so a 50-row
    // queue ran off the TOP of the screen. Placement is now measured.
    expect(flyout.className).not.toContain("bottom-0");
    expect(flyout.style.top).toMatch(/^-?\d+px$/);
  });

  it("boxes the 50-row queue in a short scroll area instead of one huge flyout", () => {
    openPlaylist(queueEntries(50));

    const box = document.querySelector<HTMLElement>("[data-queue-list]");
    expect(box).not.toBeNull();
    expect(box?.className).toContain("max-h-");
    expect(box?.className).toContain("overflow-y-auto");
    // All 50 rows are still rendered � the box scrolls, nothing is dropped.
    expect(box?.querySelectorAll('[role="menuitem"]').length).toBe(50);
    // The command rows below the queue stay OUT of the scroll box.
    expect(box?.textContent ?? "").not.toContain("Toggle queue");
    expect(
      document.querySelector("[data-queue-list]")?.parentElement?.textContent ??
        "",
    ).toContain("Toggle queue");
  });

  it("centres the track being played inside the scroll box", () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    });
    try {
      openPlaylist(queueEntries(50, 34));

      const box = document.querySelector<HTMLElement>("[data-queue-list]");
      const current = box?.querySelector<HTMLElement>('[aria-checked="true"]');
      expect(current).not.toBeNull();
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
      expect(scrollIntoView.mock.instances[0]).toBe(current);
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("renders the episode badge right-aligned, never inside the truncated label", () => {
    renderMenu({
      entries: [
        {
          kind: "item",
          id: "menu:queue:a",
          label: "38. [AEQG][1080p] Dragon B�",
          detail: "038",
        },
      ],
    });

    const row = rowByLabel(rootMenu(), /Dragon B/);
    // The label itself is untouched � the badge is a sibling, so truncation of
    // the name can never eat the number.
    expect(row.querySelector("span.truncate")?.textContent).toBe(
      "38. [AEQG][1080p] Dragon B�",
    );
    const badge = row.querySelector("span.ml-auto");
    expect(badge?.textContent).toBe("038");
    expect(badge).toHaveClass("text-xs", "tabular-nums");
  });

  it("renders no badge slot for a row that has no detail", () => {
    openPlaylist(queueEntries(2));

    const toggle = rowByLabel(flyouts()[0] as HTMLElement, /Toggle queue/);
    expect(toggle.querySelector("span.ml-auto")).toBeNull();
    // ...while the queue rows do have one.
    expect(
      rowByLabel(flyouts()[0] as HTMLElement, /Dragon Ball/).querySelector(
        "span.ml-auto",
      ),
    ).not.toBeNull();
  });
});

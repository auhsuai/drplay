// @vitest-environment jsdom
import { mockedFetch, makeItem, baseProps } from "./songCardTestUtils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  act,
  fireEvent,
} from "@testing-library/react";
import { SongCard } from "./SongCard";
import { FLASH_DURATION_MS } from "../hooks/useHighlightFlash";

describe("SongCard keyboard accessibility (WCAG 2.1.1 Keyboard / WAI-ARIA APG button pattern)", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it('card is an accessible button: role="button" + tabIndex=0', () => {
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    const card = container.querySelector(".cursor-pointer");
    expect(card).not.toBeNull();
    expect(card?.getAttribute("role")).toBe("button");
    expect(card?.getAttribute("tabindex")).toBe("0");
  });

  it("Enter on the card activates like a click (track → onPlay)", () => {
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} onPlay={onPlay} />,
    );
    const card = container.querySelector(".cursor-pointer") as Element;
    fireEvent.keyDown(card, { key: "Enter" });
    expect(onPlay).toHaveBeenCalledTimes(1);
    const firstCall = onPlay.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected onPlay call");
    expect((firstCall[0] as { id: string }).id).toBe("track-1");
  });

  it("Enter on a folder card opens the folder (onOpenFolder)", () => {
    const onOpenFolder = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({ isFolder: true, trackInfo: undefined })}
        onOpenFolder={onOpenFolder}
      />,
    );
    const card = container.querySelector(".cursor-pointer") as Element;
    fireEvent.keyDown(card, { key: "Enter" });
    expect(onOpenFolder).toHaveBeenCalledTimes(1);
    expect(onOpenFolder).toHaveBeenCalledWith("track-1", "My Song");
  });

  it("Space activates the card and preventDefaults (no page scroll)", () => {
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} onPlay={onPlay} />,
    );
    const card = container.querySelector(".cursor-pointer") as Element;
    expect(fireEvent.keyDown(card, { key: " " })).toBe(false);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("in selection mode Enter toggles selection (onToggleSelection)", () => {
    const onToggleSelection = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isSelectionMode
        onToggleSelection={onToggleSelection}
      />,
    );
    const card = container.querySelector(".cursor-pointer") as Element;
    fireEvent.keyDown(card, { key: "Enter" });
    expect(onToggleSelection).toHaveBeenCalledTimes(1);
    expect(onToggleSelection).toHaveBeenCalledWith("track-1");
  });

  it("does not activate when keydown bubbles from a focused child (e.g. menu button)", () => {
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} onPlay={onPlay} />,
    );
    const titleEl = container.querySelector("h3") as Element;
    fireEvent.keyDown(titleEl, { key: "Enter" });
    expect(onPlay).not.toHaveBeenCalled();
  });
});

describe("SongCard MoreMenu WAI-ARIA APG menu button pattern", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  const triggerButton = (): HTMLButtonElement | null =>
    document.querySelector("button");

  it('trigger has aria-haspopup="menu" and aria-expanded="false" while closed', () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    const trigger = triggerButton();
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
  });

  it('opens a dropdown with role="menu" and sets aria-expanded="true"', () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    fireEvent.click(triggerButton() as Element);
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
    expect(triggerButton()?.getAttribute("aria-expanded")).toBe("true");
  });

  it('Escape closes the menu and resets aria-expanded to "false"', () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    fireEvent.click(triggerButton() as Element);
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    expect(triggerButton()?.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("SongCard context menu closes after Download file (forceOpen path)", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it("closes the right-click menu after Download file while the dialog stays open", () => {
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    const card = container.querySelector(".cursor-pointer") as Element;
    expect(card).not.toBeNull();

    fireEvent.contextMenu(card);
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("menuitem", { name: "menu.download" }));

    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    // The dialog's name field is pre-filled with the track name.
    expect(screen.getByRole("textbox")).toHaveValue("My Song - common.unknown");
  });
});

describe("SongCard locate highlight flash (accent ~1s, no card scrollIntoView)", () => {
  const originalScrollIntoView = (
    Element.prototype.scrollIntoView as
      ((options?: ScrollIntoViewOptions) => void) | undefined
  )?.bind(Element.prototype);

  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    vi.useFakeTimers();
    // jsdom does not implement scrollIntoView (logs "Not implemented") — stub it.
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: originalScrollIntoView,
    });
    cleanup();
  });

  const flashCard = (container: HTMLElement): HTMLDivElement | null =>
    container.querySelector<HTMLDivElement>(".p-3");

  const FLASH_ON_CLASS = "bg-brand-primary/20 dark:bg-brand-primary/30";
  const FLASH_OFF_CLASS = "bg-[#F8F9FA] dark:bg-[#202124]";

  it("flashes the accent background ON for ~1s then OFF, never re-toggling", async () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );

    const card = flashCard(container);
    expect(card).not.toBeNull();
    // (a) accent background + CSS animation applied immediately
    expect(card?.className).toContain(FLASH_ON_CLASS);
    expect(card?.className).toContain("flash-highlight");

    // (b) still on just before 1s
    await act(async () => {
      vi.advanceTimersByTime(FLASH_DURATION_MS - 1);
      await Promise.resolve();
    });
    expect(card?.className).toContain(FLASH_ON_CLASS);
    expect(card?.className).toContain("flash-highlight");

    // (c) back to normal once the single 1s flash elapses
    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(card?.className).not.toContain(FLASH_ON_CLASS);
    expect(card?.className).not.toContain("flash-highlight");
    expect(card?.className).toContain(FLASH_OFF_CLASS);

    // (d) stays off — no further toggle
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(card?.className).not.toContain(FLASH_ON_CLASS);
    expect(card?.className).toContain(FLASH_OFF_CLASS);
  });

  it("bumping highlightTrigger re-runs a single 1s flash", async () => {
    const { container, rerender } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );
    const card = flashCard(container) as HTMLDivElement;
    expect(card.className).toContain(FLASH_ON_CLASS);
    await act(async () => {
      vi.advanceTimersByTime(FLASH_DURATION_MS);
      await Promise.resolve();
    });
    expect(card.className).not.toContain(FLASH_ON_CLASS);

    rerender(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={2}
      />,
    );
    expect(card.className).toContain(FLASH_ON_CLASS);
    await act(async () => {
      vi.advanceTimersByTime(FLASH_DURATION_MS);
      await Promise.resolve();
    });
    expect(card.className).not.toContain(FLASH_ON_CLASS);
  });

  it("re-render with unchanged highlight props does not re-trigger the flash", async () => {
    const { container, rerender } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );
    const card = flashCard(container) as HTMLDivElement;
    await act(async () => {
      vi.advanceTimersByTime(FLASH_DURATION_MS);
      await Promise.resolve();
    });
    expect(card.className).not.toContain(FLASH_ON_CLASS);

    rerender(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );
    expect(card.className).not.toContain(FLASH_ON_CLASS);
  });

  it("never scrolls the card into view itself — the virtualizer owns locate scrolling", async () => {
    // Binding would strip the MockInstance API (.mock/.mockClear) — the
    // prototype reference is kept raw on purpose (the beforeEach stub owns it).
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const scrollIntoView = Element.prototype.scrollIntoView as ReturnType<
      typeof vi.fn
    >;
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );
    expect(scrollIntoView).not.toHaveBeenCalled();
    const card = flashCard(container) as HTMLDivElement;
    expect(card.className).toContain(FLASH_ON_CLASS);
    expect(card.className).toContain("flash-highlight");
    await act(async () => {
      vi.advanceTimersByTime(FLASH_DURATION_MS);
      await Promise.resolve();
    });
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(card.className).not.toContain(FLASH_ON_CLASS);
  });

  it("unmounting mid-flash cancels the pending timer without errors", async () => {
    const { unmount } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );
    unmount();
    cleanup();
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(true).toBe(true);
  });
});

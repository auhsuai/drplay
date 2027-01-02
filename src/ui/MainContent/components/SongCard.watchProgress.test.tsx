// @vitest-environment jsdom
import { makeItem, baseProps } from "./songCardTestUtils";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { SongCard } from "./SongCard";

describe("SongCard watch-progress bar (Recent Files resume position)", () => {
  const WATCH_PROGRESS_TESTID = "song-card-watch-progress";
  const TRACK_TESTID = "song-card-watch-progress-track";
  const FILL_TESTID = "song-card-watch-progress-fill";

  afterEach(() => {
    cleanup();
  });

  it("renders nothing when watchProgress is omitted (My Drive path)", () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    expect(screen.queryByTestId(WATCH_PROGRESS_TESTID)).toBeNull();
  });

  it("renders a 40% filled bar when watchProgress is 40", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const fill = screen.getByTestId(FILL_TESTID);
    expect(fill.style.width).toBe("40%");
  });

  it("is a 3-tier structure: clipper > track background > fill", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const clipper = screen.getByTestId(WATCH_PROGRESS_TESTID);
    const track = screen.getByTestId(TRACK_TESTID);
    const fill = screen.getByTestId(FILL_TESTID);

    // Clipper is the single clipping context; both layers live inside it.
    expect(track.parentElement).toBe(clipper);
    expect(fill.parentElement).toBe(clipper);
    // Exactly one of each — no duplicated layers.
    expect(
      clipper.querySelectorAll(`[data-testid="${TRACK_TESTID}"]`),
    ).toHaveLength(1);
    expect(
      clipper.querySelectorAll(`[data-testid="${FILL_TESTID}"]`),
    ).toHaveLength(1);
  });

  it("reuses the PlayerBar seek-rail class recipe verbatim (not a custom design)", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const clipper = screen.getByTestId(WATCH_PROGRESS_TESTID);
    const track = screen.getByTestId(TRACK_TESTID);
    const fill = screen.getByTestId(FILL_TESTID);

    // SeekRail.tsx:443 — fill clipper.
    expect(clipper.className).toContain("overflow-hidden");
    expect(clipper.className).toContain("pointer-events-none");
    // SeekRail.tsx:355 — rail track tokens (bg-gray-300 / dark:bg-[#2A2A2A]).
    expect(track.className).toContain("bg-gray-300");
    expect(track.className).toContain("dark:bg-[#2A2A2A]");
    // SeekRail.tsx:447 — fill recipe: brand primary, GPU-composited width.
    expect(fill.className).toContain("bg-brand-primary");
    expect(fill.className).toContain("transform-gpu");
    expect(fill.className).toContain("will-change-[width]");
    expect(fill.className).toContain("absolute");
    expect(fill.className).toContain("left-0");
    expect(fill.className).toContain("top-0");
    // The bar's thickness is the layers' own h-1, NOT `h-full`: the clipper is
    // deliberately taller (h-3) so the corner radius renders at full size, and
    // an h-full fill would fill that taller box again.
    expect(fill.className).toContain("h-1");
    // SeekRail.tsx:388/410/429 — flat head, rounded tail.
    expect(fill.className).toContain("rounded-r-sm");
    // NOT the old ad-hoc cyan.
    expect(fill.className).not.toContain("cyan");
    expect(track.className).not.toContain("cyan");
  });

  it("is h-1 like SeekRail's idle rail and thickens on card hover", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const track = screen.getByTestId(TRACK_TESTID);
    const fill = screen.getByTestId(FILL_TESTID);
    // SeekRail.tsx:257-259 — `h-1 transition-[height] hover:h-1.5`; the card
    // itself is the `group`, so the hover half is group-scoped here and lives
    // on the painted layers (the clipper stays h-3 so the curve never shrinks).
    for (const layer of [track, fill]) {
      expect(layer.className).toContain("h-1");
      expect(layer.className).toContain("group-hover:h-1.5");
      expect(layer.className).toContain("transition-[height");
      expect(layer.className).not.toContain("h-0.5");
      expect(layer.className).not.toContain("h-full");
    }
  });

  it("clipper is tall enough to paint the card's real 12px corner (no squeezed radius)", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const clipper = screen.getByTestId(WATCH_PROGRESS_TESTID);
    const innerCard = clipper.parentElement as HTMLElement;

    // The card's own radius (Tailwind `--radius-xl` = 0.75rem) and padding.
    expect(innerCard.className).toContain("rounded-xl");
    expect(innerCard.className).toContain("p-3");
    // Clipper must be at least as tall as the radius it declares, otherwise the
    // corner is clamped to the box height (CSS Backgrounds 3 §4.5) and the bar
    // stops following the card's curve. h-3 = 3 * --spacing(0.25rem) = 0.75rem
    // = the same value as rounded-xl AND as the card's p-3 top padding.
    expect(clipper.className).toContain("h-3");
    expect(clipper.className).toContain("rounded-t-xl");

    // The painted layers must NOT be `inset-0` (that would make the fill as
    // tall as the clipper and defeat the height-independent radius).
    const track = screen.getByTestId(TRACK_TESTID);
    const fill = screen.getByTestId(FILL_TESTID);
    expect(track.className).not.toContain("inset-0");
    expect(fill.className).not.toContain("inset-0");
    // Both anchored to the card's top edge, spanning the full width.
    expect(track.className).toContain("top-0");
    expect(track.className).toContain("inset-x-0");
    expect(fill.className).toContain("top-0");
    expect(fill.className).toContain("left-0");
  });

  it("does not paint anything below the bar (clipper is clipped, not filled)", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const clipper = screen.getByTestId(WATCH_PROGRESS_TESTID);
    // No background on the clipper itself: only its two h-1 children paint,
    // so the remaining 8px are transparent and the card's content is unharmed.
    expect(clipper.className).not.toMatch(/\bbg-/);
    expect(clipper.children).toHaveLength(2);
  });

  it("renders the bar as <div> elements, never <span> (span count contract)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} watchProgress={40} />,
    );
    const bar = screen.getByTestId(WATCH_PROGRESS_TESTID);
    // The existing column tests count span nodes; a span here would break them.
    expect(bar.tagName).toBe("DIV");
    expect(bar.querySelector("span")).toBeNull();
    expect(
      container.querySelectorAll(`[data-testid="${WATCH_PROGRESS_TESTID}"]`)
        .length,
    ).toBe(1);
  });

  it("places the bar INSIDE the inner card (which owns the hover lift); the focusable root hitbox stays put", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const bar = screen.getByTestId(WATCH_PROGRESS_TESTID);
    const innerCard = bar.parentElement;
    expect(innerCard).not.toBeNull();
    expect(innerCard?.className).toContain("group-hover:-translate-y-1");
    const cardRoot = document.querySelector('div[role="button"]');
    expect(cardRoot?.className).toContain("group");
    expect(cardRoot?.className).not.toContain("hover:-translate-y-1");
    expect(innerCard?.className).toContain("relative");
    // No clip on the inner card — that would cut the hover shadow.
    expect(innerCard?.className).not.toContain("overflow-hidden");
    // The bar hugs the card's top edge, spanning its exact width.
    expect(bar.className).toContain("top-0");
    expect(bar.className).toContain("inset-x-0");
    expect(bar.className).toContain("pointer-events-none");
    // Rounded-top clip matches the card's own rounded-xl, so nothing spills.
    expect(bar.className).toContain("rounded-t-xl");
    // Sole direct children of the card are the clipper + real content: the bar
    // is not nested inside a text column or the icon tile.
    const directChildren = Array.from(innerCard?.children ?? []);
    expect(directChildren[0]).toBe(bar);
  });

  it("does not intercept clicks on the card (pointer-events-none all the way down)", () => {
    const onPlay = vi.fn();
    render(
      <SongCard
        {...baseProps}
        onPlay={onPlay}
        item={makeItem()}
        watchProgress={40}
      />,
    );
    const bar = screen.getByTestId(WATCH_PROGRESS_TESTID);
    const fill = screen.getByTestId(FILL_TESTID);
    expect(bar.className).toContain("pointer-events-none");
    expect(fill.className).not.toContain("pointer-events-auto");
    // The click still reaches the card's handler (the card root is the
    // role=button wrapper that owns onClick).
    const cardRoot = document.querySelector('div[role="button"]');
    expect(cardRoot).not.toBeNull();
    fireEvent.click(cardRoot as HTMLElement);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("memo: rerender with the same item but a changed watchProgress updates the width", () => {
    const { rerender } = render(
      <SongCard {...baseProps} item={makeItem()} watchProgress={25} />,
    );
    expect(screen.getByTestId(FILL_TESTID).style.width).toBe("25%");

    rerender(<SongCard {...baseProps} item={makeItem()} watchProgress={80} />);
    expect(screen.getByTestId(FILL_TESTID).style.width).toBe("80%");

    // Dropping the prop hides the bar again on a memo hit.
    rerender(<SongCard {...baseProps} item={makeItem()} />);
    expect(screen.queryByTestId(WATCH_PROGRESS_TESTID)).toBeNull();
  });
});

describe("SongCard pin badge overlay", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders a Pin badge in the top-right of the icon tile when pinned", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isPinned />,
    );

    const badge = screen.getByTestId("pin-badge");
    expect(badge.className).toContain("absolute");
    expect(badge.className).toContain("top-1");
    expect(badge.className).toContain("right-1");
    expect(badge.className).toContain("pointer-events-none");
    expect(badge.className).toContain("bg-black/60");
    expect(badge.className).toContain("rounded-full");
    expect(badge.className).toContain("p-0.5");
    expect(badge.parentElement?.className).toContain("h-12");
    expect(badge.parentElement?.className).toContain("relative");
    expect(badge.querySelector('path[d="M12 17v5"]')).not.toBeNull();
    // The badge overlays the icon tile, never the bottom-right retry/pause
    // corner.
    expect(badge.className).not.toContain("bottom-");
    expect(
      container.querySelectorAll('[data-testid="pin-badge"]'),
    ).toHaveLength(1);
  });

  it("renders the badge for a pinned folder tile too", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({ isFolder: true, trackInfo: undefined })}
        isPinned
      />,
    );

    expect(screen.getByTestId("pin-badge")).toBeTruthy();
    expect(screen.getByTestId("pin-badge").parentElement?.className).toContain(
      "h-12",
    );
  });

  it("does not render a Pin badge when unpinned", () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    expect(screen.queryByTestId("pin-badge")).toBeNull();
  });

  it("memo: rerender with the same item but a changed isPinned adds/removes the badge", () => {
    const { rerender } = render(
      <SongCard {...baseProps} item={makeItem()} isPinned />,
    );
    expect(screen.getByTestId("pin-badge")).toBeTruthy();

    rerender(<SongCard {...baseProps} item={makeItem()} isPinned={false} />);
    expect(screen.queryByTestId("pin-badge")).toBeNull();

    rerender(<SongCard {...baseProps} item={makeItem()} isPinned />);
    expect(screen.getByTestId("pin-badge")).toBeTruthy();
  });
});

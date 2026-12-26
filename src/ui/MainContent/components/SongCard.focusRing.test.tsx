// @vitest-environment jsdom
import { mockedFetch, makeItem, baseProps } from "./songCardTestUtils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { SongCard } from "./SongCard";

// jsdom cannot measure painted pixels, so this test locks the structural
// invariant the focus ring depends on: App.css paints the :focus-visible
// outline on the role=button root, so the hover lift MUST transform that same
// element. Lifting an inner child instead moves the opaque card background up
// into the 2px outline (offset 2px) and hides its top edge.
describe("SongCard hover lift and focus ring share one box", () => {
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
  });

  afterEach(() => {
    cleanup();
  });

  const cardRoot = (container: HTMLElement): HTMLElement | null =>
    container.querySelector<HTMLElement>('[role="button"]');
  const innerCard = (container: HTMLElement): HTMLElement | null =>
    cardRoot(container)?.firstElementChild as HTMLElement | null;

  it.each([
    ["idle", {}],
    ["selected", { isSelectionMode: true, isSelected: true }],
    ["playing", { isCurrent: true }],
  ])(
    "%s: focusable card root owns the hover lift; inner card never translates on its own",
    (_label, overrides) => {
      const { container } = render(
        <SongCard {...baseProps} item={makeItem()} {...overrides} />,
      );

      const root = cardRoot(container);
      expect(root).not.toBeNull();
      expect(root?.getAttribute("tabindex")).toBe("0");
      expect(root?.className).toContain("hover:-translate-y-1");
      expect(root?.className).toContain("transition-all");
      expect(root?.className).toContain("duration-300");
      expect(root?.className).toContain("rounded-xl");
      // The outline is not clipped by the card itself.
      expect(root?.className).not.toContain("overflow-hidden");

      const inner = innerCard(container);
      expect(inner).not.toBeNull();
      expect(inner?.className).not.toMatch(
        /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
      );
    },
  );

  it("selected + hover state keeps the lift on the focused root (class contract)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isSelectionMode isSelected />,
    );
    const root = cardRoot(container);
    const inner = innerCard(container);
    expect(root?.className).toContain("hover:-translate-y-1");
    expect(root?.className).toContain("rounded-xl");
    expect(inner?.className).not.toContain("group-hover:-translate-y-1");
  });
});

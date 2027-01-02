// @vitest-environment jsdom
import { mockedFetch, makeItem, baseProps } from "./songCardTestUtils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { SongCard } from "./SongCard";

// jsdom cannot measure hover hitboxes, so this test locks the structural
// invariant that keeps the hover state from oscillating: the focusable root is
// the stationary hitbox (no hover transform), while the inner visual card
// carries the hover lift. Lifting the root itself moved its bottom edge out
// from under a resting pointer and dropped the hover state in a loop.
describe("SongCard hover lift lives on the inner card; root hitbox stays put", () => {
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
    "%s: root hitbox stays put; inner visual card owns the hover lift",
    (_label, overrides) => {
      const { container } = render(
        <SongCard {...baseProps} item={makeItem()} {...overrides} />,
      );

      const root = cardRoot(container);
      expect(root).not.toBeNull();
      expect(root?.getAttribute("tabindex")).toBe("0");
      expect(root?.className).toContain("group");
      expect(root?.className).not.toMatch(
        /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
      );
      expect(root?.className).toContain("rounded-xl");
      // The outline is not clipped by the card itself.
      expect(root?.className).not.toContain("overflow-hidden");

      const inner = innerCard(container);
      expect(inner).not.toBeNull();
      expect(inner?.className).toContain("group-hover:-translate-y-1");
      expect(inner?.className).toContain("active:scale-[0.98]");
    },
  );

  it("selected + hover state keeps the lift on the inner card, not the root", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isSelectionMode isSelected />,
    );
    const root = cardRoot(container);
    const inner = innerCard(container);
    expect(root?.className).not.toContain("hover:-translate-y-1");
    expect(root?.className).toContain("rounded-xl");
    expect(inner?.className).toContain("group-hover:-translate-y-1");
  });
});

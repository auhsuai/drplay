// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { PinBadge } from "./PinBadge";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

afterEach(() => {
  cleanup();
});

describe("PinBadge", () => {
  it("renders a bare lucide Pin icon at top-right with pointer-events-none and an accessible label", () => {
    render(<PinBadge />);

    const badge = screen.getByTestId("pin-badge");
    expect(badge.className).toContain("absolute");
    expect(badge.className).toContain("top-1");
    expect(badge.className).toContain("right-1");
    expect(badge.className).toContain("pointer-events-none");
    expect(badge.className).toContain("text-white");
    expect(badge.className).toContain("drop-shadow-");
    // Bare icon only: no background pill, round box, or padding around it.
    expect(badge.className).not.toMatch(/\bbg-/);
    expect(badge.className).not.toMatch(/\brounded/);
    expect(badge.className).not.toMatch(/\bp-\d/);
    expect(badge.className).not.toMatch(/\bpx-|\bpy-/);
    expect(badge.getAttribute("role")).toBe("img");
    expect(badge.getAttribute("aria-label")).toBe("pin_to_top");

    const icon = badge.querySelector("svg");
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("class") ?? "").toContain("lucide-pin");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.querySelector('path[d="M12 17v5"]')).not.toBeNull();
  });

  it("supports xs and md sizes while keeping the overlay anchored top-right without a box", () => {
    const { rerender } = render(<PinBadge size="xs" />);
    const xsBadge = screen.getByTestId("pin-badge");
    expect(xsBadge.className).toContain("top-0.5");
    expect(xsBadge.className).toContain("right-0.5");
    expect(xsBadge.className).not.toMatch(/\bbg-/);
    expect(xsBadge.className).not.toMatch(/\brounded/);
    expect(xsBadge.className).not.toMatch(/\bp-\d/);
    expect(xsBadge.querySelector("svg")?.getAttribute("class") ?? "").toContain(
      "h-2.5",
    );

    rerender(<PinBadge size="md" />);
    const mdBadge = screen.getByTestId("pin-badge");
    expect(mdBadge.className).toContain("top-2");
    expect(mdBadge.className).toContain("right-2");
    expect(mdBadge.className).not.toMatch(/\bbg-/);
    expect(mdBadge.className).not.toMatch(/\brounded/);
    expect(mdBadge.className).not.toMatch(/\bp-\d/);
    expect(mdBadge.querySelector("svg")?.getAttribute("class") ?? "").toContain(
      "h-4",
    );
  });
});

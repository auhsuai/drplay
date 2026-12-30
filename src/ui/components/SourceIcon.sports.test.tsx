// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { SourceIcon } from "./SourceIcon";

afterEach(() => {
  cleanup();
});

describe("SourceIcon sports football artwork", () => {
  it("renders the lucide football SVG paths instead of the Trophy icon", () => {
    const { container } = render(
      <SourceIcon source="sports" className="w-6 h-6" />,
    );
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("class")).toContain("lucide-football");
    expect(svg?.getAttribute("class")).not.toContain("lucide-trophy");
    expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg?.getAttribute("fill")).toBe("none");
    expect(svg?.getAttribute("stroke")).toBe("currentColor");
    expect(svg?.getAttribute("stroke-width")).toBe("2");
    expect(svg?.getAttribute("stroke-linecap")).toBe("round");
    expect(svg?.getAttribute("stroke-linejoin")).toBe("round");
    expect(svg?.querySelectorAll("path")).toHaveLength(10);
    expect(svg?.querySelector("circle")?.getAttribute("cx")).toBe("12");
    expect(svg?.querySelector("circle")?.getAttribute("cy")).toBe("12");
    expect(svg?.querySelector("circle")?.getAttribute("r")).toBe("10");
    expect(
      svg?.querySelector('path[d="m12 7.055-4.703 3.417-2.905-.944"]'),
    ).not.toBeNull();
    expect(
      svg?.querySelector(
        'path[d="m15.651 21.312 1.051-2.84-1.795-2.471 1.797-5.53L12 7.056V4"]',
      ),
    ).not.toBeNull();
    expect(container.querySelector(".lucide-trophy")).toBeNull();
  });
});

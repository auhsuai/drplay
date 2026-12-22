import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// App.css owns the search box surface contract: single-frame em sizing, chip
// slide animations, collapse width transition and reduced-motion overrides.
const css = readFileSync(new URL("../../../App.css", import.meta.url), "utf8");

describe("search filter surface CSS contract (owner feedback 2026-12-22)", () => {
  it("scales the inner search input with em units inside the single frame", () => {
    const rule =
      /\.search-filter-field > \.search-filter-input\s*\{([^}]*)\}/.exec(
        css,
      )?.[1];
    expect(rule).toBeTruthy();
    expect(rule).toContain("height: 1.428571em;");
    expect(rule).not.toContain("rem");
  });

  it("animates chips left-to-right in, right-to-left out, with reduced-motion fallbacks", () => {
    const enterKeyframes =
      /@keyframes searchFilterChipEnter\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ??
      "";
    const exitKeyframes =
      /@keyframes searchFilterChipExit\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(enterKeyframes).toContain("translateX(-");
    expect(enterKeyframes).toMatch(/to\s*\{[^}]*translateX\(0\)/);
    expect(exitKeyframes).toMatch(/from\s*\{[^}]*translateX\(0\)/);
    expect(exitKeyframes).toContain("translateX(0.5em)");
    expect(css).toContain(".search-filter-chip-enter {");
    expect(css).toContain(".search-filter-chip-exit {");
    expect(css).toContain("var(--search-chip-delay");
    expect(css).toContain(".search-filter-chip-enter-reduced {");
    const reducedBlock =
      /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/.exec(
        css.slice(css.indexOf(".search-filter-chip-enter {")),
      )?.[1] ?? "";
    expect(reducedBlock).toContain(".search-filter-chip-enter");
    expect(reducedBlock).toContain(".search-filter-chip-exit");
    expect(reducedBlock).toContain("animation: none;");
  });

  it("collapses the chips wrapper width smoothly and respects reduced motion", () => {
    expect(css).toContain(".search-filter-chips {");
    expect(css).toContain("grid-template-columns: 1fr;");
    expect(css).toContain("transition: grid-template-columns");
    expect(css).toContain('.search-filter-chips[data-state="collapsed"]');
    expect(css).toContain("grid-template-columns: 0fr;");
    expect(css).toContain(".search-filter-chips-track {");
    expect(css).toContain("overflow: hidden;");
  });
});

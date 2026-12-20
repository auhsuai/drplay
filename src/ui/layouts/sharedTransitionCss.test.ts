import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Locks the shared audio-editor-derived CSS transition contract in App.css.
describe("shared tab/skeleton transition CSS", () => {
  const css = readFileSync(new URL("../../App.css", import.meta.url), "utf8");

  it("defines the shared fade+slide-in class using the editor timing variables", () => {
    expect(css).toContain("@keyframes editorFadeSlideIn");
    expect(css).toContain(".editor-fade-slide-in");
    expect(css).toContain("var(--editor-transition-ms, 300ms)");
    expect(css).toContain(
      "var(--editor-transition-easing, cubic-bezier(0.42, 0, 0.58, 1))",
    );
    expect(css).toContain("var(--editor-enter-translate-y, 12px)");
  });

  it("defines the optional capped row stagger with the same timing variables", () => {
    expect(css).toContain(".editor-stagger-rows > *");
    expect(css).toContain(".editor-stagger-rows > :nth-child(2)");
    expect(css).toContain("animation-delay: 15ms");
    expect(css).toContain(".editor-stagger-rows > :nth-child(n + 9)");
    expect(css).toContain("animation-delay: 120ms");
  });

  it("disables the shared motion under prefers-reduced-motion", () => {
    const reduceBlock = css.slice(
      css.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    expect(reduceBlock).toContain(".editor-fade-slide-in");
    expect(reduceBlock).toContain(".editor-stagger-rows > *");
    expect(reduceBlock).toMatch(
      /\.editor-fade-slide-in[\s\S]*animation:\s*none/,
    );
  });
});

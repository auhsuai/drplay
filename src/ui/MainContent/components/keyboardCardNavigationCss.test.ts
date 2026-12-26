import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../../../App.css", import.meta.url), "utf8");

describe("keyboard card navigation focus-ring CSS contract", () => {
  it("keeps the global :focus-visible ring for other controls", () => {
    expect(css).toMatch(
      /:focus-visible\s*\{\s*outline:\s*2px solid var\(--brand-primary, #3b82f6\);\s*outline-offset:\s*2px;\s*\}/,
    );
  });

  it("suppresses the focus-visible ring on card/list roots marked keyboard-nav off", () => {
    const rule =
      /\[data-keyboard-card-nav="off"\]:focus-visible\s*\{([^}]*)\}/.exec(
        css,
      )?.[1];
    expect(rule).toBeTruthy();
    expect(rule).toContain("outline: none;");
  });

  it("global OFF mode suppresses outline, Tailwind focus rings and focus borders for every control", () => {
    const focusBlock =
      /html\[data-keyboard-nav="off"\] :focus,\s*html\[data-keyboard-nav="off"\] :focus-visible,\s*html\[data-keyboard-nav="off"\] :focus-within\s*\{([^}]*)\}/.exec(
        css,
      )?.[1];
    expect(focusBlock).toBeTruthy();
    expect(focusBlock).toContain("outline: none !important;");
    expect(focusBlock).toContain("--tw-ring-shadow: 0 0 #0000 !important;");
    expect(focusBlock).toContain(
      "--tw-ring-offset-shadow: 0 0 #0000 !important;",
    );

    expect(css).toContain(
      'html[data-keyboard-nav="off"] .peer:focus-visible ~ *',
    );
    expect(css).toContain(
      'html[data-keyboard-nav="off"] [class*="focus:border-"]:focus',
    );
    expect(css).not.toContain('html[data-keyboard-nav="off"] *');
  });
});

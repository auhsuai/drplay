// @vitest-environment node
/**
 * S4 / S4d regression guard for the "video invisible / shell ghost" bugs and
 * the curtain slide.
 *
 * The DComp video visual composites BELOW the WebView2 child window, so ANY
 * opaque page paint over the rect hides the video. The Home shell used to be
 * hidden wholesale while the player was open; the curtain slide keeps it alive
 * but clips it to the strip ABOVE the moving Now Playing panel top edge
 * (`--drplay-curtain-top`), so Home is revealed/covered in step with the panel
 * while it can never paint through the video hole when fully open.
 *
 * This test reads App.css as text on purpose. A jsdom render cannot express
 * "the page is alpha=0 over this rect" or a clip-path geometry: jsdom has no
 * compositing, no WebView2 and no DComp, and `getComputedStyle` would happily
 * report values for a rule that never shipped. The rule's own presence is the
 * contract, so assert on the source.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Comments are stripped first: a CSS comment has no braces, so without this
// the comment text would be swallowed into the "selector" chunk and every
// assertion would depend on how the prose happens to be punctuated.
const css = readFileSync(
  fileURLToPath(new URL("../App.css", import.meta.url)),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

const appShellSource = readFileSync(
  fileURLToPath(new URL("./AppShell.tsx", import.meta.url)),
  "utf8",
);

const layoutAppShellSource = readFileSync(
  fileURLToPath(new URL("../ui/layouts/AppShell.tsx", import.meta.url)),
  "utf8",
);

/**
 * The declaration block of the rule whose selector list contains exactly
 * `selector`. Selector lists are split on commas and trimmed, so a selector
 * containing `*` or `#` is compared literally rather than through a regex
 * word-boundary (which can never match next to `*`).
 */
function ruleBodyFor(selector: string): string {
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (match[1] ?? "").split(",").map((part) => part.trim());
    if (selectors.includes(selector)) return match[2] ?? "";
  }
  throw new Error(`App.css must contain a rule for \`${selector}\``);
}

describe("S4d: Home shell is clipped as a curtain, never painted over the video hole", () => {
  it("clips `.drplay-curtain-shell` to the strip above the moving panel top edge", () => {
    const body = ruleBodyFor("html.drplay-host-visible .drplay-curtain-shell");
    expect(body).toContain(
      "clip-path: inset(0 0 calc(100% - var(--drplay-curtain-top, 100vh)) 0)",
    );
    // Default 100vh shows full Home until NowPlayingOverlay publishes the
    // first boundary (closed/initial mount).
    expect(body).toContain("var(--drplay-curtain-top, 100vh)");
  });

  it("no longer hides the shell wholesale (curtain keeps Home visible above the panel)", () => {
    // The old S4c rule killed every paint in the shell for the whole host
    // lifetime; that is what froze the uncovered strip to the native window
    // background instead of revealing Home as the panel slides.
    expect(css).not.toContain("visibility: hidden");
    expect(css).not.toMatch(/html\.drplay-host-visible\s+aside/);
    expect(css).not.toMatch(/html\.drplay-host-visible\s+#content-area/);
  });

  it("owner direction: sidebar/playerbar stay static and visible (no hide/fade/collapse rules)", () => {
    expect(css).not.toContain("--drplay-home-hide");
    expect(css).not.toMatch(/\.drplay-curtain-shell\s+aside/);
    expect(css).not.toContain("drplay-home-playerbar");
    // The old h-0 layout collapse / NowPlaying opacity hide on the PlayerBar
    // wrapper is gone: the Now Playing surface simply slides over Home.
    expect(layoutAppShellSource).not.toMatch(/(?<![\w-])h-0(?![\w-])/);
    expect(layoutAppShellSource).not.toMatch(
      /isNowPlayingOpen\s*\?\s*"[^"]*(?:opacity-0|transition-all|overflow-hidden)/,
    );
    expect(layoutAppShellSource).toContain('data-testid="playerbar-slot"');
  });

  it("wraps LayoutAppShell (not the NowPlayingOverlay sibling) in `.drplay-curtain-shell`", () => {
    expect(appShellSource).toMatch(
      /<div className="drplay-curtain-shell[^"]*">\s*<LayoutAppShell/,
    );
    // The overlay stays a sibling of the wrapper so it is never clipped.
    const wrapperEnd = appShellSource.indexOf(
      "</div>",
      appShellSource.indexOf("<LayoutAppShell"),
    );
    const overlayStart = appShellSource.indexOf("<NowPlayingOverlay");
    expect(wrapperEnd).toBeGreaterThan(-1);
    expect(overlayStart).toBeGreaterThan(wrapperEnd);
  });

  it("keeps the pre-existing S4 rule that html/body/app-root/overlay already honoured", () => {
    const body = ruleBodyFor("html.drplay-host-visible .drplay-host-clear");
    expect(body).toContain("background-color: transparent");
  });

  it("S4: theme backdrop tokens exist for light and dark (native window background source)", () => {
    // The fixed backdrop DOM is gone; the uncovered viewport during a slide is
    // the native WINDOW background synced from this token (startup/fallback).
    expect(css).toMatch(/html,\s*body\s*\{[^}]*--player-bg-solid:\s*#f3f4f6/);
    expect(css).toMatch(
      /:is\(\.dark body\)\s*\{[^}]*--player-bg-solid:\s*#121212/,
    );
  });

  it("flips the host-clear background instantly — no color-transition veil over the video rect", () => {
    // The app root opts into host transparency with `.drplay-host-clear` but
    // also carries Tailwind `transition-colors duration-300` (theme switch).
    // Without an explicit override, clearing its background-color animates
    // white/#121212 -> transparent over 300ms, painting a fading opaque veil
    // above the DComp video for the whole open/close slide and tinting the
    // frame. The base rule must remove background-color from the transition
    // list so the flip is instant in BOTH directions (adding/removing the
    // marker class is governed by the after-change transition list).
    const body = ruleBodyFor(".drplay-host-clear");
    expect(body).toContain("transition-property");
    expect(body).not.toContain("background-color");
  });
});

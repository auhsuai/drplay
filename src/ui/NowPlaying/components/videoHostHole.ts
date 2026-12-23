/** S4: custom properties carrying the host rect (CSS px, relative to <main>)
 *  that the player background layer clips its transparent hole with. Left
 *  unset they resolve to the layer's 0/0 corner => zero-size hole => opaque,
 *  which is the safe placeholder state before the first measurement. */
const STAGE_HOLE_VARS = [
  "--drplay-hole-l",
  "--drplay-hole-t",
  "--drplay-hole-r",
  "--drplay-hole-b",
] as const;

/** Fixed (non-translating) backdrop behind the sliding overlay: the hole has
 *  to be viewport-relative, because the backdrop itself never translates. */
const BACKDROP_HOLE_VARS = [
  "--drplay-backdrop-hole-l",
  "--drplay-backdrop-hole-t",
  "--drplay-backdrop-hole-r",
  "--drplay-backdrop-hole-b",
] as const;

function buildHoleClipPath(
  vars: readonly [string, string, string, string],
): string {
  const [l, t, r, b] = vars;
  return (
    "polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, " +
    `var(${l}, 0px) var(${t}, 0px), ` +
    `var(${r}, 0px) var(${t}, 0px), ` +
    `var(${r}, 0px) var(${b}, 0px), ` +
    `var(${l}, 0px) var(${b}, 0px))`
  );
}

/** Stage background layer (`<main>`-relative hole). */
export const STAGE_HOLE_CLIP_PATH = buildHoleClipPath(STAGE_HOLE_VARS);
/** Overlay backdrop layer (viewport-relative hole). */
export const BACKDROP_HOLE_CLIP_PATH = buildHoleClipPath(BACKDROP_HOLE_VARS);

/** S4: publish the host rect for both clip holes. The stage layer is an
 *  absolutely-positioned child of <main>, so its coordinates are made relative
 *  to that box — the overlay slide translates the whole subtree, and a
 *  viewport-relative rect would drift by the slide offset while a main-relative
 *  one stays exact. The fixed overlay backdrop never translates, so it gets
 *  the viewport-relative rect. */
export function publishHoleRect(box: HTMLElement, rect: DOMRect): void {
  const style = document.documentElement.style;
  const main = box.closest("main");
  if (main) {
    const origin = main.getBoundingClientRect();
    const left = Math.max(0, rect.left - origin.left);
    const top = Math.max(0, rect.top - origin.top);
    style.setProperty(STAGE_HOLE_VARS[0], `${String(left)}px`);
    style.setProperty(STAGE_HOLE_VARS[1], `${String(top)}px`);
    style.setProperty(STAGE_HOLE_VARS[2], `${String(left + rect.width)}px`);
    style.setProperty(STAGE_HOLE_VARS[3], `${String(top + rect.height)}px`);
  }
  style.setProperty(BACKDROP_HOLE_VARS[0], `${String(rect.left)}px`);
  style.setProperty(BACKDROP_HOLE_VARS[1], `${String(rect.top)}px`);
  style.setProperty(
    BACKDROP_HOLE_VARS[2],
    `${String(rect.left + rect.width)}px`,
  );
  style.setProperty(
    BACKDROP_HOLE_VARS[3],
    `${String(rect.top + rect.height)}px`,
  );
}

export function clearHoleRect(): void {
  const style = document.documentElement.style;
  for (const name of [...STAGE_HOLE_VARS, ...BACKDROP_HOLE_VARS]) {
    style.removeProperty(name);
  }
}

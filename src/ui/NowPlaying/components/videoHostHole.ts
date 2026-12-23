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

/** S4: publish the host rect for the stage clip hole. The stage layer is an
 *  absolutely-positioned child of <main>, so its coordinates are made relative
 *  to that box — the overlay slide translates the whole subtree and the hole
 *  translates with it, while the video DComp visual is positioned at its
 *  resting base rect and slid by `slide_parent`. The uncovered viewport strip
 *  shows the theme-colored native window background (no fixed DOM backdrop). */
export function publishHoleRect(box: HTMLElement, rect: DOMRect): void {
  const main = box.closest("main");
  if (!main) return;
  const origin = main.getBoundingClientRect();
  const left = Math.max(0, rect.left - origin.left);
  const top = Math.max(0, rect.top - origin.top);
  const style = document.documentElement.style;
  style.setProperty(STAGE_HOLE_VARS[0], `${String(left)}px`);
  style.setProperty(STAGE_HOLE_VARS[1], `${String(top)}px`);
  style.setProperty(STAGE_HOLE_VARS[2], `${String(left + rect.width)}px`);
  style.setProperty(STAGE_HOLE_VARS[3], `${String(top + rect.height)}px`);
}

export function clearHoleRect(): void {
  const style = document.documentElement.style;
  for (const name of STAGE_HOLE_VARS) {
    style.removeProperty(name);
  }
}

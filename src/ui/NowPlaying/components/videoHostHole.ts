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

export interface HolePhysicalRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * S4: publish the host rect for the stage clip hole from the SAME rounded
 * physical-pixel rect the DComp visual displays (`toPhysicalRect`), converted
 * back to CSS px. Raw fractional DOMRect edges and the rounded DComp edges
 * differed by up to ~1 physical pixel at fractional layout/DPR, clipping the
 * video bottom/right edge at settle.
 *
 * `relativeToMain` is true when the physical rect was derived from the
 * `<main>`-relative resting rect (native/pending slide); otherwise it is
 * viewport-relative and the `<main>` origin is subtracted here. `rect === null`
 * (collapsed box) publishes a zero-area hole.
 */
export function publishHoleRectFromPhysical(
  box: HTMLElement,
  rect: HolePhysicalRect | null,
  devicePixelRatio: number,
  relativeToMain: boolean,
): void {
  const main = box.closest("main");
  if (!relativeToMain && !main) return;
  const dpr =
    Number.isFinite(devicePixelRatio) && devicePixelRatio > 0
      ? devicePixelRatio
      : 1;
  const physical = rect ?? { x: 0, y: 0, w: 0, h: 0 };
  const width = physical.w / dpr;
  const height = physical.h / dpr;
  let left: number;
  let top: number;
  if (relativeToMain) {
    left = Math.max(0, physical.x / dpr);
    top = Math.max(0, physical.y / dpr);
  } else {
    const origin = main?.getBoundingClientRect();
    if (!origin) return;
    left = Math.max(0, physical.x / dpr - origin.left);
    top = Math.max(0, physical.y / dpr - origin.top);
  }
  const style = document.documentElement.style;
  style.setProperty(STAGE_HOLE_VARS[0], `${String(left)}px`);
  style.setProperty(STAGE_HOLE_VARS[1], `${String(top)}px`);
  style.setProperty(STAGE_HOLE_VARS[2], `${String(left + width)}px`);
  style.setProperty(STAGE_HOLE_VARS[3], `${String(top + height)}px`);
}

export function clearHoleRect(): void {
  const style = document.documentElement.style;
  for (const name of STAGE_HOLE_VARS) {
    style.removeProperty(name);
  }
}

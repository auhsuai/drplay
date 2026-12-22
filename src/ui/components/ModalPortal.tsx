import type { ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Shared backdrop shell for centred dialogs at the app's modal layer
 * (`z-[9999]`): above every piece of shell chrome (sidebar, playerbar, header)
 * and below only the ErrorBoundary fallback (`z-[10002]`).
 */
export const MODAL_BACKDROP_CLASS =
  "fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-sm";

/**
 * Centred modal overlays must render through this portal to `document.body`.
 * Tab panels (`.editor-fade-slide-in` animation with fill-mode `both`) and the
 * editor layer keep a CSS `transform`, which makes them the containing block
 * for `position: fixed` descendants. An inline backdrop was therefore trapped
 * inside the content column: the sidebar/playerbar stayed undimmed and
 * clickable. Portalling keeps `fixed inset-0` viewport-wide and on the top
 * layer, so the backdrop intercepts every pointer interaction behind it.
 */
export function ModalPortal({ children }: { children: ReactNode }) {
  return createPortal(children, document.body);
}

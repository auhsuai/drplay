// "Open the upload panel" as an event, not as a prop (P9).
//
// The menu lives inside `TopNavigationBar` (deep in the listing path) while the
// panel's open flag lives inside `UploadSurfaces` (which deliberately keeps the
// queue subscription out of `MainContent`'s render). Threading a callback from
// one to the other would mean lifting the panel flag up through `MainContent`,
// and opening the panel would then re-render the whole listing — exactly the
// churn P7 moved out of this path.
//
// One tiny pub/sub keeps both ends where they belong: the menu publishes the
// intent, `UploadSurfaces` subscribes once and flips its own local flag. Nothing
// here touches the queue, so a request can never start, stop or duplicate a job.
//
// Same shape as `uploadEvents` (the existing queue bus), just with a single
// message and no coalescing: a click is a discrete event.

type Listener = () => void;

const listeners = new Set<Listener>();

/** Asks every mounted `UploadSurfaces` to open its panel as a menu/programmatic
 *  open (not a FAB open, so the footer offers no "hide upload button"). */
export function requestUploadPanel(): void {
  // Iterate a copy: a listener may unsubscribe while running (panel unmounts).
  for (const listener of [...listeners]) listener();
}

export function subscribeUploadPanelRequest(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test hook: drops every subscriber so one test cannot wake another's panel. */
export function resetUploadPanelRequestForTests(): void {
  listeners.clear();
}

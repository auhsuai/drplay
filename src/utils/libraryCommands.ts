// "Act on the file list" as an event, not as a prop.
//
// The registry runs at the App seam (`usePlayerCommands`), which knows the
// chord but nothing about the mounted listing: how many pages it has, whether
// selection mode is on, or which overlay is currently stacked above it. That
// knowledge lives inside `MainContent`.
//
// Threading a callback from the registry down into `MainContent` would mean
// lifting the listing's own state up through App for three chords, and every
// page/selection change would then re-render the App. One tiny pub/sub keeps
// both ends where they belong: the command publishes the intent, `MainContent`
// subscribes once and applies its own guards.
//
// Nothing here touches playback or the folder list, so a request can never
// start, stop or duplicate an operation. With no subscriber the request is a
// no-op by construction (Home / Liked / Settings mount no list).
//
// Same shape as `uploadPanelRequest`, just carrying which command arrived.

export type LibraryCommand = "newFolder" | "pagePrev" | "pageNext";

type Listener = (command: LibraryCommand) => void;

const listeners = new Set<Listener>();

/** Asks every mounted listing to run `command` (no listeners = no-op). */
export function requestLibraryCommand(command: LibraryCommand): void {
  // Iterate a copy: a listener may unsubscribe while running (the list unmounts
  // in response to whatever the command triggered).
  for (const listener of [...listeners]) listener(command);
}

export function subscribeLibraryCommands(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test hook: drops every subscriber so one test cannot wake another's list. */
export function resetLibraryCommandsForTests(): void {
  listeners.clear();
}

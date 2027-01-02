import { useSyncExternalStore } from "react";

export type SportsRootTab = "matches" | "recordings";

let currentTab: SportsRootTab = "matches";
const listeners = new Set<() => void>();

export function getSportsRootTab(): SportsRootTab {
  return currentTab;
}

export function setSportsRootTab(next: SportsRootTab): void {
  if (next === currentTab) return;
  currentTab = next;
  for (const listener of listeners) listener();
}

export function subscribeSportsRootTab(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getServerTab = (): SportsRootTab => "matches";

export function useSportsRootTab(): SportsRootTab {
  return useSyncExternalStore(
    subscribeSportsRootTab,
    getSportsRootTab,
    getServerTab,
  );
}

export function __resetSportsRootTabForTests(): void {
  currentTab = "matches";
}

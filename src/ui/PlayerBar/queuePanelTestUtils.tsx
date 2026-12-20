// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { Track } from "../../types";
import { TABS } from "../../utils/driveConstants";
import { QueuePanel } from "./QueuePanel";
import type { QueuePanelProps } from "./QueuePanel";
import { usePlayerStore } from "../../store/playerStore";
import en from "../../locales/en/translation.json";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  const interpolate = (value: string, options: unknown): string =>
    typeof options === "object" && options !== null
      ? value.replace(/\{\{(\w+)\}\}/g, (match, token: string) => {
          const replacement = (options as Record<string, unknown>)[token];
          return typeof replacement === "string" ||
            typeof replacement === "number"
            ? String(replacement)
            : match;
        })
      : value;
  return {
    // Reached transitively through utils/pins -> syncSettings -> i18n when
    // MoreMenu imports the pin item; the real i18n init calls .use() on this.
    initReactI18next: { type: "3rdParty", init: () => undefined },
    useTranslation: () => ({
      // i18next parity for the shapes used here: plural suffix by count +
      // {{var}} interpolation (the queue renders counts via t(key, {count})).
      t: (key: string, options?: unknown): string => {
        const count =
          typeof options === "object" && options !== null
            ? (options as { count?: unknown }).count
            : undefined;
        const resolved =
          (typeof count === "number"
            ? resolveKey(`${key}_${count === 1 ? "one" : "other"}`)
            : undefined) ?? resolveKey(key);
        if (resolved !== undefined) return interpolate(resolved, options);
        return typeof options === "string" ? options : key;
      },
    }),
  };
});

// jsdom has no layout, so the real virtualizer reports an empty range and
// renders nothing. Mock it to render every item — virtualization itself is
// covered by the MainContent windowing tests; here the rows are the subject.
// Start/total stride mirrors QUEUE_ROW_HEIGHT (QueueRow) — bump together.
// scrollToIndex is shared across the per-render virtualizer objects so the
// keyboard model (QL-1) can be asserted on its calls.
const scrollToIndexSpy = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(
    ({
      count,
      getItemKey,
    }: {
      count: number;
      getItemKey?: (index: number) => string | number;
    }) => ({
      getVirtualItems: () =>
        Array.from({ length: count }, (_, index) => ({
          index,
          key: getItemKey ? getItemKey(index) : index,
          start: index * 84,
        })),
      getTotalSize: () => count * 84,
      measureElement: vi.fn(),
      scrollToIndex: scrollToIndexSpy,
    }),
  ),
}));

// queueOps persists through the kv store; the DB is out of scope here.
vi.mock("../../db/kv", () => ({
  set: vi.fn(() => Promise.resolve()),
}));

// MoreMenu's playlist submenu loads playlists from IndexedDB when a track
// menu opens; the DB is out of scope here (the menu's own suite covers it).
vi.mock("../../utils/playlists", () => ({
  getPlaylists: vi.fn(() => Promise.resolve([])),
  addTrackToPlaylist: vi.fn(() => Promise.resolve()),
}));

export function makeTrack(id: string, over: Partial<Track> = {}): Track {
  return {
    id,
    title: `Song ${id}`,
    artist: `Artist ${id}`,
    streamUrl: `/drive-stream/${id}`,
    queueItemId: `q-${id}`,
    ...over,
  };
}

export const T1 = makeTrack("t1");
export const T2 = makeTrack("t2");
export const T3 = makeTrack("t3");

export function seedQueue(): void {
  usePlayerStore.setState({
    playbackQueue: [T1, T2, T3],
    originalQueue: [T1, T2, T3],
    currentTrack: T2,
    playMode: "normal",
  });
}

export function makeProps(open: boolean): QueuePanelProps {
  return {
    open,
    onClose: vi.fn(),
    onSelectTrack: vi.fn(),
    activeTab: TABS.home,
  };
}

export function renderPanel(open = true) {
  const props = makeProps(open);
  const view = render(<QueuePanel {...props} />);
  return { props, view };
}

export function rowFor(title: string): HTMLElement {
  const row = screen.getByText(title).closest('[data-testid="queue-row"]');
  expect(row).not.toBeNull();
  return row as HTMLElement;
}

beforeEach(() => {
  scrollToIndexSpy.mockClear();
  seedQueue();
});

afterEach(() => {
  cleanup();
  usePlayerStore.setState({
    playbackQueue: [],
    originalQueue: [],
    currentTrack: null,
    playMode: "normal",
  });
});

export const __hoisted = () => ({ scrollToIndexSpy });

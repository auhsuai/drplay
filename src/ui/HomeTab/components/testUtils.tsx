// @vitest-environment jsdom
import { vi } from "vitest";

import en from "../../../locales/en/translation.json";
import type { Track } from "../../../types";
import type { RecentItem } from "../recentView";

// react-i18next has no initialized instance in the node test env (i18n.ts
// touches localStorage at import time), so we stub useTranslation to return
// the defaultValue passed to t().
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
  return {
    useTranslation: () => ({
      t: (key: string, defaultValue?: string) =>
        resolveKey(key) ?? defaultValue ?? key,
    }),
  };
});

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        index: i,
        key: i,
        size: 92,
        start: i * 92,
      })),
    getTotalSize: () => count * 92,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
    containerRef: { current: document.createElement("div") },
  })),
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
}));

vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set<string>(),
}));

vi.mock("../../MainContent/components/SongCard", () => ({
  // The mock surfaces the two cells the header must align with: the item id
  // (order assertions) and the Date cell content (real-date display). The
  // date format mirrors SongCard's formatModifiedDate (locale day-first,
  // 2-digit, "—" for missing/malformed) without importing the real component
  // (whose metadata/effect deps are out of this slice's scope).
  SongCard: ({
    item,
    columnsConfig,
  }: {
    item: { id: string; modifiedTime?: string; sourceKind?: string };
    columnsConfig?: {
      metadataFields?: readonly string[];
      optionalColumns?: readonly {
        field: string | null;
        visible: boolean;
      }[];
    };
  }) => {
    let dateText = "—";
    if (item.modifiedTime) {
      const parsed = new Date(item.modifiedTime);
      if (!Number.isNaN(parsed.getTime())) {
        dateText = parsed.toLocaleDateString(undefined, {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
        });
      }
    }
    return (
      <div
        data-testid="song-card"
        data-item-id={item.id}
        data-source-kind={item.sourceKind ?? ""}
        data-metadata-fields={(columnsConfig?.metadataFields ?? []).join(",")}
        data-optional-columns={(columnsConfig?.optionalColumns ?? [])
          .filter((slot) => slot.visible && slot.field !== null)
          .map((slot) => slot.field)
          .join(",")}
      >
        <span data-testid="card-date">{dateText}</span>
      </div>
    );
  },
}));

export function makeTrack(id: string, title: string, size?: number): Track {
  return { id, title, artist: "", streamUrl: "", size };
}

// RecentItem = Track + optional real view date (epoch ms) — see recentView.ts.
export function makeDated(
  id: string,
  title: string,
  viewDate?: number,
  size?: number,
): RecentItem {
  return { id, title, artist: "", streamUrl: "", size, viewDate };
}

export const SORT_OPTIONS = [
  "name",
  "name desc",
  "modifiedTime",
  "modifiedTime desc",
  "size",
  "size desc",
];

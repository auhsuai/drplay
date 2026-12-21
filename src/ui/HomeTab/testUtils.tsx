import { beforeEach, vi } from "vitest";
import en from "../../locales/en/translation.json";
import type { Track, UserProfile } from "../../types";
import type { DriveFile } from "../../db/db";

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
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
      i18n: { language: "en" },
    }),
  };
});

vi.mock("lucide-react", () => {
  const icons = [
    "Clock",
    "Sparkles",
    "Folder",
    "Repeat",
    "PlusCircle",
    "ChevronRight",
    "Pin",
  ];
  const Stub = () => null;
  return Object.fromEntries(icons.map((n) => [n, Stub]));
});

vi.mock("../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => mocks.pinnedIds,
}));

const mocks = vi.hoisted(() => ({
  pinnedIds: new Set<string>(),
  getRecentlyPlayedWithDates: vi.fn(),
  getHeavyRotation: vi.fn(),
  getRandomDiscoveries: vi.fn(),
  getMostVisitedFolders: vi.fn(),
  dbFilesToArray: vi.fn(),
  captureError: vi.fn(),
  prefetchVisibleTracks: vi.fn(),
  FullRecentViewSpy: vi.fn((props: FullRecentViewProps) => {
    void props;
    return null;
  }),
}));

vi.mock("../../utils/history", () => ({
  getRecentlyPlayedWithDates: mocks.getRecentlyPlayedWithDates,
  getHeavyRotation: mocks.getHeavyRotation,
  getRandomDiscoveries: mocks.getRandomDiscoveries,
  getMostVisitedFolders: mocks.getMostVisitedFolders,
}));
vi.mock("../../db/db", () => ({
  db: {
    files: {
      where: () => ({
        equals: () => ({ toArray: mocks.dbFilesToArray }),
      }),
    },
  },
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: mocks.prefetchVisibleTracks,
}));
vi.mock("../../hooks/useResponsiveItems", () => ({
  useResponsiveItems: () => 5,
}));
// Child components pull in metadata fetching / virtualized lists — stand-ins
// keep the HomeTab slice under test focused on section-level behavior. The
// PremiumCard stub renders the track title so data assertions stay readable,
// wires onClick to onPlay so card clicks are testable, and marks overlay cards
// with a distinct data-testid + data-overlay so "View All" behavior can be
// asserted without importing the real (metadata-fetching) component.
vi.mock("./components/PremiumCard", () => ({
  PremiumCard: ({
    track,
    onPlay,
    isOverlayBtn,
  }: {
    track: Track;
    onPlay: () => void;
    isOverlayBtn?: boolean;
  }) => (
    <div
      data-testid={isOverlayBtn ? "premium-card-overlay" : "premium-card"}
      data-overlay={isOverlayBtn ? "true" : undefined}
      role="button"
      tabIndex={0}
      onClick={onPlay}
      onKeyDown={onPlay}
    >
      {track.title}
    </div>
  ),
}));
vi.mock("./components/FullRecentView", () => ({
  FullRecentView: (props: FullRecentViewProps) =>
    mocks.FullRecentViewSpy(props),
}));

export interface HomeTabProps {
  onPlay: (track: Track, contextQueue?: Track[]) => void;
  onOpenFolder: (id: string, name: string) => void;
  token: string | null;
  userProfile?: UserProfile;
  currentTrack?: Track | null;
  isActive?: boolean;
}

export interface FullRecentViewProps {
  recent: Track[];
  title?: string;
  onBack: () => void;
  onPlay: (track: Track, ctx: Track[]) => void;
  token: string | null;
  currentTrack?: Track | null;
}

export function baseProps(over: Partial<HomeTabProps> = {}): HomeTabProps {
  return {
    onPlay: () => {},
    onOpenFolder: () => {},
    token: "tok-1",
    ...over,
  };
}

beforeEach(() => {
  mocks.pinnedIds = new Set<string>();
});

// db.files mirror row (the shape useHomeData reads now, per db.ts DriveFile).
export function mirrorRow(over: Partial<DriveFile> = {}): DriveFile {
  return {
    id: "f-1",
    name: "Song.mp3",
    mimeType: "audio/mpeg",
    parentId: "root",
    size: 1024,
    modifiedTime: "2026-01-01T00:00:00Z",
    trashed: false,
    isFolder: false,
    userEmail: "default",
    ...over,
  };
}

export const DRIVE_FILES_CHANGED = "drive-files-changed";

export const __hoisted = () => ({ mocks });

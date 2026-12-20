// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import i18next from "i18next";
import en from "../../../locales/en/translation.json";

/**
 * The dialog is driven ONLY through the player-UI bus, so the test exercises
 * the same seam the three menu entry points use: emit an event, assert what the
 * user sees. No props are involved, which is exactly the production wiring.
 */

const repo = vi.hoisted(() => ({
  listSegmentsForScope: vi.fn(),
  saveSegment: vi.fn(),
  setSegmentEnabled: vi.fn(),
  softDeleteSegment: vi.fn(),
}));
vi.mock("../../../utils/skipSegments/repository", () => repo);

const toast = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("../../../utils/simpleToast", () => toast);

/** Playhead/duration are mocks: the editor must never read the real engine. */
const audio = vi.hoisted(() => ({
  getCurrentTime: vi.fn(() => 42.5),
  getDuration: vi.fn(() => 600),
  on: vi.fn(() => () => undefined),
}));
vi.mock("../../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audio },
}));

/** Only the scope-title lookup reads Dexie (the name the header shows). */
const filesTable = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../../../db/db", () => ({ db: { files: { get: filesTable.get } } }));

const errorLog = vi.hoisted(() => ({ captureError: vi.fn() }));
vi.mock("../../../utils/errorLog", () => errorLog);

vi.mock("react-i18next", () => {
  // Resolve against the shipped en resources so the assertions read real copy.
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
      t: (key: string, options?: Record<string, unknown> | string): string => {
        const template = resolveKey(key);
        if (template === undefined) {
          return typeof options === "string" ? options : key;
        }
        if (typeof options !== "object") return template;
        return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
          const value = options[name];
          return typeof value === "string" || typeof value === "number"
            ? String(value)
            : "";
        });
      },
    }),
  };
});

import { emitPlayerUi } from "../../../player/playerUiBus";
import { usePlayerStore } from "../../../store/playerStore";
import { useSkipSegmentsStore } from "../../../store/skipSegmentsStore";
import type { SkipSegment } from "../../../utils/skipSegments/types";
import { SkipSegmentsDialog } from "./index";

const FILE_SCOPE = { kind: "file", trackId: "track-1" } as const;
const FOLDER_SCOPE = { kind: "folder", folderId: "folder-1" } as const;

function makeSegment(overrides: Partial<SkipSegment> = {}): SkipSegment {
  return {
    id: "seg-1",
    scope: FILE_SCOPE,
    start: 10,
    end: 25,
    category: "intro",
    label: undefined,
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function makeTrack(
  id: string,
  title: string,
): { id: string; title: string; artist: string; streamUrl: string } {
  return { id, title, artist: "Artist", streamUrl: "https://x/stream" };
}

async function openDialog(
  scope: typeof FILE_SCOPE | typeof FOLDER_SCOPE,
): Promise<void> {
  act(() => {
    emitPlayerUi("skip-segments", { scope });
  });
  await waitFor(() => {
    expect(screen.getByTestId("skip-segments-dialog")).toBeTruthy();
  });
}

function dialog(): HTMLElement {
  return screen.getByTestId("skip-segments-dialog");
}

function rows(): HTMLElement[] {
  return screen.queryAllByTestId("skip-segments-row");
}

// Category labels are resolved through the i18next SINGLETON (the label map is
// typed as plain strings, so it cannot go through the typed hook), so the real
// instance must know the shipped resources.
beforeAll(async () => {
  await i18next.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  repo.listSegmentsForScope.mockResolvedValue([]);
  repo.saveSegment.mockResolvedValue({
    ok: true,
    segment: makeSegment({ id: "new-seg" }),
  });
  repo.setSegmentEnabled.mockResolvedValue(true);
  repo.softDeleteSegment.mockResolvedValue(true);
  filesTable.get.mockResolvedValue(undefined);
  audio.getCurrentTime.mockReturnValue(42.5);
  audio.getDuration.mockReturnValue(600);
  usePlayerStore.setState({ currentTrack: null });
  render(<SkipSegmentsDialog />);
});

afterEach(() => {
  cleanup();
  usePlayerStore.setState({ currentTrack: null });
});

describe("SkipSegmentsDialog - open/close through the player-UI bus", () => {
  it("renders nothing until a skip-segments event arrives", () => {
    expect(screen.queryByTestId("skip-segments-dialog")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("names the file scope from the playing track and loads its segments", async () => {
    usePlayerStore.setState({ currentTrack: makeTrack("track-1", "My Song") });
    repo.listSegmentsForScope.mockResolvedValue([makeSegment()]);

    await openDialog(FILE_SCOPE);

    expect(repo.listSegmentsForScope).toHaveBeenCalledWith(FILE_SCOPE);
    expect(dialog().textContent).toContain("Applies to My Song");
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });
  });

  it("falls back to the stored file name when another file is edited", async () => {
    filesTable.get.mockResolvedValue({ id: "track-1", name: "Other File.mp3" });

    await openDialog(FILE_SCOPE);

    await waitFor(() => {
      expect(dialog().textContent).toContain("Applies to Other File.mp3");
    });
  });

  it("explains that a folder scope also covers its subfolders", async () => {
    filesTable.get.mockResolvedValue({ id: "folder-1", name: "Series" });

    await openDialog(FOLDER_SCOPE);

    await waitFor(() => {
      expect(dialog().textContent).toContain(
        "Applies to Series and its subfolders",
      );
    });
  });

  it("closes on Escape", async () => {
    await openDialog(FILE_SCOPE);

    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });

    expect(screen.queryByTestId("skip-segments-dialog")).toBeNull();
  });

  it("closes on a backdrop click but not on a click inside the panel", async () => {
    await openDialog(FILE_SCOPE);

    fireEvent.click(dialog());
    expect(screen.queryByTestId("skip-segments-dialog")).not.toBeNull();

    fireEvent.click(screen.getByTestId("skip-segments-backdrop"));
    expect(screen.queryByTestId("skip-segments-dialog")).toBeNull();
  });

  it("reopens on a second event after being closed", async () => {
    await openDialog(FILE_SCOPE);
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(screen.queryByTestId("skip-segments-dialog")).toBeNull();

    await openDialog(FOLDER_SCOPE);

    expect(repo.listSegmentsForScope).toHaveBeenLastCalledWith(FOLDER_SCOPE);
  });

  it("ignores a slow NAME read whose open has been superseded", async () => {
    // A stale open's name read resolves only after a newer open has painted.
    // That stale session must not then continue into its own list read and
    // overwrite the newer scope's rows.
    let releaseStaleName: (value: {
      id: string;
      name: string;
    }) => void = () => {};
    filesTable.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseStaleName = resolve;
        }),
    );
    filesTable.get.mockResolvedValue(undefined);
    repo.listSegmentsForScope.mockResolvedValue([]);

    await openDialog(FILE_SCOPE);
    await openDialog(FOLDER_SCOPE);
    await waitFor(() => {
      expect(dialog().textContent).toContain("Applies to folder-1");
    });

    // The stale open now resumes and would paint its own rows / name.
    releaseStaleName({ id: "track-1", name: "Stale Name" });
    await waitFor(() => {
      expect(rows()).toHaveLength(0);
    });

    expect(dialog().textContent).toContain("Applies to folder-1");
    expect(dialog().textContent).not.toContain("Stale Name");
  });
});

describe("SkipSegmentsDialog - list", () => {
  it("shows the empty state when the scope holds no segments", async () => {
    await openDialog(FILE_SCOPE);

    await waitFor(() => {
      expect(dialog().textContent).toContain(en.skip_segments.dialog.empty);
    });
  });

  it("renders one row per segment, sorted, with times and the category dot", async () => {
    repo.listSegmentsForScope.mockResolvedValue([
      makeSegment({ id: "late", start: 120, end: 150, category: "sponsor" }),
      makeSegment({ id: "early", start: 5, end: 20, category: "intro" }),
    ]);

    await openDialog(FILE_SCOPE);

    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
    const [first, second] = rows();
    expect(first?.textContent).toContain("0:05");
    expect(first?.textContent).toContain("0:20");
    expect(first?.textContent).toContain(en.skip_segments.category.intro);
    expect(second?.textContent).toContain(en.skip_segments.category.sponsor);
    // The colour dot carries the shared category class, never a new one.
    expect(
      first?.querySelector(".bg-amber-400, .dark\\:bg-amber-300"),
    ).not.toBeNull();
  });

  it("prefers a custom label over the category name", async () => {
    repo.listSegmentsForScope.mockResolvedValue([
      makeSegment({ label: "Cold open" }),
    ]);

    await openDialog(FILE_SCOPE);

    await waitFor(() => {
      expect(dialog().textContent).toContain("Cold open");
    });
  });

  it("badges a row the file's own chapters currently outrank", async () => {
    usePlayerStore.setState({ currentTrack: makeTrack("track-1", "My Song") });
    const segment = makeSegment({ id: "suppressed-row", start: 10, end: 20 });
    repo.listSegmentsForScope.mockResolvedValue([segment]);
    // The store's per-track suppression belongs to the file that is LOADING.
    useSkipSegmentsStore.setState({
      loadedTrackId: "track-1",
      chapterSuppressedSegments: [{ ...segment, source: "file" }],
    });

    await openDialog(FILE_SCOPE);

    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });
    // A band missing from the rail needs an explanation ON the row that lost it;
    // the row itself stays visible, editable and enabled.
    expect(
      screen.getByTestId(`skip-segments-suppressed-${segment.id}`).textContent,
    ).toBe(en.skip_segments.dialog.suppressed_by_chapter);
    expect(rows()[0]?.textContent).toContain(en.skip_segments.category.intro);
  });

  it("shows no badge when the open scope is not the track that is loading", async () => {
    // A folder scope: the suppression we computed describes a FILE, so claiming
    // it here would badge rows we never evaluated.
    repo.listSegmentsForScope.mockResolvedValue([makeSegment()]);
    useSkipSegmentsStore.setState({
      loadedTrackId: "track-1",
      chapterSuppressedSegments: [
        { ...makeSegment({ id: "segment-1" }), source: "file" },
      ],
    });

    await openDialog(FOLDER_SCOPE);

    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });
    expect(
      screen.queryByTestId("skip-segments-suppressed-segment-1"),
    ).toBeNull();
  });
});

describe("SkipSegmentsDialog - save", () => {
  function fillForm(start: string, end: string): void {
    fireEvent.change(screen.getByTestId("skip-segments-start"), {
      target: { value: start },
    });
    fireEvent.change(screen.getByTestId("skip-segments-end"), {
      target: { value: end },
    });
  }

  it("parses the typed times and saves with the scope, category and label", async () => {
    await openDialog(FILE_SCOPE);

    fillForm("1:30", "2:00");
    fireEvent.change(screen.getByTestId("skip-segments-label"), {
      target: { value: "  Mid-roll  " },
    });
    fireEvent.click(screen.getByTestId("skip-segments-save"));

    await waitFor(() => {
      expect(repo.saveSegment).toHaveBeenCalledWith(
        {
          scope: FILE_SCOPE,
          start: 90,
          end: 120,
          category: "intro",
          label: "Mid-roll",
          enabled: true,
        },
        undefined,
      );
    });
    expect(toast.showSuccessToast).toHaveBeenCalledWith(
      en.skip_segments.dialog.saved,
    );
    // A save re-reads the scope so the list can never drift from storage.
    await waitFor(() => {
      expect(repo.listSegmentsForScope).toHaveBeenCalledTimes(2);
    });
  });

  it("blocks an overlapping range, keeps the typed input and never saves", async () => {
    repo.listSegmentsForScope.mockResolvedValue([makeSegment()]);
    await openDialog(FILE_SCOPE);
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });

    fillForm("0:15", "0:30");
    fireEvent.click(screen.getByTestId("skip-segments-save"));

    expect(repo.saveSegment).not.toHaveBeenCalled();
    expect(toast.showErrorToast).toHaveBeenCalledWith(
      en.skip_segments.error.overlap,
    );
    expect(
      screen.getByTestId<HTMLInputElement>("skip-segments-start").value,
    ).toBe("0:15");
  });

  it("reports a repository rejection and keeps the form open", async () => {
    repo.saveSegment.mockResolvedValue({ ok: false, reason: "persistence" });
    await openDialog(FILE_SCOPE);

    fillForm("0:10", "0:20");
    fireEvent.click(screen.getByTestId("skip-segments-save"));

    await waitFor(() => {
      expect(toast.showErrorToast).toHaveBeenCalledWith(
        en.skip_segments.error.persistence,
      );
    });
    expect(screen.getByTestId("skip-segments-form")).toBeTruthy();
    expect(
      screen.getByTestId<HTMLInputElement>("skip-segments-end").value,
    ).toBe("0:20");
  });

  it("maps a cross-field rejection to its own message", async () => {
    await openDialog(FILE_SCOPE);

    fillForm("0:30", "0:10");
    fireEvent.click(screen.getByTestId("skip-segments-save"));

    expect(repo.saveSegment).not.toHaveBeenCalled();
    expect(toast.showErrorToast).toHaveBeenCalledWith(
      en.skip_segments.error.end_not_after_start,
    );
  });

  it("rejects unparsable text before talking to the repository", async () => {
    await openDialog(FILE_SCOPE);

    fillForm("abc", "2:00");
    fireEvent.click(screen.getByTestId("skip-segments-save"));

    expect(repo.saveSegment).not.toHaveBeenCalled();
    expect(toast.showErrorToast).toHaveBeenCalledWith(
      en.skip_segments.error.invalid_time,
    );
  });

  it("reports a range past the known duration", async () => {
    audio.getDuration.mockReturnValue(60);
    await openDialog(FILE_SCOPE);

    fillForm("0:10", "2:00");
    fireEvent.click(screen.getByTestId("skip-segments-save"));

    expect(repo.saveSegment).not.toHaveBeenCalled();
    expect(toast.showErrorToast).toHaveBeenCalledWith(
      en.skip_segments.error.beyond_duration,
    );
  });

  it("skips the duration rule while the metadata duration is still 0", async () => {
    // Duration 0 = metadata not loaded: the rail skips its duration-dependent
    // work in exactly that case, and the editor must not invent a bound.
    audio.getDuration.mockReturnValue(0);
    await openDialog(FILE_SCOPE);

    fillForm("0:10", "0:20");
    fireEvent.click(screen.getByTestId("skip-segments-save"));

    await waitFor(() => {
      expect(repo.saveSegment).toHaveBeenCalledTimes(1);
    });
  });

  it("fills a field from the playhead", async () => {
    await openDialog(FILE_SCOPE);

    fireEvent.click(screen.getByTestId("skip-segments-use-current-start"));

    expect(
      screen.getByTestId<HTMLInputElement>("skip-segments-start").value,
    ).toBe("0:42");
  });

  it("re-validates an edited row without colliding with itself", async () => {
    repo.listSegmentsForScope.mockResolvedValue([makeSegment()]);
    await openDialog(FILE_SCOPE);
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });

    fireEvent.click(screen.getByTestId("skip-segments-edit-seg-1"));
    fireEvent.change(screen.getByTestId("skip-segments-end"), {
      target: { value: "0:40" },
    });
    fireEvent.click(screen.getByTestId("skip-segments-save"));

    await waitFor(() => {
      expect(repo.saveSegment).toHaveBeenCalledWith(
        expect.objectContaining({ start: 10, end: 40, label: undefined }),
        "seg-1",
      );
    });
  });
});

describe("SkipSegmentsDialog - toggle and delete", () => {
  it("writes the toggle through the repository and reflects the result", async () => {
    repo.listSegmentsForScope.mockResolvedValue([makeSegment()]);
    await openDialog(FILE_SCOPE);
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });

    fireEvent.click(screen.getByTestId("skip-segments-toggle-seg-1"));

    await waitFor(() => {
      expect(repo.setSegmentEnabled).toHaveBeenCalledWith("seg-1", false);
    });
    await waitFor(() => {
      expect(
        screen.getByTestId<HTMLInputElement>("skip-segments-toggle-seg-1")
          .checked,
      ).toBe(false);
    });
  });

  it("asks for confirmation before soft-deleting", async () => {
    repo.listSegmentsForScope.mockResolvedValue([makeSegment()]);
    await openDialog(FILE_SCOPE);
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });

    fireEvent.click(screen.getByTestId("skip-segments-delete-seg-1"));
    expect(screen.getByText(en.skip_segments.dialog.delete_title)).toBeTruthy();
    expect(repo.softDeleteSegment).not.toHaveBeenCalled();

    // Escape belongs to the confirm layer while it is open: the editor behind
    // it must survive (APG dialog-modal, one owner per key press).
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(screen.queryByText(en.skip_segments.dialog.delete_title)).toBeNull();
    expect(screen.getByTestId("skip-segments-dialog")).toBeTruthy();

    fireEvent.click(screen.getByTestId("skip-segments-delete-seg-1"));
    const confirmLayer = within(
      screen.getByRole("dialog", {
        name: en.skip_segments.dialog.delete_title,
      }),
    );
    fireEvent.click(
      confirmLayer.getByRole("button", { name: en.common.delete }),
    );

    await waitFor(() => {
      expect(repo.softDeleteSegment).toHaveBeenCalledWith("seg-1");
    });
  });
});

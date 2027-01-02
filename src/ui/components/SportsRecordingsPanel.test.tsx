// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";

const invokeMock = vi.hoisted(() => vi.fn());
const openDialogMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialogMock }));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>): string => {
      let acc: unknown = en;
      for (const part of key.split(".")) {
        acc =
          typeof acc === "object" && acc !== null
            ? (acc as Record<string, unknown>)[part]
            : undefined;
      }
      let value = typeof acc === "string" ? acc : key;
      if (options !== undefined) {
        for (const [name, replacement] of Object.entries(options)) {
          value = value.split(`{{${name}}}`).join(String(replacement));
        }
      }
      return value;
    },
  }),
}));

import { __resetSportsRecordingStoreForTests } from "../../store/sportsRecordingStore";
import type { Track } from "../../types";
import { SportsRecordingsPanel } from "./SportsRecordingsPanel";

function saved(overrides: Record<string, unknown> = {}) {
  return {
    path: "D:\\Rec\\2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts",
    fileName: "2027-01-02 Man Utd vs Arsenal - VN-GaVang.ts",
    displayName: "2027-01-02 Man Utd vs Arsenal - VN-GaVang",
    matchName: "Man Utd vs Arsenal",
    homeTeam: "Man Utd",
    awayTeam: "Arsenal",
    leagueName: "Premier League",
    scoreHome: 2,
    scoreAway: 1,
    sourceName: "VN-GaVang",
    language: "vi",
    date: "2027-01-02",
    year: 2027,
    durationMs: 3_725_000,
    sizeBytes: 2 * 1024 * 1024,
    incomplete: false,
    ...overrides,
  };
}

function listPayload(
  recordings: unknown[] = [saved()],
  overrides: Record<string, unknown> = {},
) {
  return {
    recordings,
    totalSizeBytes: 2 * 1024 * 1024,
    directory: "D:\\Rec",
    freeBytes: 10 * 1024 * 1024 * 1024,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetSportsRecordingStoreForTests();
});

afterEach(() => {
  cleanup();
});

describe("SportsRecordingsPanel", () => {
  it("renders saved recordings with incomplete badge and plays on click", async () => {
    const partial = saved({
      path: "D:\\Rec\\2026-12-25 Việt Nam vs Thái Lan - EN-Sky.ts.part",
      fileName: "2026-12-25 Việt Nam vs Thái Lan - EN-Sky.ts.part",
      displayName: "2026-12-25 Việt Nam vs Thái Lan - EN-Sky",
      matchName: "Việt Nam vs Thái Lan",
      sourceName: "EN-Sky",
      incomplete: true,
    });
    invokeMock.mockResolvedValueOnce(
      listPayload([saved(), partial], { totalSizeBytes: 4 * 1024 * 1024 }),
    );
    const onPlay = vi.fn<(track: Track) => void>();
    render(<SportsRecordingsPanel onPlay={onPlay} />);

    await waitFor(() => {
      expect(screen.getAllByTestId("sports-recording-row")).toHaveLength(2);
    });
    expect(screen.getByTestId("sports-recordings-total").textContent).toContain(
      "4 MB",
    );
    expect(screen.getByTestId("sports-recordings-free").textContent).toContain(
      "10 GB",
    );
    expect(screen.getAllByTestId("sports-recording-incomplete")).toHaveLength(
      1,
    );
    expect(
      screen.getAllByTestId("sports-recording-incomplete")[0]?.textContent,
    ).toBe(en.sports.recordings.incomplete);

    fireEvent.click(
      screen.getAllByTestId("sports-recording-play")[0] as HTMLElement,
    );
    expect(onPlay).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Man Utd vs Arsenal",
        streamUrl: saved().path,
      }),
    );
    expect(onPlay.mock.calls[0]?.[0].sportsRecording?.path).toBe(saved().path);
  });

  it("deletes a recording only after confirmation", async () => {
    invokeMock
      .mockResolvedValueOnce(listPayload())
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(listPayload([]));
    render(<SportsRecordingsPanel onPlay={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-recording-row")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("sports-recording-delete"));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: en.sports.recordings.delete,
      }),
    );

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "sports_recordings_saved_delete",
        { path: saved().path },
      );
    });
    await waitFor(() => {
      expect(screen.queryByTestId("sports-recording-row")).toBeNull();
    });
  });

  it("changes the recordings directory from the folder picker", async () => {
    openDialogMock.mockResolvedValueOnce("E:\\NewRecordings");
    invokeMock.mockImplementation((command: string) => {
      if (command === "sports_recordings_saved_list") {
        return Promise.resolve(listPayload());
      }
      if (command === "sports_recordings_set_directory") {
        return Promise.resolve({
          recordingsDir: "E:\\NewRecordings",
          freeBytes: 5 * 1024 * 1024 * 1024,
        });
      }
      return Promise.resolve(undefined);
    });
    render(<SportsRecordingsPanel onPlay={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-recording-row")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("sports-recordings-change-dir"));
    await waitFor(() => {
      expect(openDialogMock).toHaveBeenCalledWith(
        expect.objectContaining({ directory: true, multiple: false }),
      );
      expect(invokeMock).toHaveBeenCalledWith(
        "sports_recordings_set_directory",
        { directory: "E:\\NewRecordings" },
      );
    });
  });
});

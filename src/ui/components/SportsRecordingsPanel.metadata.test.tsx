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
    t: (key: string, options?: Record<string, unknown>) => {
      let acc: unknown = en;
      for (const part of key.split(".")) {
        acc =
          typeof acc === "object" && acc !== null
            ? (acc as Record<string, unknown>)[part]
            : undefined;
      }
      let value = typeof acc === "string" ? acc : key;
      for (const [name, replacement] of Object.entries(options ?? {})) {
        value = value.split(`{{${name}}}`).join(String(replacement));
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

function listPayload(recordings: unknown[] = [saved()]) {
  return {
    recordings,
    totalSizeBytes: 2 * 1024 * 1024,
    directory: "D:\\Rec",
    freeBytes: 10 * 1024 * 1024 * 1024,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetSportsRecordingStoreForTests();
});

afterEach(() => {
  cleanup();
});

describe("SportsRecordingsPanel metadata rows", () => {
  it("shows score, source, duration, size and language badge; replay is a local seekable VOD track", async () => {
    invokeMock.mockResolvedValueOnce(listPayload());
    const onPlay = vi.fn<(track: Track) => void>();
    render(<SportsRecordingsPanel onPlay={onPlay} />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-recording-row")).toBeInTheDocument();
    });
    expect(screen.getByTestId("sports-recording-score").textContent).toBe(
      "2 - 1",
    );
    expect(screen.getByTestId("sports-recording-language").textContent).toBe(
      "VN",
    );
    const row = screen.getByTestId("sports-recording-row");
    expect(row.textContent).toContain("VN-GaVang");
    expect(row.textContent).toContain("1:02:05");
    expect(row.textContent).toContain("2 MB");

    fireEvent.click(screen.getByTestId("sports-recording-play"));
    const track = onPlay.mock.calls[0]?.[0];
    expect(track?.sports).toBeUndefined();
    expect(track?.sportsRecording?.path).toBe(saved().path);
    expect(track?.streamUrl).toBe(saved().path);
  });

  it("offers delete from the row context menu and asks for confirmation", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "sports_recordings_saved_delete") {
        return Promise.resolve(undefined);
      }
      return Promise.resolve(listPayload());
    });
    render(<SportsRecordingsPanel onPlay={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-recording-row")).toBeInTheDocument();
    });
    fireEvent.contextMenu(screen.getByTestId("sports-recording-row"), {
      clientX: 40,
      clientY: 50,
    });
    expect(screen.getByTestId("sports-context-menu")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("sports-context-item-delete"));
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
  });
});

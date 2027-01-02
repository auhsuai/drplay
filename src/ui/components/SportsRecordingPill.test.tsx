// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";

const invokeMock = vi.hoisted(() => vi.fn());
const toastMocks = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../../utils/simpleToast", () => toastMocks);
vi.mock("i18next", () => ({
  default: {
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
          value = value.replace(`{{${name}}}`, String(replacement));
        }
      }
      return value;
    },
  },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string): string => {
      let acc: unknown = en;
      for (const part of key.split(".")) {
        acc =
          typeof acc === "object" && acc !== null
            ? (acc as Record<string, unknown>)[part]
            : undefined;
      }
      return typeof acc === "string" ? acc : key;
    },
  }),
}));

import {
  __resetSportsRecordingStoreForTests,
  useSportsRecordingStore,
} from "../../store/sportsRecordingStore";
import { SportsRecordingPill } from "./SportsRecordingPill";

function recording(overrides: Record<string, unknown> = {}) {
  return {
    recordingId: "rec_1",
    matchId: "m1",
    matchName: "Man Utd vs Arsenal",
    sourceId: "ss_a",
    sourceName: "VN-GaVang",
    language: "vi" as const,
    elapsedMs: 125_000,
    size: 3 * 1024 * 1024,
    status: "recording" as const,
    diskLow: false,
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

describe("SportsRecordingPill", () => {
  it("renders nothing when no recording is active", () => {
    render(<SportsRecordingPill />);
    expect(screen.queryByTestId("sports-recording-pill")).toBeNull();
  });

  it("shows match, elapsed, size and stops one recording", async () => {
    useSportsRecordingStore.setState({ recordings: [recording()] });
    invokeMock.mockResolvedValueOnce(undefined);
    render(<SportsRecordingPill />);
    expect(screen.getByTestId("sports-recording-pill-name").textContent).toBe(
      "Man Utd vs Arsenal",
    );
    expect(
      screen.getByTestId("sports-recording-pill-elapsed").textContent,
    ).toBe("2:05");
    expect(screen.getByTestId("sports-recording-pill-size").textContent).toBe(
      "3 MB",
    );
    fireEvent.click(screen.getByTestId("sports-recording-pill-stop"));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("sports_recording_stop", {
        recordingId: "rec_1",
      });
    });
  });

  it("merges multiple active matches into one pill with one stop button each", async () => {
    useSportsRecordingStore.setState({
      recordings: [
        recording(),
        recording({
          recordingId: "rec_2",
          matchId: "m2",
          matchName: "Real Madrid vs Barcelona",
          sourceId: "ss_b",
          sourceName: "EN-HD",
          language: "en",
          elapsedMs: 42_000,
          size: 1024 * 1024,
          diskLow: true,
        }),
      ],
    });
    invokeMock.mockResolvedValue(undefined);
    render(<SportsRecordingPill />);
    expect(screen.getAllByTestId("sports-recording-pill")).toHaveLength(1);
    expect(screen.getAllByTestId("sports-recording-pill-row")).toHaveLength(2);
    expect(screen.getByText("Real Madrid vs Barcelona")).toBeInTheDocument();
    expect(screen.getByText("0:42")).toBeInTheDocument();
    expect(
      screen.getByTestId("sports-recording-pill-disk-low"),
    ).toBeInTheDocument();
    const stops = screen.getAllByTestId("sports-recording-pill-stop");
    expect(stops).toHaveLength(2);
    const secondStop = stops[1];
    if (secondStop === undefined) throw new Error("missing stop button");
    fireEvent.click(secondStop);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("sports_recording_stop", {
        recordingId: "rec_2",
      });
    });
  });

  it("anchors bottom-right above the PlayerBar", () => {
    useSportsRecordingStore.setState({ recordings: [recording()] });
    render(<SportsRecordingPill />);
    const pill = screen.getByTestId("sports-recording-pill");
    expect(pill.className).toContain("fixed");
    expect(pill.className).toContain("right-4");
    expect(pill.className).toContain("bottom-[110px]");
  });

  it("shows an error toast when stopping fails", async () => {
    useSportsRecordingStore.setState({ recordings: [recording()] });
    invokeMock.mockRejectedValueOnce(new Error("nope"));
    render(<SportsRecordingPill />);
    fireEvent.click(screen.getByTestId("sports-recording-pill-stop"));
    await waitFor(() => {
      expect(toastMocks.showErrorToast).toHaveBeenCalledWith(
        en.sports.recording.stop_failed,
      );
    });
  });
});

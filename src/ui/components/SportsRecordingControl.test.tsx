// @vitest-environment jsdom
import {
  act,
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
import { SportsRecordingControl } from "./SportsRecordingControl";

function rawRecording(overrides: Record<string, unknown> = {}) {
  return {
    recordingId: "rec_1",
    matchId: "m1",
    matchName: "Man Utd vs Arsenal",
    sourceId: "ss_a",
    sourceName: "VN-GaVang",
    language: "vi",
    elapsedMs: 65_000,
    size: 2 * 1024 * 1024,
    status: "recording",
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

describe("SportsRecordingControl", () => {
  it("starts recording with the current match and source when idle", async () => {
    invokeMock.mockResolvedValueOnce(rawRecording());
    render(
      <SportsRecordingControl
        matchId="m1"
        matchName="Man Utd vs Arsenal"
        sourceId="ss_a"
      />,
    );
    const button = screen.getByTestId("sports-record-button");
    expect(button.getAttribute("aria-label")).toBe(en.sports.recording.start);
    expect(screen.queryByTestId("sports-record-dot")).toBeNull();
    fireEvent.click(button);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("sports_recording_start", {
        matchId: "m1",
        sourceId: "ss_a",
        matchName: "Man Utd vs Arsenal",
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("sports-record-dot")).toBeInTheDocument();
    });
  });

  it("shows red dot with elapsed and size while recording and stops on click", async () => {
    useSportsRecordingStore.setState({
      recordings: [
        {
          recordingId: "rec_1",
          matchId: "m1",
          matchName: "Man Utd vs Arsenal",
          sourceId: "ss_a",
          sourceName: "VN-GaVang",
          language: "vi",
          elapsedMs: 65_000,
          size: 2 * 1024 * 1024,
          status: "recording",
          diskLow: false,
        },
      ],
    });
    invokeMock.mockResolvedValueOnce(undefined);
    render(
      <SportsRecordingControl matchId="m1" matchName="Man Utd vs Arsenal" />,
    );
    const button = screen.getByTestId("sports-record-button");
    expect(button.getAttribute("aria-label")).toBe(en.sports.recording.stop);
    expect(screen.getByTestId("sports-record-elapsed").textContent).toBe(
      "1:05",
    );
    expect(screen.getByTestId("sports-record-size").textContent).toBe("2 MB");
    fireEvent.click(button);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("sports_recording_stop", {
        recordingId: "rec_1",
      });
    });
  });

  it("shows an error toast when starting fails", async () => {
    invokeMock.mockRejectedValueOnce(new Error("boom"));
    render(
      <SportsRecordingControl matchId="m1" matchName="Man Utd vs Arsenal" />,
    );
    fireEvent.click(screen.getByTestId("sports-record-button"));
    await waitFor(() => {
      expect(toastMocks.showErrorToast).toHaveBeenCalledWith(
        en.sports.recording.start_failed,
      );
    });
  });

  it("keeps recording state in the global store when unmounted and does not stop it", async () => {
    invokeMock.mockResolvedValueOnce(rawRecording());
    const { unmount } = render(
      <SportsRecordingControl matchId="m1" matchName="Man Utd vs Arsenal" />,
    );
    fireEvent.click(screen.getByTestId("sports-record-button"));
    await waitFor(() => {
      expect(useSportsRecordingStore.getState().recordings).toHaveLength(1);
    });
    unmount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(invokeMock).not.toHaveBeenCalledWith(
      "sports_recording_stop",
      expect.anything(),
    );
    expect(useSportsRecordingStore.getState().recordings).toHaveLength(1);
  });
});

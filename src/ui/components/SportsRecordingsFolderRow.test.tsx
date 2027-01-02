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
const openDialogMock = vi.hoisted(() => vi.fn());
const toastMocks = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialogMock }));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../../utils/simpleToast", () => toastMocks);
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
import { SportsRecordingsFolderRow } from "./SportsRecordingsFolderRow";

beforeEach(() => {
  vi.clearAllMocks();
  __resetSportsRecordingStoreForTests();
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ =
    {};
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
});

describe("SportsRecordingsFolderRow", () => {
  it("shows the recordings folder and free space, and changes it through the folder picker", async () => {
    let current = {
      recordingsDir: "D:\\Rec",
      freeBytes: 10 * 1024 * 1024 * 1024,
    };
    invokeMock.mockImplementation((command: string) => {
      if (command === "sports_recordings_get_settings") {
        return Promise.resolve(current);
      }
      if (command === "sports_recordings_set_directory") {
        current = {
          recordingsDir: "E:\\NewRecordings",
          freeBytes: 5 * 1024 * 1024 * 1024,
        };
        return Promise.resolve(current);
      }
      return Promise.resolve(undefined);
    });
    openDialogMock.mockResolvedValueOnce("E:\\NewRecordings");
    render(<SportsRecordingsFolderRow />);

    await waitFor(() => {
      expect(
        screen.getByTestId("settings-sports-recordings-free").textContent,
      ).toContain("10 GB");
    });
    expect(
      screen.getByTestId("settings-sports-recordings-path").textContent,
    ).toContain("Rec");

    fireEvent.click(screen.getByTestId("settings-sports-recordings-change"));
    await waitFor(() => {
      expect(openDialogMock).toHaveBeenCalledWith(
        expect.objectContaining({ directory: true, multiple: false }),
      );
      expect(invokeMock).toHaveBeenCalledWith(
        "sports_recordings_set_directory",
        { directory: "E:\\NewRecordings" },
      );
    });
    await waitFor(() => {
      expect(
        screen.getByTestId("settings-sports-recordings-free").textContent,
      ).toContain("5 GB");
    });
  });

  it("skips the invoke outside the Tauri runtime", async () => {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown })
      .__TAURI_INTERNALS__;
    render(<SportsRecordingsFolderRow />);
    await Promise.resolve();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

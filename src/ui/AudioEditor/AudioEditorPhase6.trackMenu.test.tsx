// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadDashboardSettings, saveDashboardSettings } from "../../audioEditor/settings";
import { AudioEditorScreen } from "./AudioEditorScreen";
import {
  clipById,
  defaultInvoke,
  dispatchKey,
  readState,
  resetFixtures,
} from "./testUtils";

const invokeMock = vi.fn();
const toastMock = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
const tokenMock = vi.hoisted(() => ({
  getValidToken: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args) as Promise<unknown>,
}));
vi.mock("../../utils/simpleToast", () => toastMock);
vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../utils/tokenRefresh", () => ({
  getValidToken: (...args: unknown[]) =>
    tokenMock.getValidToken(...args) as Promise<string | null>,
}));

beforeEach(() => {
  resetFixtures();
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
    defaultInvoke(cmd, args),
  );
  toastMock.showErrorToast.mockReset();
  toastMock.showInfoToast.mockReset();
  toastMock.showSuccessToast.mockReset();
  tokenMock.getValidToken.mockReset();
  tokenMock.getValidToken.mockResolvedValue("test-token");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("track more menu", () => {
  it("lists only the phase 6 track menu items", async () => {
    render(<AudioEditorScreen />);
    fireEvent.click(
      screen.getByRole("button", { name: "More actions 271_dub" }),
    );
    const menu = await screen.findByRole("menu", {
      name: "Track actions 271_dub",
    });
    const labels = within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent?.trim());
    expect(labels).toEqual([
      "Rename",
      "Duplicate",
      "Delete",
      "Format",
      "Rate",
      "Resample track...",
      "Apply setup",
    ]);
    for (const forbidden of [
      "Move track",
      "Track visualization",
      "Track color",
      "Show vertical rulers",
      "Meters & monitoring",
      "Make stereo track",
    ]) {
      expect(screen.queryByText(forbidden)).toBeNull();
    }
  });

  it("renames, duplicates and deletes tracks undoably", async () => {
    render(<AudioEditorScreen />);
    const openMenu = async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "More actions 271_dub" }),
      );
      return screen.findByRole("menu", { name: "Track actions 271_dub" });
    };

    let menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Rename" }));
    const renameInput = screen.getByRole("textbox", { name: "Rename track" });
    expect(renameInput).toHaveValue("271_dub");
    fireEvent.change(renameInput, { target: { value: "Voice" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    expect(screen.getByText("Voice", { selector: "span" })).toBeInTheDocument();
    dispatchKey("z", { ctrlKey: true });
    expect(
      screen.getByText("271_dub", { selector: "span" }),
    ).toBeInTheDocument();

    menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Duplicate" }));
    let state = readState();
    expect(state.tracks).toHaveLength(4);
    expect(state.tracks[1]?.name).toBe("271_dub copy");
    expect(state.clips).toHaveLength(6);
    expect(
      state.clips.filter((c) => c.trackId === state.tracks[1]?.id),
    ).toHaveLength(2);
    dispatchKey("z", { ctrlKey: true });
    expect(readState().tracks).toHaveLength(3);

    menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete" }));
    state = readState();
    expect(state.tracks.map((t) => t.id)).toEqual(["272_dub", "273_dub"]);
    expect(state.clips).toHaveLength(2);
    expect(state.selectedTrackId).toBe("272_dub");
    dispatchKey("z", { ctrlKey: true });
    state = readState();
    expect(state.tracks).toHaveLength(3);
    expect(state.clips).toHaveLength(4);
  });

  it("changes Format and Rate, resamples via dialog, and applies dashboard setup undoably", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      format: "flac",
      channels: "mono",
      sampleRate: 44100,
      bitDepth: 24,
      customChannelCount: 2,
    });
    render(<AudioEditorScreen />);
    const openMenu = async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "More actions 271_dub" }),
      );
      return screen.findByRole("menu", { name: "Track actions 271_dub" });
    };

    let menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Format" }));
    const formatMenu = screen.getByRole("menu", { name: "Format" });
    expect(
      within(formatMenu).getByRole("menuitemcheckbox", { name: "16-bit PCM" }),
    ).toBeInTheDocument();
    expect(
      within(formatMenu).getByRole("menuitemcheckbox", { name: "24-bit PCM" }),
    ).toBeInTheDocument();
    fireEvent.click(
      within(formatMenu).getByRole("menuitemcheckbox", {
        name: "32-bit Float",
      }),
    );
    let track = readState().tracks.find((t) => t.id === "271_dub");
    expect(track?.format).toMatchObject({
      format: "wav",
      bitDepth: 32,
      sampleRate: 48000,
    });
    dispatchKey("z", { ctrlKey: true });
    expect(
      readState().tracks.find((t) => t.id === "271_dub")?.format,
    ).toBeNull();

    menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Rate" }));
    const rateMenu = screen.getByRole("menu", { name: "Rate" });
    fireEvent.click(
      within(rateMenu).getByRole("menuitemcheckbox", { name: "44100 Hz" }),
    );
    track = readState().tracks.find((t) => t.id === "271_dub");
    expect(track?.format).toMatchObject({
      format: "wav",
      sampleRate: 44100,
      bitDepth: 24,
    });
    expect(track?.format?.durationFrames).toBe("441000");
    expect(clipById("271_dub-1").durationFrames).toBe("288000");
    dispatchKey("z", { ctrlKey: true });

    const before = clipById("271_dub-1");
    menu = await openMenu();
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Resample track..." }),
    );
    const resampleDialog = screen.getByRole("dialog", {
      name: "Resample track",
    });
    const select = within(resampleDialog).getByLabelText("Sample rate");
    expect(select).toHaveValue("48000");
    fireEvent.change(select, { target: { value: "22050" } });
    fireEvent.click(
      within(resampleDialog).getByRole("button", { name: "Resample" }),
    );
    track = readState().tracks.find((t) => t.id === "271_dub");
    expect(track?.format?.sampleRate).toBe(22050);
    expect(clipById("271_dub-1")).toMatchObject({
      startFrame: before.startFrame,
      durationFrames: before.durationFrames,
    });
    expect(clipById("271_dub-1").stretch ?? 1).toBe(before.stretch ?? 1);
    expect(clipById("271_dub-1").pitchSemitones ?? 0).toBe(
      before.pitchSemitones ?? 0,
    );
    dispatchKey("z", { ctrlKey: true });

    menu = await openMenu();
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Apply setup" }),
    );
    track = readState().tracks.find((t) => t.id === "271_dub");
    expect(track?.format).toMatchObject({
      format: "flac",
      channels: 1,
      sampleRate: 44100,
      bitDepth: 24,
    });
    // Other tracks are untouched.
    expect(
      readState().tracks.find((t) => t.id === "272_dub")?.format,
    ).toBeNull();
    dispatchKey("z", { ctrlKey: true });
    expect(
      readState().tracks.find((t) => t.id === "271_dub")?.format,
    ).toBeNull();
  });
});

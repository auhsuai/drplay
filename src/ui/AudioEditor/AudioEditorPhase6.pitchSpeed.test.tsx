// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioEditorScreen } from "./AudioEditorScreen";
import {
  clickLanes,
  clipById,
  defaultInvoke,
  dispatchKey,
  installLanes,
  resetFixtures,
  selectFirstClip,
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

describe("Pitch and Speed dialog", () => {
  it("requires a selected clip and never starts playback", () => {
    render(<AudioEditorScreen />);
    installLanes();
    dispatchKey("P", { ctrlKey: true, shiftKey: true });
    expect(
      screen.queryByRole("dialog", { name: "Pitch and speed" }),
    ).toBeNull();
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(
      "Select a clip first",
    );
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "audio_editor_engine_play"),
    ).toBe(false);
  });

  it("applies semitones, cents, speed and Optimize for voice as one undoable edit", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    selectFirstClip(lanes);
    dispatchKey("P", { ctrlKey: true, shiftKey: true });
    const dialog = screen.getByRole("dialog", { name: "Pitch and speed" });
    expect(within(dialog).getByLabelText("Semitones")).toHaveValue(0);
    expect(within(dialog).getByLabelText("Cents")).toHaveValue(0);
    expect(within(dialog).getByLabelText("Speed %")).toHaveValue(100);

    fireEvent.change(within(dialog).getByLabelText("Semitones"), {
      target: { value: "2" },
    });
    fireEvent.change(within(dialog).getByLabelText("Cents"), {
      target: { value: "50" },
    });
    fireEvent.change(within(dialog).getByLabelText("Speed %"), {
      target: { value: "200" },
    });
    fireEvent.click(within(dialog).getByLabelText("Optimize for voice"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));

    expect(
      screen.queryByRole("dialog", { name: "Pitch and speed" }),
    ).toBeNull();
    expect(clipById("271_dub-1")).toMatchObject({
      pitchSemitones: 2.5,
      stretch: 0.5,
      durationFrames: "144000",
      formantCompensation: true,
    });
    dispatchKey("z", { ctrlKey: true });
    expect(clipById("271_dub-1").stretch ?? 1).toBe(1);
    expect(clipById("271_dub-1").durationFrames).toBe("288000");
    expect(clipById("271_dub-1").pitchSemitones ?? 0).toBe(0);
    expect(clipById("271_dub-1").formantCompensation ?? false).toBe(false);

    // Out-of-range speed warns (does not block).
    dispatchKey("P", { ctrlKey: true, shiftKey: true });
    const dialog2 = screen.getByRole("dialog", { name: "Pitch and speed" });
    fireEvent.change(within(dialog2).getByLabelText("Speed %"), {
      target: { value: "300" },
    });
    fireEvent.keyDown(within(dialog2).getByLabelText("Speed %"), {
      key: "Enter",
    });
    expect(toastMock.showInfoToast).toHaveBeenCalledWith(
      expect.stringMatching(/quality/i),
    );
    expect(clipById("271_dub-1").stretch).toBeCloseTo(1 / 3, 5);

    // Invalid speed is rejected with an inline error.
    dispatchKey("P", { ctrlKey: true, shiftKey: true });
    const dialog3 = screen.getByRole("dialog", { name: "Pitch and speed" });
    fireEvent.change(within(dialog3).getByLabelText("Speed %"), {
      target: { value: "2000" },
    });
    fireEvent.click(within(dialog3).getByRole("button", { name: "Done" }));
    expect(within(dialog3).getByRole("alert")).toHaveTextContent(/1–1000/);
    expect(
      screen.getByRole("dialog", { name: "Pitch and speed" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Pitch and speed" }),
    ).toBeNull();
  });
});

describe("Stretch badge exact percent input", () => {
  it("opens on badge click; Enter/blur apply and Esc cancels", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    selectFirstClip(lanes);
    dispatchKey("P", { ctrlKey: true, shiftKey: true });
    const dialog = screen.getByRole("dialog", { name: "Pitch and speed" });
    fireEvent.change(within(dialog).getByLabelText("Speed %"), {
      target: { value: "200" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(clipById("271_dub-1").stretch).toBe(0.5);

    clickLanes(lanes, 220, 15);
    const input = screen.getByRole("spinbutton", { name: "Stretch percent" });
    expect(input).toHaveValue(200);
    fireEvent.change(input, { target: { value: "150" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(
      screen.queryByRole("spinbutton", { name: "Stretch percent" }),
    ).toBeNull();
    expect(clipById("271_dub-1").stretch).toBeCloseTo(100 / 150, 5);
    expect(clipById("271_dub-1").durationFrames).toBe("192000");

    dispatchKey("z", { ctrlKey: true });
    expect(clipById("271_dub-1").stretch).toBe(0.5);

    // Esc cancels without changing the EDL.
    clickLanes(lanes, 220, 15);
    const input2 = screen.getByRole("spinbutton", { name: "Stretch percent" });
    fireEvent.change(input2, { target: { value: "125" } });
    fireEvent.keyDown(input2, { key: "Escape" });
    expect(clipById("271_dub-1").stretch).toBe(0.5);

    // Blur commits a valid value.
    clickLanes(lanes, 220, 15);
    const input3 = screen.getByRole("spinbutton", { name: "Stretch percent" });
    fireEvent.change(input3, { target: { value: "160" } });
    fireEvent.blur(input3);
    expect(clipById("271_dub-1").stretch).toBeCloseTo(100 / 160, 5);
    expect(clipById("271_dub-1").durationFrames).toBe("180000");
  });
});

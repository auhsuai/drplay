// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import { AudioEditorScreen } from "./AudioEditorScreen";
import {
  DASHBOARD_SETTINGS_KEY,
  EDITOR_SETTINGS_KEY,
  loadDashboardSettings,
  loadEditorSettings,
} from "../../audioEditor/settings";

function dispatchKey(key: string, mods: Partial<KeyboardEventInit> = {}): void {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...mods }),
    );
  });
}

describe("AudioEditorScreen workspace", () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders the required workspace layout and nothing extra", () => {
    render(<AudioEditorScreen />);

    expect(screen.getByText("Tracks")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Add track" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Dashboard/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Editor settings" }),
    ).toBeInTheDocument();

    // Sample tracks + canvas clip/waveform layers.
    expect(
      screen.getByText("271_dub", { selector: "span" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("editor-waveform-layer")).toBeInTheDocument();
    expect(screen.getByTestId("editor-clip-layer")).toBeInTheDocument();
    expect(screen.getByTestId("editor-track-271_dub")).toBeInTheDocument();
    expect(screen.getByTestId("editor-track-272_dub")).toBeInTheDocument();
    expect(screen.getByTestId("editor-track-273_dub")).toBeInTheDocument();

    // Sliders, M/S buttons, playhead, snap guide, horizontal scrollbar.
    expect(
      screen.getByRole("slider", { name: "Volume 271_dub" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Mute 271_dub" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Solo 271_dub" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("editor-playhead")).toBeInTheDocument();
    expect(screen.getByTestId("editor-snap-guide")).toBeInTheDocument();
    expect(screen.getByRole("scrollbar")).toBeInTheDocument();

    // Forbidden auda-style surfaces/controls must not exist.
    expect(screen.queryByRole("button", { name: /record/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^play$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /effects/i })).toBeNull();
    expect(screen.queryByText(/pan/i)).toBeNull();
  });

  it("shows three visual levels: selected, normal, and muted", () => {
    render(<AudioEditorScreen />);

    const track271 = screen.getByTestId("editor-track-271_dub");
    const track272 = screen.getByTestId("editor-track-272_dub");
    const track273 = screen.getByTestId("editor-track-273_dub");
    expect(track271).toHaveAttribute("data-level", "selected");
    expect(track272).toHaveAttribute("data-level", "normal");
    expect(track273).toHaveAttribute("data-level", "muted");
  });

  it("applies mute beats solo and solo silences other tracks", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);

    // Solo 272: selected 271 gets silenced (muted level), 272 lights up.
    await user.click(screen.getByRole("button", { name: "Solo 272_dub" }));
    expect(screen.getByTestId("editor-track-271_dub")).toHaveAttribute(
      "data-level",
      "muted",
    );
    expect(screen.getByTestId("editor-track-272_dub")).toHaveAttribute(
      "data-level",
      "normal",
    );

    // 273 starts muted (mute beats solo); unmute it, then solo it too:
    // multiple solos stay lit; 271 stays dim.
    await user.click(screen.getByRole("button", { name: "Mute 273_dub" }));
    await user.click(screen.getByRole("button", { name: "Solo 273_dub" }));
    expect(screen.getByTestId("editor-track-273_dub")).toHaveAttribute(
      "data-level",
      "normal",
    );

    // Mute 272 beats its own solo -> dim.
    await user.click(screen.getByRole("button", { name: "Mute 272_dub" }));
    expect(screen.getByTestId("editor-track-272_dub")).toHaveAttribute(
      "data-level",
      "muted",
    );
  });

  it("updates the volume dB readout from the purple slider", () => {
    render(<AudioEditorScreen />);
    const slider = screen.getByRole("slider", { name: "Volume 271_dub" });
    fireEvent.change(slider, { target: { value: "-12" } });
    expect(screen.getByTestId("editor-volume-271_dub")).toHaveTextContent(
      "-12.0 dB",
    );
  });

  it("toggles dashboard with Ctrl+Shift+F replacing the workspace", () => {
    render(<AudioEditorScreen />);

    dispatchKey("F", { ctrlKey: true, shiftKey: true });

    expect(screen.queryByRole("scrollbar")).toBeNull();
    expect(screen.getByLabelText("Source folder")).toBeInTheDocument();
    expect(screen.getByLabelText("Dub folder")).toBeInTheDocument();
    expect(screen.getByLabelText("Export folder")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit metadata" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();

    dispatchKey("F", { ctrlKey: true, shiftKey: true });
    expect(screen.getByRole("scrollbar")).toBeInTheDocument();
  });

  it("applies the file name pattern to every sample episode and persists dashboard settings", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);
    await user.click(screen.getByRole("button", { name: /Dashboard/ }));

    const prefix = screen.getByLabelText("Prefix");
    await user.type(prefix, "ok_");
    expect(screen.getByText("ok_271.wav")).toBeInTheDocument();
    expect(screen.getByText("ok_272.wav")).toBeInTheDocument();
    expect(screen.getByText("Missing dub")).toBeInTheDocument();
    expect(screen.getByText("Missing source")).toBeInTheDocument();

    const ext = screen.getByLabelText("Extension");
    await user.clear(ext);
    await user.type(ext, "flac");
    expect(screen.getByText("ok_271.flac")).toBeInTheDocument();
    expect(loadDashboardSettings().namePrefix).toBe("ok_");
    expect(loadDashboardSettings().fileExtension).toBe("flac");
    expect(localStorage.getItem(DASHBOARD_SETTINGS_KEY)).toContain("ok_");
  });

  it("shows format-specific audio options and mismatch modes", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);
    await user.click(screen.getByRole("button", { name: /Dashboard/ }));

    expect(screen.getByLabelText("Bit depth")).toBeInTheDocument();
    expect(screen.getByLabelText("Sample rate")).toBeInTheDocument();
    expect(screen.getByLabelText("Channels")).toBeInTheDocument();
    expect(screen.getByLabelText("Format mismatch")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Format" }));
    await user.click(screen.getByRole("button", { name: "MP3" }));
    expect(screen.queryByLabelText("Bit depth")).toBeNull();
    expect(screen.getByLabelText("Bit rate mode")).toBeInTheDocument();
    expect(screen.getByLabelText("Quality")).toBeInTheDocument();
    expect(loadDashboardSettings().format).toBe("mp3");

    await user.click(screen.getByRole("button", { name: "Format" }));
    await user.click(screen.getByRole("button", { name: "FLAC" }));
    expect(screen.getByLabelText("Bit depth")).toBeInTheDocument();
    expect(screen.queryByLabelText("Quality")).toBeNull();
  });

  it("persists editor settings from the settings dialog with two toggles", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);

    await user.click(screen.getByRole("button", { name: "Editor settings" }));
    const fit = screen.getByRole("checkbox", { name: "Fit track height" });
    const remember = screen.getByRole("checkbox", {
      name: "Nhớ chiều cao track",
    });
    expect(fit).not.toBeChecked();
    expect(remember).toBeChecked();

    await user.click(fit);
    await user.click(remember);
    expect(loadEditorSettings()).toEqual({
      fitTrackHeight: true,
      rememberTrackHeight: false,
    });
    expect(localStorage.getItem(EDITOR_SETTINGS_KEY)).toContain("true");

    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(
      screen.queryByRole("checkbox", { name: "Fit track height" }),
    ).toBeNull();
  });

  it("wires Ctrl+Shift+E export, Space playback state, and removes listeners on unmount", () => {
    const onExport = vi.fn();
    const view = render(<AudioEditorScreen onExport={onExport} />);
    const workspace = screen.getByTestId("editor-workspace");

    dispatchKey("E", { ctrlKey: true, shiftKey: true });
    expect(onExport).toHaveBeenCalledTimes(1);

    expect(workspace).toHaveAttribute("data-playing", "false");
    dispatchKey(" ");
    expect(workspace).toHaveAttribute("data-playing", "true");
    dispatchKey(" ");
    expect(workspace).toHaveAttribute("data-playing", "false");

    const zoomBefore = workspace.getAttribute("data-pixels-per-second");
    dispatchKey("=", { ctrlKey: true });
    expect(workspace.getAttribute("data-pixels-per-second")).not.toBe(
      zoomBefore,
    );

    view.unmount();
    dispatchKey("E", { ctrlKey: true, shiftKey: true });
    dispatchKey(" ");
    expect(onExport).toHaveBeenCalledTimes(1);
  });

  it("does not fire plain editor shortcuts while typing in a dashboard input", async () => {
    const user = userEvent.setup();
    const onExport = vi.fn();
    render(<AudioEditorScreen onExport={onExport} />);
    await user.click(screen.getByRole("button", { name: /Dashboard/ }));
    const prefix = screen.getByLabelText("Prefix");
    prefix.focus();
    fireEvent.keyDown(prefix, { key: "s", bubbles: true });
    expect(onExport).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Source folder")).toBeInTheDocument();
  });

  it("reloads persisted dashboard and editor settings on mount", () => {
    localStorage.setItem(
      EDITOR_SETTINGS_KEY,
      JSON.stringify({ fitTrackHeight: true, rememberTrackHeight: true }),
    );
    localStorage.setItem(
      DASHBOARD_SETTINGS_KEY,
      JSON.stringify({ ...loadDashboardSettings(), namePrefix: "saved_" }),
    );
    render(<AudioEditorScreen />);
    dispatchKey("F", { ctrlKey: true, shiftKey: true });
    expect(screen.getByLabelText("Prefix")).toHaveValue("saved_");
    expect(screen.getByText("saved_271.wav")).toBeInTheDocument();
  });
});

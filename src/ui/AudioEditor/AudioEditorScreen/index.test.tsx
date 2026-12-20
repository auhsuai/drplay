// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import i18n from "../../../i18n";
import { AudioEditorScreen } from "./index";
import { TRACK_COLOR_PALETTE } from "../../../audioEditor/trackColors";
import {
  getTrackLevelStyle,
  type TrackVisualLevel,
} from "../../../audioEditor/theme";
import {
  DASHBOARD_SETTINGS_KEY,
  EDITOR_SETTINGS_KEY,
  loadDashboardSettings,
  loadEditorSettings,
} from "../../../audioEditor/settings";

function dispatchKey(key: string, mods: Partial<KeyboardEventInit> = {}): void {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...mods }),
    );
  });
}

function installRuler(width = 990): {
  ruler: HTMLElement;
  capture: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
} {
  const ruler = screen.getByTestId("editor-ruler");
  ruler.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width,
    height: 28,
    right: width,
    bottom: 28,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  const capture = vi.fn();
  const release = vi.fn();
  HTMLElement.prototype.setPointerCapture = capture;
  HTMLElement.prototype.releasePointerCapture = release;
  return { ruler, capture, release };
}

function readEditorState(): {
  selection: unknown;
  selectedClipIds: string[];
  clips: unknown[];
  selectedTrackId: string | null;
} {
  const raw = screen.getByTestId("editor-edl-state").textContent ?? "{}";
  return JSON.parse(raw) as {
    selection: unknown;
    selectedClipIds: string[];
    clips: unknown[];
    selectedTrackId: string | null;
  };
}

describe("AudioEditorScreen workspace", () => {
  beforeEach(async () => {
    localStorage.clear();
    await i18n.changeLanguage("en");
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

  it("places Dashboard/Export left and Editor settings right in the single toolbar row above the workspace", () => {
    render(<AudioEditorScreen />);
    const toolbar = screen.getByTestId("editor-toolbar");
    const root = screen.getByTestId("editor-root");
    const workspace = screen.getByTestId("editor-workspace");
    expect(root.firstElementChild).toBe(toolbar);
    expect(root.children[1]).toBe(workspace);

    const dashboard = screen.getByRole("button", { name: /Dashboard/ });
    const exportButton = screen.getByRole("button", { name: "Export" });
    const settings = screen.getByRole("button", { name: "Editor settings" });
    expect(toolbar).toContainElement(dashboard);
    expect(toolbar).toContainElement(exportButton);
    expect(toolbar).toContainElement(settings);
    const groups = Array.from(toolbar.children);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toContainElement(dashboard);
    expect(groups[0]).toContainElement(exportButton);
    expect(groups[1]).toBe(settings);
    expect(
      dashboard.compareDocumentPosition(exportButton) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(groups[0]?.contains(settings)).toBe(false);
  });

  it("moves Tracks and Add track into the left header row aligned with the ruler", () => {
    render(<AudioEditorScreen />);
    const tracksHeader = screen.getByTestId("editor-tracks-header");
    const tracksTitle = screen.getByText("Tracks");
    const addTrack = screen.getByRole("button", { name: "Add track" });
    const ruler = screen.getByTestId("editor-ruler");
    expect(tracksHeader).toContainElement(tracksTitle);
    expect(tracksHeader).toContainElement(addTrack);
    expect(tracksHeader.style.height).toBe("28px");
    expect(tracksHeader.style.height).toBe(ruler.style.height);
    expect(ruler).toHaveStyle({ height: "28px" });
    expect(
      tracksHeader.compareDocumentPosition(ruler) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(addTrack.closest('[data-testid="editor-tracks-header"]')).toBe(
      tracksHeader,
    );
    const workspace = screen.getByTestId("editor-workspace");
    expect(workspace.contains(tracksHeader)).toBe(true);
    expect(workspace.querySelectorAll("h1")).toHaveLength(1);
  });

  it("keeps Dashboard/Export/Editor settings/Add track actions and shortcuts working from the new positions", async () => {
    const user = userEvent.setup();
    const onExport = vi.fn();
    render(<AudioEditorScreen onExport={onExport} />);

    await user.click(screen.getByRole("button", { name: /Dashboard/ }));
    expect(screen.getByLabelText("Export folder")).toBeInTheDocument();
    expect(screen.getByTestId("editor-toolbar")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Dashboard/ }));
    expect(screen.getByRole("scrollbar")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Export" }));
    expect(onExport).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Editor settings" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Add track" }));
    expect(screen.getByTestId("editor-workspace")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();

    dispatchKey("F", { ctrlKey: true, shiftKey: true });
    expect(screen.getByLabelText("Export folder")).toBeInTheDocument();
    dispatchKey("F", { ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId("editor-workspace")).toBeInTheDocument();
    dispatchKey("E", { ctrlKey: true, shiftKey: true });
    expect(onExport).toHaveBeenCalledTimes(2);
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

  it("shows each track color as an accent bar readable at all three levels", () => {
    render(<AudioEditorScreen />);
    const expected = [
      ["271_dub", "selected", TRACK_COLOR_PALETTE[0]],
      ["272_dub", "normal", TRACK_COLOR_PALETTE[1]],
      ["273_dub", "muted", TRACK_COLOR_PALETTE[2]],
    ] as const;
    for (const [id, level, color] of expected) {
      const panel = screen.getByTestId(`editor-track-${id}`);
      expect(panel).toHaveAttribute("data-level", level);
      expect(panel).toHaveAttribute("data-color", color);
      const swatch = screen.getByTestId(`editor-track-color-${id}`);
      expect(swatch.parentElement).toBe(panel);
      expect(swatch).toHaveAttribute("aria-hidden", "true");
      expect(swatch).toHaveStyle({ background: color });
    }
  });

  it("tints each track panel with the track color for every visual level", () => {
    render(<AudioEditorScreen />);
    expect(screen.getByTestId("editor-track-271_dub")).toHaveStyle({
      background: "#702c29",
    });
    expect(screen.getByTestId("editor-track-272_dub")).toHaveStyle({
      background: "#372416",
    });
    expect(screen.getByTestId("editor-track-273_dub")).toHaveStyle({
      background: "#17150e",
    });
  });

  it("moves the selected track panel level and per-track tint when another track is selected", () => {
    render(<AudioEditorScreen />);
    const track271 = screen.getByTestId("editor-track-271_dub");
    const track272 = screen.getByTestId("editor-track-272_dub");
    const track273 = screen.getByTestId("editor-track-273_dub");
    expect(track271).toHaveAttribute("data-level", "selected");
    expect(track272).toHaveAttribute("data-level", "normal");
    expect(track273).toHaveAttribute("data-level", "muted");
    expect(track271).toHaveStyle({ background: "#702c29" });
    expect(track272).toHaveStyle({ background: "#372416" });
    expect(track273).toHaveStyle({ background: "#17150e" });
    expect(track271.style.boxShadow).toBe("");
    expect(track272.style.boxShadow).toBe("");
    const border = screen.getByTestId("editor-selected-track-border");
    expect(border).toHaveAttribute("data-track-id", "271_dub");
    expect(border.style.top).toBe("28px");

    fireEvent.click(within(track272).getByRole("button", { name: "272_dub" }));
    expect(track271).toHaveAttribute("data-level", "normal");
    expect(track272).toHaveAttribute("data-level", "selected");
    expect(track273).toHaveAttribute("data-level", "muted");
    expect(track271.style.boxShadow).toBe("");
    expect(track272.style.boxShadow).toBe("");
    expect(screen.getAllByTestId("editor-selected-track-border")).toHaveLength(
      1,
    );
    const movedBorder = screen.getByTestId("editor-selected-track-border");
    expect(movedBorder).toHaveAttribute("data-track-id", "272_dub");
    expect(movedBorder.style.top).toBe("124px");
    expect(track271).toHaveStyle({ background: "#421b19" });
    expect(track272).toHaveStyle({ background: "#5e3c24" });
    expect(track273).toHaveStyle({ background: "#17150e" });
  });

  it("renders one continuous rounded, non-layout border overlay that survives muted selected", () => {
    render(<AudioEditorScreen />);
    const track271 = screen.getByTestId("editor-track-271_dub");
    const track273 = screen.getByTestId("editor-track-273_dub");
    expect(screen.getAllByTestId("editor-selected-track-border")).toHaveLength(
      1,
    );
    const border = screen.getByTestId("editor-selected-track-border");
    expect(border).toHaveAttribute("data-track-id", "271_dub");
    expect(border.style.position).toBe("absolute");
    expect(border.style.pointerEvents).toBe("none");
    expect(border.style.top).toBe("28px");
    expect(border.style.height).toBe("96px");
    expect(border.style.borderWidth).toBe("2px");
    expect(border.style.borderStyle).toBe("solid");
    expect(border.style.borderRadius).toBe("6px");
    expect(border.style.border).toMatch(
      /2px solid (#7eb1ff|rgb\(126,\s*177,\s*255\))/i,
    );
    expect(Number(border.style.zIndex)).toBeGreaterThan(0);
    expect(track271.contains(border)).toBe(false);
    expect(track271.style.boxShadow).toBe("");
    expect(track273.style.boxShadow).toBe("");

    // Select a muted track: content stays dim, the border stays crisp on top.
    fireEvent.click(within(track273).getByRole("button", { name: "273_dub" }));
    expect(track273).toHaveAttribute("data-level", "muted");
    expect(screen.getAllByTestId("editor-selected-track-border")).toHaveLength(
      1,
    );
    const mutedBorder = screen.getByTestId("editor-selected-track-border");
    expect(mutedBorder).toHaveAttribute("data-track-id", "273_dub");
    expect(mutedBorder.style.top).toBe("220px");
    expect(mutedBorder.style.opacity).toBe("");
    expect(mutedBorder.style.borderWidth).toBe("2px");
    expect(mutedBorder.style.borderRadius).toBe("6px");
    const mutedContent = track273.querySelector("div");
    expect(mutedContent?.style.opacity).toBe("0.8");
  });

  it("keeps a single border on the selected track when multiple clips across tracks are selected", () => {
    render(<AudioEditorScreen />);
    dispatchKey("a", { ctrlKey: true });
    expect(readEditorState().selectedClipIds).toHaveLength(4);
    expect(screen.getAllByTestId("editor-selected-track-border")).toHaveLength(
      1,
    );
    expect(screen.getByTestId("editor-selected-track-border")).toHaveAttribute(
      "data-track-id",
      "271_dub",
    );
    fireEvent.click(
      within(screen.getByTestId("editor-track-272_dub")).getByRole("button", {
        name: "272_dub",
      }),
    );
    expect(screen.getAllByTestId("editor-selected-track-border")).toHaveLength(
      1,
    );
    const border = screen.getByTestId("editor-selected-track-border");
    expect(border).toHaveAttribute("data-track-id", "272_dub");
    expect(border.style.top).toBe("124px");
  });

  it("updates panel tint immediately across mute, solo, unmute and multi-clip selection", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);
    const panel = (id: string) => screen.getByTestId(`editor-track-${id}`);
    const expectLevel = (
      id: string,
      color: string,
      level: TrackVisualLevel,
    ) => {
      expect(panel(id)).toHaveAttribute("data-level", level);
      expect(panel(id)).toHaveStyle({
        background: getTrackLevelStyle(color, level).panelBackground,
      });
    };
    const [red, orange, yellow] = TRACK_COLOR_PALETTE;
    expectLevel("271_dub", red, "selected");
    expectLevel("272_dub", orange, "normal");
    expectLevel("273_dub", yellow, "muted");

    fireEvent.click(
      within(panel("272_dub")).getByRole("button", { name: "272_dub" }),
    );
    expectLevel("271_dub", red, "normal");
    expectLevel("272_dub", orange, "selected");
    expectLevel("273_dub", yellow, "muted");

    await user.click(screen.getByRole("button", { name: "Mute 272_dub" }));
    expectLevel("271_dub", red, "normal");
    expectLevel("272_dub", orange, "muted");
    expectLevel("273_dub", yellow, "muted");

    await user.click(screen.getByRole("button", { name: "Solo 271_dub" }));
    expectLevel("271_dub", red, "normal");
    expectLevel("272_dub", orange, "muted");
    expectLevel("273_dub", yellow, "muted");

    fireEvent.click(
      within(panel("271_dub")).getByRole("button", { name: "271_dub" }),
    );
    expectLevel("271_dub", red, "selected");
    expectLevel("272_dub", orange, "muted");
    expectLevel("273_dub", yellow, "muted");

    await user.click(screen.getByRole("button", { name: "Mute 272_dub" }));
    expectLevel("272_dub", orange, "muted");
    await user.click(screen.getByRole("button", { name: "Solo 271_dub" }));
    expectLevel("271_dub", red, "selected");
    expectLevel("272_dub", orange, "normal");
    expectLevel("273_dub", yellow, "muted");

    dispatchKey("a", { ctrlKey: true });
    expect(readEditorState().selectedClipIds).toHaveLength(4);
    expect(screen.getByTestId("editor-lanes")).toHaveAttribute(
      "data-selected-clips",
      "271_dub-1,al_271,272_dub-1,273_dub-1",
    );
    expectLevel("271_dub", red, "selected");
    expectLevel("272_dub", orange, "normal");
    expectLevel("273_dub", yellow, "muted");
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

  it("keeps mute and solo exclusive per track with undo and redo", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);
    const mute271 = screen.getByRole("button", { name: "Mute 271_dub" });
    const solo271 = screen.getByRole("button", { name: "Solo 271_dub" });

    await user.click(solo271);
    expect(solo271).toHaveAttribute("aria-pressed", "true");
    expect(mute271).toHaveAttribute("aria-pressed", "false");

    await user.click(mute271);
    expect(mute271).toHaveAttribute("aria-pressed", "true");
    expect(solo271).toHaveAttribute("aria-pressed", "false");

    await user.click(mute271);
    expect(mute271).toHaveAttribute("aria-pressed", "false");
    expect(solo271).toHaveAttribute("aria-pressed", "false");

    dispatchKey("z", { ctrlKey: true });
    expect(mute271).toHaveAttribute("aria-pressed", "true");
    expect(solo271).toHaveAttribute("aria-pressed", "false");

    dispatchKey("z", { ctrlKey: true });
    expect(mute271).toHaveAttribute("aria-pressed", "false");
    expect(solo271).toHaveAttribute("aria-pressed", "true");

    dispatchKey("Z", { ctrlKey: true, shiftKey: true });
    expect(mute271).toHaveAttribute("aria-pressed", "true");
    expect(solo271).toHaveAttribute("aria-pressed", "false");

    const solo272 = screen.getByRole("button", { name: "Solo 272_dub" });
    const solo273 = screen.getByRole("button", { name: "Solo 273_dub" });
    const mute273 = screen.getByRole("button", { name: "Mute 273_dub" });
    await user.click(solo271);
    expect(mute271).toHaveAttribute("aria-pressed", "false");
    expect(solo271).toHaveAttribute("aria-pressed", "true");
    await user.click(solo272);
    await user.click(solo273);
    expect(solo272).toHaveAttribute("aria-pressed", "true");
    expect(solo273).toHaveAttribute("aria-pressed", "true");
    expect(mute273).toHaveAttribute("aria-pressed", "false");

    await user.click(mute271);
    expect(mute271).toHaveAttribute("aria-pressed", "true");
    expect(solo271).toHaveAttribute("aria-pressed", "false");
    expect(solo272).toHaveAttribute("aria-pressed", "true");
    expect(solo273).toHaveAttribute("aria-pressed", "true");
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

    // WAV: channels, sample rate, bit depth (no FLAC level, no lossy fields).
    expect(screen.getByLabelText("Bit depth")).toBeInTheDocument();
    expect(screen.getByLabelText("Sample rate")).toBeInTheDocument();
    expect(screen.getByLabelText("Channels")).toBeInTheDocument();
    expect(screen.getByLabelText("Format mismatch")).toBeInTheDocument();
    expect(screen.queryByLabelText("Level")).toBeNull();
    expect(screen.queryByLabelText("Level dB")).toBeNull();
    expect(screen.queryByLabelText("Bit rate mode")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Format" }));
    await user.click(screen.getByRole("button", { name: "MP3" }));
    expect(screen.queryByLabelText("Bit depth")).toBeNull();
    expect(screen.getByLabelText("Bit rate mode")).toBeInTheDocument();
    expect(screen.getByLabelText("Quality")).toBeInTheDocument();
    expect(screen.queryByLabelText("Level")).toBeNull();
    expect(screen.queryByLabelText("Level dB")).toBeNull();
    expect(loadDashboardSettings().format).toBe("mp3");

    // Preset mode offers Audacity presets; variable mode offers LAME 0..9.
    await user.click(screen.getByRole("button", { name: "Bit rate mode" }));
    await user.click(screen.getByRole("button", { name: "Variable" }));
    await user.click(screen.getByRole("button", { name: "Quality" }));
    expect(screen.getByRole("button", { name: "9" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "2" }));
    expect(loadDashboardSettings().bitRateMode).toBe("variable");
    expect(loadDashboardSettings().quality).toBe(2);

    await user.click(screen.getByRole("button", { name: "Bit rate mode" }));
    await user.click(screen.getByRole("button", { name: "Constant" }));
    await user.click(screen.getByRole("button", { name: "Quality" }));
    await user.click(screen.getByRole("button", { name: "128 kbps" }));
    expect(loadDashboardSettings().bitrateKbps).toBe(128);

    await user.click(screen.getByRole("button", { name: "Format" }));
    await user.click(screen.getByRole("button", { name: "M4A" }));
    expect(screen.queryByLabelText("Bit rate mode")).toBeNull();
    expect(screen.queryByLabelText("Bit depth")).toBeNull();
    expect(screen.getByLabelText("Quality")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Format" }));
    await user.click(screen.getByRole("button", { name: "FLAC" }));
    expect(screen.getByLabelText("Bit depth")).toBeInTheDocument();
    expect(screen.getByLabelText("Level")).toBeInTheDocument();
    expect(screen.queryByLabelText("Quality")).toBeNull();
  });

  it("edits the custom channel mapping matrix and persists it", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);
    await user.click(screen.getByRole("button", { name: /Dashboard/ }));

    expect(screen.queryByLabelText("Channel count")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Channels" }));
    await user.click(screen.getByRole("button", { name: "Custom mapping" }));
    expect(screen.getByLabelText("Channel count")).toBeInTheDocument();
    expect(screen.getByLabelText("Channel 1 left")).toHaveValue(1);
    expect(screen.getByLabelText("Channel 1 right")).toHaveValue(0);

    await user.click(screen.getByRole("button", { name: "Channel count" }));
    await user.click(screen.getByRole("button", { name: "3" }));
    expect(screen.getByLabelText("Channel 3 left")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Channel 3 left"), {
      target: { value: "0.5" },
    });
    fireEvent.change(screen.getByLabelText("Channel 3 right"), {
      target: { value: "0.25" },
    });
    const saved = loadDashboardSettings();
    expect(saved.channels).toBe("custom");
    expect(saved.customChannelCount).toBe(3);
    expect(saved.channelMatrix[2]).toEqual([0.5, 0.25]);
  });

  it("normalizes incompatible fields when switching format", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);
    await user.click(screen.getByRole("button", { name: /Dashboard/ }));
    await user.click(screen.getByRole("button", { name: "Bit depth" }));
    await user.click(screen.getByRole("button", { name: "32-bit float" }));
    expect(loadDashboardSettings().bitDepth).toBe(32);

    await user.click(screen.getByRole("button", { name: "Format" }));
    await user.click(screen.getByRole("button", { name: "FLAC" }));
    expect(loadDashboardSettings().bitDepth).toBe(24);
    expect(loadDashboardSettings().fileExtension).toBe("flac");
  });

  it("persists workspace retention selection and custom time from the settings dialog", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);
    await user.click(screen.getByRole("button", { name: "Editor settings" }));
    const select = screen.getByLabelText("Keep workspace files");
    expect(select).toHaveValue("5m");
    await user.selectOptions(select, "custom");
    const hours = screen.getByLabelText("Custom retention hours");
    const minutes = screen.getByLabelText("Custom retention minutes");
    await user.clear(hours);
    await user.type(hours, "1");
    expect(loadEditorSettings()).toMatchObject({
      workspaceRetention: "custom",
      workspaceRetentionCustomSeconds: 3900,
      workspaceRetentionTouched: true,
    });
    await user.selectOptions(select, "never");
    expect(loadEditorSettings()).toMatchObject({
      workspaceRetention: "never",
      workspaceRetentionCustomSeconds: 3900,
      workspaceRetentionTouched: true,
      fitTrackHeight: false,
      rememberTrackHeight: true,
    });
    expect(screen.queryByLabelText("Custom retention hours")).toBeNull();
    expect(minutes).not.toBeInTheDocument();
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
      workspaceRetention: "5m",
      workspaceRetentionCustomSeconds: 300,
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: false,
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

  it("shows grab cursor on hover and drags the playhead handle while paused without selecting", () => {
    render(<AudioEditorScreen />);
    const { ruler, capture, release } = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");
    expect(committed).toHaveTextContent("86400"); // 1.8s at 80 px/s, 600 frames/px
    expect(ruler.style.cursor).toBe("default");

    // Handle at x=144px (86400 / 600): hover -> grab.
    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 144,
      clientY: 20,
    });
    expect(ruler.style.cursor).toBe("grab");

    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 144,
      clientY: 20,
    });
    expect(capture).toHaveBeenCalledWith(1);
    expect(ruler.style.cursor).toBe("grabbing");
    expect(ruler).toHaveAttribute("data-playhead-dragging", "true");
    expect(document.body.style.cursor).toBe("grabbing");

    // Drag to x=300px -> 180000 frames (visual preview, not committed yet).
    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 300,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "180000");
    expect(ruler.style.cursor).toBe("grabbing");
    expect(committed).toHaveTextContent("86400");
    expect(document.body.style.cursor).toBe("grabbing");
    const state = readEditorState();
    expect(state.selection).toBeNull();
    expect(state.selectedClipIds).toEqual([]);
    expect(state.clips).toHaveLength(4);
    expect(state.selectedTrackId).toBe("271_dub");

    fireEvent.pointerUp(ruler, {
      pointerId: 1,
      clientX: 300,
      clientY: 20,
    });
    expect(release).toHaveBeenCalledWith(1);
    expect(committed).toHaveTextContent("180000");
    expect(ruler).toHaveAttribute("data-playhead-frame", "180000");
    expect(ruler).toHaveAttribute("data-playhead-dragging", "false");
    expect(ruler.style.cursor).toBe("grab");
    expect(document.body.style.cursor).toBe("");
    expect(readEditorState().selection).toBeNull();
    expect(readEditorState().selectedClipIds).toEqual([]);

    // Moving off the handle restores the default cursor.
    fireEvent.pointerMove(ruler, { pointerId: 2, clientX: 50, clientY: 20 });
    expect(ruler.style.cursor).toBe("default");
    fireEvent.pointerMove(ruler, { pointerId: 3, clientX: 300, clientY: 20 });
    expect(ruler.style.cursor).toBe("grab");
    fireEvent.pointerLeave(ruler);
    expect(ruler.style.cursor).toBe("default");
  });

  it("clamps a dragged playhead to the valid start and end bounds", () => {
    render(<AudioEditorScreen />);
    const { ruler } = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");

    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 144,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: -500,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "0");
    fireEvent.pointerUp(ruler, {
      pointerId: 1,
      clientX: -500,
      clientY: 20,
    });
    expect(committed).toHaveTextContent("0");
    expect(ruler.style.cursor).toBe("default");

    // Handle is now at x=0; drag far past the right edge -> sample project cap 20s.
    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 2,
      clientX: 0,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 2,
      clientX: 5000,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "960000");
    fireEvent.pointerUp(ruler, {
      pointerId: 2,
      clientX: 5000,
      clientY: 20,
    });
    expect(committed).toHaveTextContent("960000");
  });

  it("seeks on ruler click without starting a drag or touching selection", () => {
    render(<AudioEditorScreen />);
    const { ruler, capture } = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");

    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 240,
      clientY: 8,
    });
    expect(committed).toHaveTextContent("144000"); // 240px * 600
    expect(ruler).toHaveAttribute("data-playhead-dragging", "false");
    expect(capture).not.toHaveBeenCalled();
    expect(readEditorState().selection).toBeNull();
    expect(readEditorState().selectedClipIds).toEqual([]);

    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 300,
      clientY: 8,
    });
    expect(committed).toHaveTextContent("144000");

    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 2,
      clientX: 720,
      clientY: 8,
    });
    expect(committed).toHaveTextContent("432000");
  });

  it("cleans up an active playhead drag on pointer cancel and unmount", () => {
    const view = render(<AudioEditorScreen />);
    const { ruler, release } = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");

    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 144,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 300,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "180000");
    expect(document.body.style.cursor).toBe("grabbing");

    fireEvent.pointerCancel(ruler, { pointerId: 1 });
    expect(release).toHaveBeenCalledWith(1);
    expect(committed).toHaveTextContent("86400");
    expect(ruler).toHaveAttribute("data-playhead-dragging", "false");
    expect(ruler).toHaveAttribute("data-playhead-frame", "86400");
    expect(ruler.style.cursor).toBe("default");
    expect(document.body.style.cursor).toBe("");

    // Unmounting mid-drag must restore the body cursor and stop capture work.
    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 2,
      clientX: 144,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 2,
      clientX: 220,
      clientY: 20,
    });
    expect(document.body.style.cursor).toBe("grabbing");
    view.unmount();
    expect(document.body.style.cursor).toBe("");
  });
});

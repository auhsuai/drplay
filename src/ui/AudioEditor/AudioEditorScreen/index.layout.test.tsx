// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../../../i18n";
import { AudioEditorScreen } from "./index";
import { dispatchKey } from "./testUtils";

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
});

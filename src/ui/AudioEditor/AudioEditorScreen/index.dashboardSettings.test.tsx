// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DASHBOARD_SETTINGS_KEY,
  EDITOR_SETTINGS_KEY,
  loadDashboardSettings,
  loadEditorSettings,
} from "../../../audioEditor/settings";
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

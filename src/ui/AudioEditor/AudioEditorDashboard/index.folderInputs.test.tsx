// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchWithAuthMock = vi.fn();

vi.mock("../../../utils/apiClient", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/apiClient")>();
  return {
    ...actual,
    fetchWithAuth: (...args: unknown[]) =>
      fetchWithAuthMock(...args) as Promise<Response>,
  };
});
vi.mock("../../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import i18n from "../../../i18n";
import { loadDashboardSettings, normalizeDashboardSettings, saveDashboardSettings, type DashboardSettings } from "../../../audioEditor/settings";
import { AudioEditorDashboard } from "./index";
function Harness({
  initial,
  token = TOKEN,
  onPatch,
}: {
  initial: DashboardSettings;
  token?: string | null;
  onPatch?: (patch: Partial<DashboardSettings>) => void;
}) {
  const [settings, setSettings] = useState(initial);
  const settingsRef = useRef(initial);
  const handleChange = (patch: Partial<DashboardSettings>) => {
    onPatch?.(patch);
    const next = normalizeDashboardSettings({
      ...settingsRef.current,
      ...patch,
    });
    settingsRef.current = next;
    setSettings(next);
    saveDashboardSettings(next);
  };
  return (
    <AudioEditorDashboard
      settings={settings}
      onChange={handleChange}
      token={token}
    />
  );
}
import { TOKEN, ID1, ID2, jsonResponse, listResponse, getResponse, deferred, emptyInitial } from "./testUtils";

describe("AudioEditorDashboard folder fields", () => {
  beforeEach(async () => {
    localStorage.clear();
    fetchWithAuthMock.mockReset();
    await i18n.changeLanguage("en");
  });

  afterEach(async () => {
    cleanup();
    vi.useRealTimers();
    await i18n.changeLanguage("en");
  });
  it("shows a red X and error for a missing folder id", async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ error: {} }, 404));
    render(<Harness initial={emptyInitial()} />);
    const input = screen.getByLabelText("Export folder");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: ID2 } });
    fireEvent.blur(input);

    expect(
      await screen.findByText("Folder ID not found or you don't have access"),
    ).toBeVisible();
    const errorIcon = screen.getByTestId("dashboard-export-folder-error-icon");
    expect(errorIcon).toBeInTheDocument();
    expect(errorIcon.parentElement).toBe(input.parentElement);
    expect(errorIcon.getAttribute("class")).toContain("right-3");
    expect(errorIcon.getAttribute("class")).toContain("top-1/2");
    expect(errorIcon.getAttribute("class")).toContain("-translate-y-1/2");
    expect(errorIcon.getAttribute("class")).toContain("pointer-events-none");
    const errorText = screen.getByTestId("dashboard-export-folder-error");
    const label = screen.getByText("Export folder");
    expect(errorText.parentElement).toBe(label.parentElement);
    expect(label.parentElement?.contains(input)).toBe(false);
    expect(input.parentElement?.contains(errorText)).toBe(false);
    expect(input.className).toContain("pr-10");
    expect(screen.queryByTestId("dashboard-export-folder-path")).toBeNull();
    expect(input).toHaveValue(ID2);
    expect(loadDashboardSettings().exportFolderId).toBe("");
  });

  it("places status icons inside all three folder inputs consistently", async () => {
    const link = `https://drive.google.com/drive/folders/${ID1}`;
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/files/${ID1}`)) {
        return Promise.resolve(getResponse(ID1, "DubFolder"));
      }
      if (parsed.pathname.endsWith(`/files/${ID2}`)) {
        return Promise.resolve(getResponse(ID2, "ExportFolder"));
      }
      const q = parsed.searchParams.get("q") ?? "";
      const name = q.match(/name = '([^']+)'/)?.[1] ?? "Folder";
      return Promise.resolve(listResponse(`${name}-id`, name));
    });

    render(<Harness initial={emptyInitial()} />);
    const source = screen.getByLabelText("Source folder");
    const dub = screen.getByLabelText("Dub folder");
    const exp = screen.getByLabelText("Export folder");
    fireEvent.change(source, { target: { value: "Series/dub/ok" } });
    fireEvent.blur(source);
    fireEvent.change(dub, { target: { value: link } });
    fireEvent.blur(dub);
    fireEvent.change(exp, { target: { value: ID2 } });
    fireEvent.blur(exp);

    await screen.findByTestId("dashboard-source-folder-valid");
    await screen.findByTestId("dashboard-dub-folder-valid");
    await screen.findByTestId("dashboard-export-folder-valid");

    for (const [id, input] of [
      ["dashboard-source-folder", source],
      ["dashboard-dub-folder", dub],
      ["dashboard-export-folder", exp],
    ] as const) {
      const icon = screen.getByTestId(`${id}-valid`);
      expect(icon.parentElement).toBe(input.parentElement);
      expect(icon.getAttribute("class")).toContain("absolute");
      expect(icon.getAttribute("class")).toContain("right-3");
      expect(icon.getAttribute("class")).toContain("top-1/2");
      expect(icon.getAttribute("class")).toContain("-translate-y-1/2");
      expect(icon.getAttribute("class")).toContain("pointer-events-none");
      expect(input.className).toContain("pr-10");
      expect(input.className).toContain("text-ellipsis");
      expect(input.parentElement?.className).toContain("relative");
      expect(input.parentElement?.className).toContain("flex-1");
      expect(input.parentElement?.className).toContain("min-w-0");
    }
  });

  it("ignores stale validation responses when a newer input resolves first", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/files/${ID1}`)) return first.promise;
      if (parsed.pathname.endsWith(`/files/${ID2}`)) return second.promise;
      return Promise.resolve(jsonResponse({ error: {} }, 404));
    });

    render(<Harness initial={emptyInitial()} />);
    const input = screen.getByLabelText("Source folder");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: ID1 } });
    fireEvent.blur(input);
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    });

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: ID2 } });
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    fireEvent.blur(input);
    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      second.resolve(getResponse(ID2, "Second"));
      await Promise.resolve();
    });
    await screen.findByTestId("dashboard-source-folder-valid");
    expect(
      screen.getByTestId("dashboard-source-folder-path"),
    ).toHaveTextContent("/Second");
    expect(input).toHaveValue(ID2);

    await act(async () => {
      first.resolve(getResponse(ID1, "First"));
      await Promise.resolve();
    });
    expect(
      screen.getByTestId("dashboard-source-folder-path"),
    ).toHaveTextContent("/Second");
    expect(input).toHaveValue(ID2);
    expect(screen.queryByTestId("dashboard-source-folder-error")).toBeNull();
    expect(loadDashboardSettings().sourceFolderId).toBe(ID2);
  });

  it("debounces typing validation and validates immediately on Enter", async () => {
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      const q = parsed.searchParams.get("q") ?? "";
      const match = q.match(/name = '([^']+)'/);
      const name = match?.[1] ?? "Folder";
      return Promise.resolve(listResponse(`${name}-id`, name));
    });

    render(<Harness initial={emptyInitial()} />);
    const input = screen.getByLabelText("Source folder");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Series" } });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    await waitFor(
      () => {
        expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
      },
      { timeout: 2000 },
    );
    await screen.findByTestId("dashboard-source-folder-valid");
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(input).toHaveValue("Series");

    fireEvent.change(input, { target: { value: "Other" } });
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(loadDashboardSettings().sourceFolderId).toBe("Other-id");
    });
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();
    expect(input).toHaveValue("Other");
  });
});

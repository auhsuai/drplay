// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CachedMetadata } from "../../../utils/metadata";

const fetchWithAuthMock = vi.fn();
const getTrackMetadataMock = vi.fn();

vi.mock("../../../utils/apiClient", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/apiClient")>();
  return {
    ...actual,
    fetchWithAuth: (...args: unknown[]) =>
      fetchWithAuthMock(...args) as Promise<Response>,
  };
});
vi.mock("../../../utils/metadata", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/metadata")>();
  return {
    ...actual,
    getTrackMetadata: (...args: unknown[]) =>
      getTrackMetadataMock(...args) as Promise<CachedMetadata>,
  };
});
vi.mock("../../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import i18n from "../../../i18n";
import { FOLDER_MIME } from "../../../utils/driveApi";
import {
  DEFAULT_DASHBOARD_SETTINGS,
  type DashboardSettings,
} from "../../../audioEditor/settings";
import type { EpisodeDriveFile } from "../../../audioEditor/episodeScan";
import {
  dispatchEpisodeStatus,
  resetEpisodeStatusStoreForTests,
} from "../../../audioEditor/episodeStatus";
import { AudioEditorDashboard } from "./index";
import { clearEpisodeDurationCache } from "../useEpisodeDuration";

const TOKEN = "test-token";
const SOURCE_FOLDER = "srcFolderId1234567890abc";
const DUB_FOLDER = "dubFolderId1234567890abc";
const SOURCE_FOLDER_B = "srcFolderIdB1234567890ab";
const DUB_FOLDER_B = "dubFolderIdB1234567890ab";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function folderResponse(id: string, name: string): Response {
  return jsonResponse({
    id,
    name,
    mimeType: FOLDER_MIME,
    parents: ["root"],
    trashed: false,
  });
}

function driveAudio(
  id: string,
  name: string,
  md5 = `md5-${id}`,
): Record<string, string> {
  return {
    id,
    name,
    mimeType: "audio/wav",
    size: "96000",
    md5Checksum: md5,
  };
}

function makeSettings(
  sourceFolderId: string,
  dubFolderId: string,
): DashboardSettings {
  return {
    ...DEFAULT_DASHBOARD_SETTINGS,
    sourceFolderId,
    dubFolderId,
    channelMatrix: DEFAULT_DASHBOARD_SETTINGS.channelMatrix.map((row) =>
      row.slice(),
    ),
  };
}

function makeMetadata(over: Partial<CachedMetadata> = {}): CachedMetadata {
  return {
    title: "Episode",
    artist: "Unknown Artist",
    duration: 60,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    outcome: "success",
    v: 8,
    ...over,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockDriveListing(
  sourceFiles: Record<string, string>[],
  dubFiles: Record<string, string>[],
): void {
  fetchWithAuthMock.mockImplementation((url: string) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith(`/files/${SOURCE_FOLDER}`)) {
      return Promise.resolve(folderResponse(SOURCE_FOLDER, "Source"));
    }
    if (parsed.pathname.endsWith(`/files/${DUB_FOLDER}`)) {
      return Promise.resolve(folderResponse(DUB_FOLDER, "Dub"));
    }
    if (parsed.pathname.endsWith(`/files/${SOURCE_FOLDER_B}`)) {
      return Promise.resolve(folderResponse(SOURCE_FOLDER_B, "Source B"));
    }
    if (parsed.pathname.endsWith(`/files/${DUB_FOLDER_B}`)) {
      return Promise.resolve(folderResponse(DUB_FOLDER_B, "Dub B"));
    }
    const q = parsed.searchParams.get("q") ?? "";
    if (q.includes(`'${SOURCE_FOLDER}' in parents`)) {
      return Promise.resolve(jsonResponse({ files: sourceFiles }));
    }
    if (q.includes(`'${DUB_FOLDER}' in parents`)) {
      return Promise.resolve(jsonResponse({ files: dubFiles }));
    }
    if (q.includes(`'${SOURCE_FOLDER_B}' in parents`)) {
      return Promise.resolve(
        jsonResponse({ files: [driveAudio("src-b-1", "1_b.wav")] }),
      );
    }
    if (q.includes(`'${DUB_FOLDER_B}' in parents`)) {
      return Promise.resolve(
        jsonResponse({ files: [driveAudio("dub-b-1", "1_b_dub.wav")] }),
      );
    }
    return Promise.resolve(jsonResponse({ files: [] }));
  });
}

function fileRow(episode: number): HTMLElement {
  const row = screen.queryByTestId(`episode-row-${String(episode)}`);
  if (!row) throw new Error(`row ${String(episode)} not rendered`);
  return row;
}

function mockDurations(durations: Record<string, CachedMetadata | Error>) {
  getTrackMetadataMock.mockImplementation((fileId: string) => {
    const value = durations[fileId];
    if (value instanceof Error) return Promise.reject(value);
    if (value) return Promise.resolve(value);
    return Promise.resolve(makeMetadata({ duration: 10 }));
  });
}

describe("AudioEditorDashboard episode columns and durations", () => {
  beforeEach(async () => {
    localStorage.clear();
    resetEpisodeStatusStoreForTests();
    fetchWithAuthMock.mockReset();
    getTrackMetadataMock.mockReset();
    clearEpisodeDurationCache();
    await i18n.changeLanguage("en");
  });

  afterEach(async () => {
    cleanup();
    resetEpisodeStatusStoreForTests();
    await i18n.changeLanguage("en");
  });

  it("renders one row per episode with source and dub names and exact durations", async () => {
    mockDriveListing(
      [
        driveAudio("src-271", "271_source.wav"),
        driveAudio("src-272", "272_source.wav"),
        driveAudio("src-274-a", "274_a.wav"),
        driveAudio("src-274-b", "274_b.wav"),
        driveAudio("src-275", "275_source.wav"),
      ],
      [
        driveAudio("dub-271", "271_dub.wav"),
        driveAudio("dub-273", "273_dub.wav"),
        driveAudio("dub-274", "274_dub.wav"),
        driveAudio("dub-275", "275_dub.wav"),
      ],
    );
    mockDurations({
      "src-271": makeMetadata({ duration: 754 }),
      "dub-271": makeMetadata({ duration: 754.5 }),
      "src-272": makeMetadata({ duration: 60 }),
      "dub-273": makeMetadata({ duration: 3600 }),
      "dub-274": makeMetadata({ duration: 90 }),
      "src-275": makeMetadata({ duration: 12, durationEstimated: true }),
      "dub-275": makeMetadata({ v: 9, duration: 0, outcome: "parse_error" }),
    });

    render(
      <AudioEditorDashboard
        settings={makeSettings(SOURCE_FOLDER, DUB_FOLDER)}
        onChange={() => {}}
        token={TOKEN}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("episode-row-271")).not.toBeNull();
    });

    const row271 = fileRow(271);
    expect(within(row271).getByText("271_source.wav")).toBeInTheDocument();
    expect(within(row271).getByText("271_dub.wav")).toBeInTheDocument();
    await waitFor(() => {
      expect(within(row271).getByText("12:34")).toBeInTheDocument();
      expect(within(row271).getByText("12:34.5")).toBeInTheDocument();
    });
    expect(screen.getByTestId("episode-duration-source-271")).toHaveAttribute(
      "data-state",
      "ready",
    );
    expect(screen.getByTestId("episode-duration-dub-271")).toHaveAttribute(
      "data-state",
      "ready",
    );

    const row272 = fileRow(272);
    await waitFor(() => {
      expect(within(row272).getByText("1:00")).toBeInTheDocument();
    });
    expect(
      within(screen.getByTestId("episode-dub-272")).getByText("Missing dub"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("episode-dub-272")).toHaveAttribute(
      "data-state",
      "missing",
    );

    const row273 = fileRow(273);
    expect(
      within(screen.getByTestId("episode-source-273")).getByText(
        "Missing source",
      ),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(within(row273).getByText("1:00:00")).toBeInTheDocument();
    });

    expect(
      within(screen.getByTestId("episode-source-274")).getByText(
        "Duplicate source",
      ),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("episode-dub-274")).getByText("274_dub.wav"),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(
        within(screen.getByTestId("episode-duration-source-275")).getByText(
          "No duration",
        ),
      ).toBeInTheDocument();
      expect(
        within(screen.getByTestId("episode-duration-dub-275")).getByText(
          "Error",
        ),
      ).toBeInTheDocument();
    });
    expect(screen.getByTestId("episode-duration-source-275")).toHaveAttribute(
      "data-state",
      "error",
    );
    expect(screen.getByTestId("episode-duration-dub-275")).toHaveAttribute(
      "data-state",
      "error",
    );
    expect(screen.queryByText("0:00")).toBeNull();
    expect(getTrackMetadataMock).toHaveBeenCalledTimes(7);
  });

  it("shows a loading placeholder until duration metadata resolves", async () => {
    mockDriveListing(
      [driveAudio("src-271", "271_source.wav")],
      [driveAudio("dub-271", "271_dub.wav")],
    );
    const pending = deferred<CachedMetadata>();
    getTrackMetadataMock.mockReturnValue(pending.promise);

    render(
      <AudioEditorDashboard
        settings={makeSettings(SOURCE_FOLDER, DUB_FOLDER)}
        onChange={() => {}}
        token={TOKEN}
      />,
    );

    const duration = await screen.findByTestId("episode-duration-source-271");
    expect(duration).toHaveAttribute("data-state", "loading");
    expect(duration).toHaveTextContent("…");
    expect(duration).not.toHaveTextContent("0:00");

    await act(async () => {
      pending.resolve(makeMetadata({ duration: 754 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        screen.getByTestId("episode-duration-source-271"),
      ).toHaveTextContent("12:34");
    });
    expect(screen.getByTestId("episode-duration-source-271")).toHaveAttribute(
      "data-state",
      "ready",
    );
  });

  it("renders sample episodes with availability and never fetches metadata", () => {
    render(
      <AudioEditorDashboard
        settings={makeSettings("", "")}
        onChange={() => {}}
        token={TOKEN}
      />,
    );
    const row271 = fileRow(271);
    expect(within(row271).getByTestId("episode-source-271")).toHaveAttribute(
      "data-state",
      "sample",
    );
    expect(within(row271).getByTestId("episode-dub-271")).toHaveAttribute(
      "data-state",
      "sample",
    );
    expect(
      within(screen.getByTestId("episode-dub-273")).getByText("Missing dub"),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("episode-source-274")).getByText(
        "Missing source",
      ),
    ).toBeInTheDocument();
    expect(getTrackMetadataMock).not.toHaveBeenCalled();
  });

  it("shows the four episode status icons and updates when the store changes", () => {
    dispatchEpisodeStatus(271, "OPEN");
    dispatchEpisodeStatus(272, "OPEN");
    dispatchEpisodeStatus(272, "EDIT");
    dispatchEpisodeStatus(273, "OPEN");
    dispatchEpisodeStatus(273, "EXPORT_CONFIRMED");
    render(
      <AudioEditorDashboard
        settings={makeSettings("", "")}
        onChange={() => {}}
        token={TOKEN}
      />,
    );

    const status271 = screen.getByTestId("episode-status-271");
    const status272 = screen.getByTestId("episode-status-272");
    const status273 = screen.getByTestId("episode-status-273");
    const status274 = screen.getByTestId("episode-status-274");
    expect(status271).toHaveAttribute("data-status", "opened");
    expect(status271).toHaveAttribute("aria-label", "Opened");
    expect(status272).toHaveAttribute("data-status", "editing");
    expect(status272).toHaveAttribute("aria-label", "Edited");
    expect(status273).toHaveAttribute("data-status", "exported");
    expect(status273).toHaveAttribute("aria-label", "Exported");
    expect(status274).toHaveAttribute("data-status", "unopened");
    expect(status274).toHaveAttribute("aria-label", "Unopened");
    expect(status271.querySelector("svg")).not.toBeNull();
    expect(status272.querySelector("svg")).not.toBeNull();
    expect(status273.querySelector("svg")).not.toBeNull();
    expect(status274.querySelector("svg")).not.toBeNull();

    act(() => {
      dispatchEpisodeStatus(274, "OPEN");
    });
    expect(screen.getByTestId("episode-status-274")).toHaveAttribute(
      "data-status",
      "opened",
    );
  });

  it("paints only the selected episode row with DrPlay selected tint and keeps status icons readable", () => {
    dispatchEpisodeStatus(272, "OPEN");
    dispatchEpisodeStatus(273, "OPEN");
    dispatchEpisodeStatus(273, "EDIT");
    const { rerender } = render(
      <AudioEditorDashboard
        settings={makeSettings("", "")}
        onChange={() => {}}
        token={TOKEN}
        selectedEpisode={272}
      />,
    );

    const row271 = screen.getByTestId("episode-row-271");
    const row272 = screen.getByTestId("episode-row-272");
    const row273 = screen.getByTestId("episode-row-273");
    expect(row272).toHaveAttribute("data-selected", "true");
    expect(row272).toHaveAttribute("aria-current", "true");
    expect(row272.className).toContain("bg-brand-primary/10");
    expect(row272.className).toContain("dark:bg-brand-primary/20");
    expect(row272).toContainElement(screen.getByTestId("episode-status-272"));
    expect(screen.getByTestId("episode-status-272")).toHaveAttribute(
      "data-status",
      "opened",
    );
    expect(row271).toHaveAttribute("data-selected", "false");
    expect(row271).not.toHaveAttribute("aria-current");
    expect(row271.className).not.toContain("bg-brand-primary/10");
    expect(row273.className).not.toContain("bg-brand-primary/10");

    rerender(
      <AudioEditorDashboard
        settings={makeSettings("", "")}
        onChange={() => {}}
        token={TOKEN}
        selectedEpisode={273}
      />,
    );
    expect(screen.getByTestId("episode-row-272")).toHaveAttribute(
      "data-selected",
      "false",
    );
    expect(screen.getByTestId("episode-row-272").className).not.toContain(
      "bg-brand-primary/10",
    );
    expect(screen.getByTestId("episode-row-272")).not.toHaveAttribute(
      "aria-current",
    );
    expect(screen.getByTestId("episode-row-273")).toHaveAttribute(
      "data-selected",
      "true",
    );
    expect(screen.getByTestId("episode-row-273").className).toContain(
      "bg-brand-primary/10",
    );
    expect(screen.getByTestId("episode-status-272")).toHaveAttribute(
      "data-status",
      "opened",
    );
    expect(screen.getByTestId("episode-status-273")).toHaveAttribute(
      "data-status",
      "editing",
    );

    rerender(
      <AudioEditorDashboard
        settings={makeSettings("", "")}
        onChange={() => {}}
        token={TOKEN}
        selectedEpisode={null}
      />,
    );
    for (const episode of [271, 272, 273, 274]) {
      const row = screen.getByTestId(`episode-row-${String(episode)}`);
      expect(row).toHaveAttribute("data-selected", "false");
      expect(row.className).not.toContain("bg-brand-primary/10");
    }
  });

  it("keeps the row click opening the episode with source and dub files", async () => {
    mockDriveListing(
      [driveAudio("src-271", "271_source.wav")],
      [driveAudio("dub-271", "271_dub.wav")],
    );
    mockDurations({});
    const onOpenEpisode = vi.fn();
    render(
      <AudioEditorDashboard
        settings={makeSettings(SOURCE_FOLDER, DUB_FOLDER)}
        onChange={() => {}}
        token={TOKEN}
        onOpenEpisode={onOpenEpisode}
      />,
    );
    const openButton = await screen.findByRole("button", {
      name: "Open episode 271",
    });
    fireEvent.click(openButton);
    expect(onOpenEpisode).toHaveBeenCalledTimes(1);
    const [entry, files] = onOpenEpisode.mock.calls[0] as [
      { episode: number },
      { source: EpisodeDriveFile; dub: EpisodeDriveFile },
    ];
    expect(entry.episode).toBe(271);
    expect(files.source.id).toBe("src-271");
    expect(files.dub.id).toBe("dub-271");
  });

  it("drops a stale duration from the old folder after folders change", async () => {
    const oldPending = deferred<CachedMetadata>();
    getTrackMetadataMock.mockImplementation((fileId: string) => {
      if (fileId === "src-b-1") {
        return Promise.resolve(makeMetadata({ duration: 42 }));
      }
      if (fileId === "dub-b-1") {
        return Promise.resolve(makeMetadata({ duration: 43 }));
      }
      return oldPending.promise;
    });
    // Both folders list one episode with the same number, so React reuses the
    // row key and the stale-response guard is what keeps the new duration.
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/files/${SOURCE_FOLDER}`)) {
        return Promise.resolve(folderResponse(SOURCE_FOLDER, "Source"));
      }
      if (parsed.pathname.endsWith(`/files/${DUB_FOLDER}`)) {
        return Promise.resolve(folderResponse(DUB_FOLDER, "Dub"));
      }
      if (parsed.pathname.endsWith(`/files/${SOURCE_FOLDER_B}`)) {
        return Promise.resolve(folderResponse(SOURCE_FOLDER_B, "Source B"));
      }
      if (parsed.pathname.endsWith(`/files/${DUB_FOLDER_B}`)) {
        return Promise.resolve(folderResponse(DUB_FOLDER_B, "Dub B"));
      }
      const q = parsed.searchParams.get("q") ?? "";
      if (q.includes(`'${SOURCE_FOLDER}' in parents`)) {
        return Promise.resolve(
          jsonResponse({ files: [driveAudio("src-old-1", "1_old.wav")] }),
        );
      }
      if (q.includes(`'${DUB_FOLDER}' in parents`)) {
        return Promise.resolve(
          jsonResponse({ files: [driveAudio("dub-old-1", "1_old_dub.wav")] }),
        );
      }
      if (q.includes(`'${SOURCE_FOLDER_B}' in parents`)) {
        return Promise.resolve(
          jsonResponse({ files: [driveAudio("src-b-1", "1_b.wav")] }),
        );
      }
      if (q.includes(`'${DUB_FOLDER_B}' in parents`)) {
        return Promise.resolve(
          jsonResponse({ files: [driveAudio("dub-b-1", "1_b_dub.wav")] }),
        );
      }
      return Promise.resolve(jsonResponse({ files: [] }));
    });

    const { rerender } = render(
      <AudioEditorDashboard
        settings={makeSettings(SOURCE_FOLDER, DUB_FOLDER)}
        onChange={() => {}}
        token={TOKEN}
      />,
    );
    expect(await screen.findByText("1_old.wav")).toBeInTheDocument();

    rerender(
      <AudioEditorDashboard
        settings={makeSettings(SOURCE_FOLDER_B, DUB_FOLDER_B)}
        onChange={() => {}}
        token={TOKEN}
      />,
    );
    expect(await screen.findByText("1_b.wav")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText("0:42")).toBeInTheDocument();
    });

    await act(async () => {
      oldPending.resolve(makeMetadata({ duration: 999 }));
      await Promise.resolve();
    });
    expect(screen.getByText("0:42")).toBeInTheDocument();
    expect(screen.queryByText("16:39")).toBeNull();
  });
});

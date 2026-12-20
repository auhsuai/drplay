// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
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

import { FOLDER_MIME } from "../../../utils/driveApi";
import {
  DEFAULT_DASHBOARD_SETTINGS,
  type DashboardSettings,
} from "../../../audioEditor/settings";
import { AudioEditorDashboard } from "./index";
import { clearEpisodeDurationCache } from "../useEpisodeDuration";

const EPISODE_COUNT = 60;
const LIST_VIEWPORT_HEIGHT = 280;
const ROW_HEIGHT = 56;
const SOURCE_FOLDER = "srcFolderId1234567890abc";
const DUB_FOLDER = "dubFolderId1234567890abc";

const offsetHeightDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "offsetHeight",
);
const offsetWidthDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "offsetWidth",
);

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function settings(): DashboardSettings {
  return {
    ...DEFAULT_DASHBOARD_SETTINGS,
    sourceFolderId: SOURCE_FOLDER,
    dubFolderId: DUB_FOLDER,
    channelMatrix: DEFAULT_DASHBOARD_SETTINGS.channelMatrix.map((row) =>
      row.slice(),
    ),
  };
}

function mountedEpisodes(): number[] {
  return [...document.querySelectorAll('[data-testid^="episode-row-"]')].map(
    (node) =>
      Number(
        (node.getAttribute("data-testid") ?? "").replace("episode-row-", ""),
      ),
  );
}

function requestedFileIds(): string[] {
  return getTrackMetadataMock.mock.calls.map((call) => String(call[0]));
}

describe("AudioEditorDashboard episode list windowing", () => {
  beforeEach(() => {
    localStorage.clear();
    fetchWithAuthMock.mockReset();
    getTrackMetadataMock.mockReset();
    clearEpisodeDurationCache();
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        const testId = this.getAttribute("data-testid") ?? "";
        if (testId === "episode-list-scroll") return LIST_VIEWPORT_HEIGHT;
        if (testId.startsWith("episode-row-")) return ROW_HEIGHT;
        return 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        return 800;
      },
    });

    const sources = Array.from({ length: EPISODE_COUNT }, (_, index) => {
      const episode = index + 1;
      return {
        id: `src-${String(episode)}`,
        name: `${String(episode)}_source.wav`,
        mimeType: "audio/wav",
        size: "96000",
        md5Checksum: `md5-src-${String(episode)}`,
      };
    });
    const dubs = Array.from({ length: EPISODE_COUNT }, (_, index) => {
      const episode = index + 1;
      return {
        id: `dub-${String(episode)}`,
        name: `${String(episode)}_dub.wav`,
        mimeType: "audio/wav",
        size: "96000",
        md5Checksum: `md5-dub-${String(episode)}`,
      };
    });
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/files/${SOURCE_FOLDER}`)) {
        return Promise.resolve(
          jsonResponse({
            id: SOURCE_FOLDER,
            name: "Source",
            mimeType: FOLDER_MIME,
            parents: ["root"],
            trashed: false,
          }),
        );
      }
      if (parsed.pathname.endsWith(`/files/${DUB_FOLDER}`)) {
        return Promise.resolve(
          jsonResponse({
            id: DUB_FOLDER,
            name: "Dub",
            mimeType: FOLDER_MIME,
            parents: ["root"],
            trashed: false,
          }),
        );
      }
      const q = parsed.searchParams.get("q") ?? "";
      if (q.includes(`'${SOURCE_FOLDER}' in parents`)) {
        return Promise.resolve(jsonResponse({ files: sources }));
      }
      if (q.includes(`'${DUB_FOLDER}' in parents`)) {
        return Promise.resolve(jsonResponse({ files: dubs }));
      }
      return Promise.resolve(jsonResponse({ files: [] }));
    });
    getTrackMetadataMock.mockImplementation((fileId: string) => {
      const episode = Number(fileId.replace(/^\D+/, ""));
      return Promise.resolve({
        title: fileId,
        artist: "Unknown Artist",
        duration: episode,
        durationEstimated: false,
        pictureData: null,
        pictureDataFull: null,
        outcome: "success",
        v: 8,
      } satisfies CachedMetadata);
    });
  });

  afterEach(() => {
    cleanup();
  });

  afterAll(() => {
    if (offsetHeightDescriptor) {
      Object.defineProperty(
        HTMLElement.prototype,
        "offsetHeight",
        offsetHeightDescriptor,
      );
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
    }
    if (offsetWidthDescriptor) {
      Object.defineProperty(
        HTMLElement.prototype,
        "offsetWidth",
        offsetWidthDescriptor,
      );
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "offsetWidth");
    }
  });

  it("renders only the visible window and fetches metadata only for mounted rows", async () => {
    render(
      <AudioEditorDashboard
        settings={settings()}
        onChange={() => {}}
        token="test-token"
      />,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("episode-row-1")).not.toBeNull();
    });
    await waitFor(() => {
      expect(getTrackMetadataMock.mock.calls.length).toBeGreaterThan(0);
    });

    const initialRows = mountedEpisodes();
    expect(initialRows.length).toBeGreaterThan(0);
    expect(initialRows.length).toBeLessThan(20);
    expect(initialRows.length).toBeLessThan(EPISODE_COUNT);
    expect(screen.queryByTestId("episode-row-50")).toBeNull();
    const initialRequests = requestedFileIds();
    expect(initialRequests.length).toBeLessThan(40);
    expect(initialRequests.length).toBeLessThan(EPISODE_COUNT * 2);
    expect(
      initialRequests.every((id) => Number(id.replace(/^\D+/, "")) <= 12),
    ).toBe(true);

    const scrollEl = screen.getByTestId("episode-list-scroll");
    scrollEl.scrollTop = 40 * ROW_HEIGHT;
    fireEvent.scroll(scrollEl);

    await waitFor(() => {
      expect(screen.queryByTestId("episode-row-41")).not.toBeNull();
    });
    const scrolledRows = mountedEpisodes();
    expect(scrolledRows).toContain(41);
    expect(scrolledRows).not.toContain(1);
    expect(scrolledRows.length).toBeLessThan(20);
    await waitFor(() => {
      expect(requestedFileIds()).toContain("src-41");
    });
    expect(requestedFileIds().length).toBeLessThan(60);

    const callsAfterScroll = getTrackMetadataMock.mock.calls.length;
    scrollEl.scrollTop = 0;
    fireEvent.scroll(scrollEl);
    await waitFor(() => {
      expect(screen.queryByTestId("episode-row-1")).not.toBeNull();
    });
    await waitFor(() => {
      expect(screen.getByTestId("episode-duration-source-1")).toHaveTextContent(
        "0:01",
      );
    });
    const src1Calls = requestedFileIds().filter((id) => id === "src-1").length;
    expect(src1Calls).toBe(1);
    expect(getTrackMetadataMock.mock.calls.length).toBeGreaterThanOrEqual(
      callsAfterScroll,
    );
    expect(getTrackMetadataMock.mock.calls.length).toBeLessThan(70);
  });
});

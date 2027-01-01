// @vitest-environment jsdom
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useLocateFile } from "./useLocateFile";
import type { DriveFile } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import {
  HHPANDA_ROOT_ID,
  HHPANDA_ROOT_NAME,
  hhpandaEpisodeId,
  hhpandaShowFolderId,
} from "../utils/hhpandaRoot";
import {
  STP_ROOT_ID,
  STP_ROOT_NAME,
  stpEpisodeId,
  stpShowFolderId,
} from "../utils/sieutamphimRoot";
import {
  SOURCE3_ROOT_ID,
  SOURCE3_ROOT_NAME,
  source3EpisodeId,
  source3ServerFolderId,
} from "../utils/source3Root";
import {
  readDisplayFilterQuery,
  writeDisplayFilterQuery,
} from "../utils/displayFilter";
import {
  peekLocateReturnContext,
  resetLocateReturnState,
} from "../utils/locateReturn";
import {
  CURRENT,
  FAKE_TIMERS_TOFAKE,
  TOKEN,
  apiResp,
  fireLocate,
  flushAsyncWork,
  locateAndWait,
} from "./useLocateFile.testUtils";

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const filesGetMock = vi.hoisted(() => vi.fn());
const telegramTrackGetMock = vi.hoisted(() => vi.fn());
const telegramTopicGetMock = vi.hoisted(() => vi.fn());
const hhpandaShowsGetMock = vi.hoisted(() => vi.fn());
const hhpandaEpisodesWhereMock = vi.hoisted(() => vi.fn());
const stpShowsGetMock = vi.hoisted(() => vi.fn());
const stpEpisodesWhereMock = vi.hoisted(() => vi.fn());
const source3ShowsGetMock = vi.hoisted(() => vi.fn());
const source3EpisodesWhereMock = vi.hoisted(() => vi.fn());
const captureErrorMock = vi.hoisted(() => vi.fn());
const showErrorToastMock = vi.hoisted(() => vi.fn());
const showInfoToastMock = vi.hoisted(() => vi.fn());
const showSuccessToastMock = vi.hoisted(() => vi.fn());

vi.mock("../utils/apiClient", () => ({
  fetchWithAuth: fetchWithAuthMock,
}));

vi.mock("../db/db", () => ({
  db: {
    files: { get: filesGetMock },
    telegramTracks: { get: telegramTrackGetMock },
    telegramTopics: { get: telegramTopicGetMock },
    hhpandaShows: { get: hhpandaShowsGetMock },
    hhpandaEpisodes: { where: hhpandaEpisodesWhereMock },
    stpShows: { get: stpShowsGetMock },
    stpEpisodes: { where: stpEpisodesWhereMock },
    source3Shows: { get: source3ShowsGetMock },
    source3Episodes: { where: source3EpisodesWhereMock },
  },
}));

vi.mock("../utils/errorLog", () => ({
  captureError: captureErrorMock,
}));

vi.mock("../utils/simpleToast", () => ({
  showErrorToast: showErrorToastMock,
  showInfoToast: showInfoToastMock,
  showSuccessToast: showSuccessToastMock,
}));

vi.mock("react-i18next", () => {
  const t = (key: string, defaultValue?: unknown) =>
    typeof defaultValue === "string" ? defaultValue : key;
  return { useTranslation: () => ({ t }) };
});

let setters: {
  setCurrentFolderId: Mock;
  setCurrentFolderName: Mock;
  setFolderHistory: Mock;
  setActiveTab: Mock;
  setIsLoadingTracks: Mock;
};
let unmountHook: (() => void) | undefined;

function fakeListTable(whereMock: Mock) {
  const table = (rows: unknown[]) => ({
    equals: () => ({ toArray: () => Promise.resolve(rows) }),
  });
  const reset = () => {
    whereMock.mockReset();
    whereMock.mockReturnValue(table([]));
  };
  const setRows = (rows: unknown[]) => {
    whereMock.mockReturnValueOnce(table(rows));
  };
  return { reset, setRows };
}

const hhpandaTable = fakeListTable(hhpandaEpisodesWhereMock);
const stpTable = fakeListTable(stpEpisodesWhereMock);
const source3Table = fakeListTable(source3EpisodesWhereMock);

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS_TOFAKE] });
  vi.clearAllMocks();
  telegramTrackGetMock.mockResolvedValue(undefined);
  telegramTopicGetMock.mockResolvedValue(undefined);
  hhpandaShowsGetMock.mockResolvedValue(undefined);
  stpShowsGetMock.mockResolvedValue(undefined);
  source3ShowsGetMock.mockResolvedValue(undefined);
  hhpandaTable.reset();
  stpTable.reset();
  source3Table.reset();
  localStorage.clear();
  resetLocateReturnState();
  setHhpandaGateEnabled(true);
  useDriveStore.setState({
    rootFolders: [],
    currentFolderId: "source-folder",
    currentFolderName: "Source",
    folderHistory: [{ id: "root", name: "My Drive" }],
    sortOption: "name_natural",
    myDriveScroll: null,
  });
  setters = {
    setCurrentFolderId: vi.fn(),
    setCurrentFolderName: vi.fn(),
    setFolderHistory: vi.fn(),
    setActiveTab: vi.fn(),
    setIsLoadingTracks: vi.fn(),
  };
});

afterEach(() => {
  unmountHook?.();
  unmountHook = undefined;
  useDriveStore.setState({ rootFolders: [] });
  resetLocateReturnState();
  vi.useRealTimers();
});

function mountLocate(token: string | null = TOKEN) {
  const utils = renderHook(() =>
    useLocateFile(
      token,
      CURRENT,
      setters.setCurrentFolderId,
      setters.setCurrentFolderName,
      setters.setFolderHistory,
      setters.setActiveTab,
      setters.setIsLoadingTracks,
    ),
  );
  unmountHook = utils.unmount;
  return utils;
}

function seedDb(map: Record<string, Partial<DriveFile> | undefined>) {
  filesGetMock.mockImplementation((key: unknown) => {
    const id = Array.isArray(key)
      ? (key[key.length - 1] as string)
      : (key as string);
    return Promise.resolve(map[id]);
  });
}

describe("useLocateFile — locate failures surface a toast (slice 4.4)", () => {
  it("Drive file missing from Dexie and API has no parents -> file_not_found toast, no tab switch", async () => {
    seedDb({});
    fetchWithAuthMock.mockResolvedValue(apiResp({ parents: [] }));
    mountLocate();

    await locateAndWait({ fileId: "gone" });

    expect(showErrorToastMock).toHaveBeenCalledWith("locate.file_not_found");
    expect(setters.setActiveTab).not.toHaveBeenCalled();
    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
  });

  it("Drive file exists without parentId and API has no parents -> parent_unknown toast", async () => {
    seedDb({ fx: { id: "fx", name: "File X" } });
    fetchWithAuthMock.mockResolvedValue(apiResp({ parents: [] }));
    mountLocate();

    await locateAndWait({ fileId: "fx" });

    expect(showErrorToastMock).toHaveBeenCalledWith("locate.parent_unknown");
    expect(setters.setActiveTab).not.toHaveBeenCalled();
  });

  it("Drive locate with no access token -> drive_unavailable toast", async () => {
    mountLocate(null);

    await locateAndWait({ fileId: "fz" });

    expect(showErrorToastMock).toHaveBeenCalledWith("locate.drive_unavailable");
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it("Telegram track whose root is missing -> telegram_root_missing toast", async () => {
    mountLocate(null);

    await locateAndWait({ fileId: "-1001:7" });

    expect(showErrorToastMock).toHaveBeenCalledWith(
      "locate.telegram_root_missing",
    );
    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
  });

  it("Telegram forum track with unresolved topic -> telegram_topic_missing toast, no root fallback highlight", async () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "telegram--1001",
          name: "TG Forum",
          source: "telegram",
          telegramPeerId: "-1001",
          telegramForum: true,
        },
      ],
    });
    telegramTrackGetMock.mockResolvedValue({ topicId: null });
    const utils = mountLocate(null);

    await locateAndWait({ fileId: "-1001:7" });

    expect(showErrorToastMock).toHaveBeenCalledWith(
      "locate.telegram_topic_missing",
    );
    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
    expect(utils.result.current.highlightedFileId).toBeNull();
  });

  it("hidden-source gate off -> source_gate_disabled toast", async () => {
    setHhpandaGateEnabled(false);
    useDriveStore.setState({
      rootFolders: [
        { id: HHPANDA_ROOT_ID, name: HHPANDA_ROOT_NAME, source: "hhpanda" },
      ],
    });
    mountLocate();

    await locateAndWait({
      fileId: hhpandaEpisodeId("tien-nghich", "tap-1"),
    });

    expect(showErrorToastMock).toHaveBeenCalledWith(
      "locate.source_gate_disabled",
    );
    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
  });

  it("unparseable legacy hhpanda- id -> invalid_id toast (no silent return)", async () => {
    useDriveStore.setState({
      rootFolders: [
        { id: HHPANDA_ROOT_ID, name: HHPANDA_ROOT_NAME, source: "hhpanda" },
      ],
    });
    const utils = mountLocate();

    await locateAndWait({ fileId: "hhpanda-legacy" });

    expect(showErrorToastMock).toHaveBeenCalledWith("locate.invalid_id");
    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
    expect(utils.result.current.highlightedFileId).toBeNull();
  });

  it("HHPanda episode no longer in cached show rows -> episode_missing toast", async () => {
    useDriveStore.setState({
      rootFolders: [
        { id: HHPANDA_ROOT_ID, name: HHPANDA_ROOT_NAME, source: "hhpanda" },
      ],
    });
    hhpandaTable.setRows([{ showSlug: "tien-nghich", ep: "tap-2" }]);
    mountLocate();

    await locateAndWait({
      fileId: hhpandaEpisodeId("tien-nghich", "tap-1"),
    });

    expect(showErrorToastMock).toHaveBeenCalledWith("locate.episode_missing");
    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
  });
});

describe("useLocateFile — episode id fallback by episode number / epKey (slice 4.4)", () => {
  it("HHPanda episode id falls back to the row with the same episode number and highlights it", async () => {
    useDriveStore.setState({
      rootFolders: [
        { id: HHPANDA_ROOT_ID, name: HHPANDA_ROOT_NAME, source: "hhpanda" },
      ],
    });
    hhpandaTable.setRows([
      { showSlug: "tien-nghich", ep: "tap-2" },
      { showSlug: "tien-nghich", ep: "tap-05" },
    ]);
    const utils = mountLocate();

    await locateAndWait({
      fileId: hhpandaEpisodeId("tien-nghich", "tap-5"),
      parentName: "Tiên Nghịch",
    });

    expect(hhpandaEpisodesWhereMock).toHaveBeenCalledWith(
      "[accountId+showSlug]",
    );
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(
      hhpandaShowFolderId("tien-nghich"),
    );
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: hhpandaEpisodeId("tien-nghich", "tap-05"),
      folderId: hhpandaShowFolderId("tien-nghich"),
    });
  });

  it("SieuTamPhim episode id falls back by episode number within the show", async () => {
    useDriveStore.setState({
      rootFolders: [
        { id: STP_ROOT_ID, name: STP_ROOT_NAME, source: "sieutamphim" },
      ],
    });
    stpTable.setRows([
      { showSlug: "slug-a", ep: "1" },
      { showSlug: "slug-a", ep: "2" },
    ]);
    const utils = mountLocate();

    await locateAndWait({
      fileId: stpEpisodeId("slug-a", "tap-02"),
      parentName: "Show A",
    });

    expect(stpEpisodesWhereMock).toHaveBeenCalledWith("[accountId+showSlug]");
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(
      stpShowFolderId("slug-a"),
    );
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: stpEpisodeId("slug-a", "2"),
      folderId: stpShowFolderId("slug-a"),
    });
  });

  it("Rophim episode reference by epKey falls back to that episode's current choice and server folder", async () => {
    const SHOW_ID = "vs3_1234567890abcdef12345678";
    const CHOICE_ID = "ve3_abcdef1234567890abcdef12";
    useDriveStore.setState({
      rootFolders: [
        { id: SOURCE3_ROOT_ID, name: SOURCE3_ROOT_NAME, source: "source3" },
      ],
    });
    source3Table.setRows([
      {
        showSlug: SHOW_ID,
        serverKey: "kk:vietsub",
        epKey: "2",
        choices: [
          {
            id: CHOICE_ID,
            serverKey: "kk:vietsub",
            serverLabel: "KK - Vietsub",
            kind: "hls",
            playable: true,
          },
        ],
      },
    ]);
    const utils = mountLocate();

    await locateAndWait({
      fileId: `source3:${SHOW_ID}:tap-2`,
      parentName: "KK - Vietsub (12 tập)",
    });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(
      source3ServerFolderId(SHOW_ID, "kk:vietsub"),
    );
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: source3EpisodeId(SHOW_ID, CHOICE_ID),
      folderId: source3ServerFolderId(SHOW_ID, "kk:vietsub"),
    });
  });

  it("Rophim canonical choice id missing from non-empty show rows -> episode_missing toast", async () => {
    const SHOW_ID = "vs3_1234567890abcdef12345678";
    const OTHER_CHOICE = "ve3_111111111111111111111111";
    const MISSING_CHOICE = "ve3_222222222222222222222222";
    useDriveStore.setState({
      rootFolders: [
        { id: SOURCE3_ROOT_ID, name: SOURCE3_ROOT_NAME, source: "source3" },
      ],
    });
    source3Table.setRows([
      {
        showSlug: SHOW_ID,
        serverKey: "kk:vietsub",
        epKey: "1",
        choices: [
          {
            id: OTHER_CHOICE,
            serverKey: "kk:vietsub",
            serverLabel: "KK - Vietsub",
            kind: "hls",
            playable: true,
          },
        ],
      },
    ]);
    mountLocate();

    await locateAndWait({
      fileId: source3EpisodeId(SHOW_ID, MISSING_CHOICE),
    });

    expect(showErrorToastMock).toHaveBeenCalledWith("locate.episode_missing");
    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
  });
});

describe("useLocateFile — locate uses local metadata first and avoids idle tab/skeleton", () => {
  it("uses detail.parentId/parentName without waiting for the parents API", async () => {
    seedDb({
      "dest-direct": {
        id: "dest-direct",
        name: "Dest Direct",
        parentId: "root",
      },
    });
    const utils = mountLocate();

    await locateAndWait({
      fileId: "fa",
      parentId: "dest-direct",
      parentName: "Dest Direct",
    });

    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(setters.setActiveTab).toHaveBeenCalledWith("My Drive");
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("dest-direct");
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("Dest Direct");
    expect(utils.result.current.highlightedFileId?.id).toBe("fa");
  });

  it("uses the Dexie parentId before calling the parents API", async () => {
    seedDb({
      fd: { id: "fd", name: "File D", parentId: "dest-db" },
      "dest-db": { id: "dest-db", name: "Dest DB", parentId: "root" },
    });
    const utils = mountLocate();

    await locateAndWait({ fileId: "fd" });

    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("dest-db");
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("Dest DB");
    expect(utils.result.current.highlightedFileId?.id).toBe("fd");
  });

  it("only falls back to getFileParents when parentId is missing; while it waits it keeps the old screen (no tab switch, no loading skeleton)", async () => {
    let releaseParents!: (value: Response) => void;
    const parentsGate = new Promise<Response>((resolve) => {
      releaseParents = resolve;
    });
    seedDb({
      "dest-api": { id: "dest-api", name: "Dest API", parentId: "root" },
    });
    fetchWithAuthMock.mockImplementation((url: unknown) => {
      if (String(url).includes("fields=parents")) return parentsGate;
      return Promise.resolve(apiResp({ name: "Dest API" }));
    });
    const utils = mountLocate();

    await act(async () => {
      fireLocate({ fileId: "f-api" });
      await flushAsyncWork();
    });

    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    expect(String(fetchWithAuthMock.mock.calls[0]?.[0])).toContain(
      "fields=parents",
    );
    expect(setters.setActiveTab).not.toHaveBeenCalled();
    expect(setters.setIsLoadingTracks).not.toHaveBeenCalled();
    expect(utils.result.current.highlightedFileId).toBeNull();

    await act(async () => {
      releaseParents(apiResp({ parents: ["dest-api"] }));
      await flushAsyncWork();
    });

    expect(setters.setActiveTab).toHaveBeenCalledWith("My Drive");
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("dest-api");
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("Dest API");
    expect(utils.result.current.highlightedFileId?.id).toBe("f-api");
  });

  it("clears the persistent display filter so the target row can enter filteredItems", async () => {
    writeDisplayFilterQuery("type:flac");
    expect(readDisplayFilterQuery()).toBe("type:flac");
    seedDb({
      ff: { id: "ff", name: "File F", parentId: "dest-f" },
      "dest-f": { id: "dest-f", name: "Dest F", parentId: "root" },
    });
    mountLocate();

    await locateAndWait({ fileId: "ff" });

    expect(readDisplayFilterQuery()).toBe("");
  });
});

describe("useLocateFile — request sequence guard (slice 4.4)", () => {
  it("a newer locate supersedes an in-flight older one; the older result arriving late is ignored", async () => {
    let releaseSlow!: (value: Partial<DriveFile> | undefined) => void;
    const slowRow = new Promise<Partial<DriveFile> | undefined>((resolve) => {
      releaseSlow = resolve;
    });
    filesGetMock.mockImplementation((key: unknown) => {
      const id = Array.isArray(key)
        ? (key[key.length - 1] as string)
        : (key as string);
      if (id === "slow") return slowRow;
      if (id === "fast") {
        return Promise.resolve({
          id: "fast",
          name: "Fast",
          parentId: "slow-parent",
        });
      }
      return Promise.resolve(undefined);
    });
    const utils = mountLocate();

    await act(async () => {
      fireLocate({ fileId: "slow" });
      await flushAsyncWork();
    });
    await act(async () => {
      fireLocate({ fileId: "fast" });
      await flushAsyncWork();
    });

    expect(utils.result.current.highlightedFileId?.id).toBe("fast");
    expect(setters.setCurrentFolderId).toHaveBeenLastCalledWith("slow-parent");

    await act(async () => {
      releaseSlow({ id: "slow", name: "Slow", parentId: "old-parent" });
      await flushAsyncWork();
    });

    expect(setters.setCurrentFolderId).not.toHaveBeenCalledWith("old-parent");
    expect(utils.result.current.highlightedFileId?.id).toBe("fast");
    expect(peekLocateReturnContext()?.currentFolderId).toBe(CURRENT);
  });

  it("locating the same target twice runs again with a fresh highlight ts (not swallowed by consume-once)", async () => {
    seedDb({});
    const utils = mountLocate();

    await locateAndWait({
      fileId: "fa",
      parentId: CURRENT,
      parentName: "Current",
    });
    const firstTs = utils.result.current.highlightedFileId?.ts;
    expect(utils.result.current.highlightedFileId?.id).toBe("fa");

    await locateAndWait({
      fileId: "fa",
      parentId: CURRENT,
      parentName: "Current",
    });

    expect(utils.result.current.highlightedFileId?.id).toBe("fa");
    expect(utils.result.current.highlightedFileId?.ts).toBeGreaterThan(
      firstTs ?? 0,
    );
  });
});

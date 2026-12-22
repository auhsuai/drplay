import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache } from "./metadata";
import { REAL_METADATA_VERSION } from "./metadata/constants";
import { captureError } from "./errorLog";
import {
  memoryStore,
  buildMp3Fixture,
  buildFlacWithoutComment,
  buildMinimalMkv,
  id3Frame,
  makeFetchMock,
  syncsafe32,
} from "./metadata.testUtils";

const { filesUpdate, postCoverToCacheMock } = vi.hoisted(() => ({
  filesUpdate: vi.fn(() => 1),
  postCoverToCacheMock: vi.fn(() => Promise.resolve()),
}));
vi.mock("./coverStore", () => ({
  postCoverToCache: postCoverToCacheMock,
}));
vi.mock("../db/db", () => ({
  db: {
    metadataCache: {
      get: (key: string) => Promise.resolve(memoryStore.get(key)),
      put: (row: MetadataCacheRow) => {
        memoryStore.set(row.key, row);
        return Promise.resolve();
      },
      delete: (key: string) => {
        memoryStore.delete(key);
        return Promise.resolve();
      },
    },
    files: {
      update: filesUpdate,
    },
  },
}));
vi.mock("./errorLog", () => ({
  captureError: vi.fn(() => undefined),
}));
vi.mock("./coverCompress", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./coverCompress")>();
  return { ...actual, compressCoverVariants: vi.fn() };
});
vi.mock("./driveRangeTokenizer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./driveRangeTokenizer")>();
  return {
    ...actual,
    DriveRangeTokenizer: class extends actual.DriveRangeTokenizer {},
  };
});
const { refreshAccessTokenOnceMock, waitForSwTokenPushMock } = vi.hoisted(
  () => ({
    refreshAccessTokenOnceMock: vi.fn<() => Promise<string | null>>(() =>
      Promise.resolve(null),
    ),
    waitForSwTokenPushMock: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  }),
);
vi.mock("./metadata/authRecovery", () => ({
  AUTH_TOKEN_PUSH_SETTLE_MS: 250,
  refreshAccessTokenOnce: refreshAccessTokenOnceMock,
  waitForSwTokenPush: waitForSwTokenPushMock,
}));
vi.mock("music-metadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("music-metadata")>();
  return { ...actual, parseFromTokenizer: vi.fn(actual.parseFromTokenizer) };
});

beforeEach(async () => {
  memoryStore.clear();
  filesUpdate.mockClear();
  vi.mocked(captureError).mockClear();
  refreshAccessTokenOnceMock.mockReset();
  refreshAccessTokenOnceMock.mockImplementation(() => Promise.resolve(null));
  waitForSwTokenPushMock.mockReset();
  waitForSwTokenPushMock.mockImplementation(() => Promise.resolve());
  clearAllMetadataCache();
  const { resetDriveCircuitBreakerForTests } =
    await import("./driveRangeTokenizer");
  resetDriveCircuitBreakerForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function buildTaggedMp3(): Uint8Array {
  const frames = [
    ...id3Frame("TIT2", "Tagged Title"),
    ...id3Frame("TPE1", "Tagged Artist"),
    ...id3Frame("TALB", "Tagged Album"),
    ...id3Frame("TCON", "Rock"),
    ...id3Frame("TYER", "2021"),
    ...id3Frame("TRCK", "4/10"),
    ...id3Frame("TPE2", "Album Artist"),
  ];
  const tag = [
    0x49,
    0x44,
    0x33,
    0x03,
    0x00,
    0x00,
    ...syncsafe32(frames.length),
    ...frames,
  ];
  const mpegFrame = [0xff, 0xfb, 0x90, 0x00, ...new Array<number>(413).fill(0)];
  const out = new Uint8Array(2048);
  out.set(tag, 0);
  out.set(mpegFrame, tag.length);
  return out;
}

describe("Phase 8 progressive header enrichment in the fetch pipeline", () => {
  const fresh = () => import("./metadata");

  it("persists extended audio header fields from an MP3 ID3 tag", async () => {
    const fixture = buildTaggedMp3();
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "hdr-mp3",
      "tok",
      fixture.length,
      "tagged.mp3",
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("Tagged Title");
    expect(r.genre).toBe("Rock");
    expect(r.year).toBe(2021);
    expect(r.trackNumber).toBe(4);
    expect(r.albumArtist).toBe("Album Artist");
    expect(r.codec).toBe("mp3");
    expect(r.sampleRate).toBe(44100);
    expect(r.bitrate).toBeGreaterThan(0);
    expect(r.enrichmentVersion).toBe(1);
  });

  it("persists lossless codec/bit depth/channels/sample rate from a FLAC header", async () => {
    const fixture = buildFlacWithoutComment([]);
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "hdr-flac",
      "tok",
      fixture.length,
      "x.flac",
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.codec).toBe("flac");
    expect(r.bitDepth).toBe(16);
    expect(r.sampleRate).toBe(44100);
    expect(r.channels).toBe(2);
  });

  it("parses MKV header via range reads for video codec, resolution and subtitles", async () => {
    const fixture = buildMinimalMkv();
    const { mock } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "hdr-mkv",
      "tok",
      fixture.length,
      "movie.mkv",
    );
    expect(mock).toHaveBeenCalled();
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.codec).toBe("hevc");
    expect(r.videoWidth).toBe(1920);
    expect(r.videoHeight).toBe(1080);
    expect(r.hasSubtitle).toBe(true);
    expect(r.sampleRate).toBe(48000);
    expect(r.channels).toBe(2);
    expect(r.duration).toBe(8);
  });

  it("marks Matroska without subtitle tracks as known false", async () => {
    const fixture = buildMinimalMkv({ subtitle: false });
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "hdr-mkv-nosub",
      "tok",
      fixture.length,
      "movie.mkv",
    );
    expect(r.codec).toBe("hevc");
    expect(r.hasSubtitle).toBe(false);
  });

  it("keeps unparseable video containers on the zero-network placeholder path", async () => {
    const { mock } = makeFetchMock(new Uint8Array(512).fill(0xde));
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("hdr-avi", "tok", 2048, "Clip.avi");
    expect(r.v).toBe(9);
    expect(r.title).toBe("Clip");
    expect(r.artist).toBe("Unknown Artist");
    expect(mock).not.toHaveBeenCalled();
  });

  it("also parses an audio-only MP3 fixture through the same extraction path", async () => {
    const fixture = buildMp3Fixture("Song Title", "Song Artist", "Song Album");
    makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("hdr-mp3-basic", "tok", 2048, "song.mp3");
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.codec).toBe("mp3");
    expect(r.sampleRate).toBe(44100);
  });
});

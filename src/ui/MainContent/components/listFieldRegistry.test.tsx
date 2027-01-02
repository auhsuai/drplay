// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import en from "../../../locales/en/translation.json";
import vi from "../../../locales/vi/translation.json";
import {
  LIST_FIELD_DEFS,
  LIST_FIELD_IDS,
  getListFieldDef,
  getListFieldValue,
  listFieldTrackClass,
  type ListFieldValueContext,
} from "./listFieldRegistry";
import { UnknownValue } from "../../components/UnknownValue";
import { render, cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { isFilterFieldId } from "../../../search/filters/fields";

const t = ((key: string) => key) as ListFieldValueContext["t"];

function meta(over: Partial<ListFieldValueContext["meta"]> = {}) {
  return {
    artist: null,
    duration: 0,
    durationEstimated: false,
    loaded: false,
    ...over,
  };
}

function item(over: Partial<ListFieldValueContext["item"]> = {}) {
  return {
    id: "file-1",
    title: "Song",
    isFolder: false,
    trackInfo: {
      id: "file-1",
      title: "Song",
      artist: "",
      streamUrl: "",
      originalName: "song.flac",
    },
    ...over,
  } satisfies ListFieldValueContext["item"];
}

function valueOf(
  fieldId: Parameters<typeof getListFieldValue>[0],
  ctx: Partial<ListFieldValueContext> = {},
) {
  return getListFieldValue(fieldId, {
    item: item(),
    meta: meta(),
    t,
    ...ctx,
  });
}

describe("list field registry", () => {
  afterEach(() => {
    cleanup();
  });

  it("has unique field ids, excludes Name, and one def per id", () => {
    expect(new Set(LIST_FIELD_IDS).size).toBe(LIST_FIELD_IDS.length);
    expect(LIST_FIELD_IDS).not.toContain("name");
    expect(LIST_FIELD_DEFS.map((def) => def.id)).toEqual([...LIST_FIELD_IDS]);
    expect(LIST_FIELD_IDS).toEqual(
      expect.arrayContaining([
        "artist",
        "album",
        "year",
        "genre",
        "duration",
        "bitrate",
        "samplerate",
        "bitdepth",
        "codec",
        "resolution",
        "subtitle",
        "quality",
        "type",
        "source",
        "modified",
        "size",
        "plays",
        "watched",
      ]),
    );
  });

  it("uses compact widths fitted to real content and keeps kinds aligned", () => {
    const expectedWidths: Record<string, number> = {
      artist: 160,
      album: 160,
      genre: 160,
      quality: 112,
      codec: 112,
      resolution: 112,
      subtitle: 112,
      type: 112,
      source: 112,
      watched: 112,
      year: 80,
      duration: 80,
      bitrate: 80,
      samplerate: 80,
      bitdepth: 80,
      plays: 80,
      modified: 128,
      size: 88,
    };
    for (const def of LIST_FIELD_DEFS) {
      expect(def.widthPx).toBe(expectedWidths[def.id]);
      expect(def.widthClass).toContain(`w-[${String(def.widthPx)}px]`);
      if (
        def.kind === "number" ||
        def.kind === "size" ||
        def.kind === "duration"
      ) {
        expect(def.align).toBe("right");
      } else {
        expect(def.align).toBe("left");
      }
    }
  });

  it("every label key exists in both locales", () => {
    const resolve = (root: unknown, key: string): unknown =>
      key
        .split(".")
        .reduce<unknown>(
          (acc, part) =>
            typeof acc === "object" && acc !== null
              ? (acc as Record<string, unknown>)[part]
              : undefined,
          root,
        );
    for (const def of LIST_FIELD_DEFS) {
      expect(typeof resolve(en, def.labelKey)).toBe("string");
      expect(typeof resolve(vi, def.labelKey)).toBe("string");
    }
  });

  it("formats metadata-backed values and unknown fallbacks", () => {
    const ctx = {
      item: item(),
      meta: meta({
        loaded: true,
        artist: "Artist A",
        album: "Album",
        genre: "Rock",
        year: 2020,
        duration: 125,
        bitrate: 3_200_000,
        sampleRate: 96_000,
        bitDepth: 24,
        codec: "flac",
        videoWidth: 1920,
        videoHeight: 1080,
        hasSubtitle: true,
      }),
      t,
    } satisfies ListFieldValueContext;
    expect(getListFieldValue("artist", ctx)).toBe("Artist A");
    expect(getListFieldValue("album", ctx)).toBe("Album");
    expect(getListFieldValue("genre", ctx)).toBe("Rock");
    expect(getListFieldValue("year", ctx)).toBe("2020");
    expect(getListFieldValue("duration", ctx)).toBe("2:05");
    expect(getListFieldValue("bitrate", ctx)).toBe("3.2 Mbps");
    expect(getListFieldValue("samplerate", ctx)).toBe("96 kHz");
    expect(getListFieldValue("bitdepth", ctx)).toBe("24-bit");
    expect(getListFieldValue("codec", ctx)).toBe("flac");
    expect(getListFieldValue("resolution", ctx)).toBe("1920×1080");
    expect(getListFieldValue("subtitle", ctx)).toBe("drive.meta_yes");
    expect(getListFieldValue("quality", ctx)).toBe("FLAC Hi-Res");
    expect(getListFieldValue("type", ctx)).toBe("flac");
  });

  it("renders unknown enriched columns as undefined so UnknownValue shows a dim dash", () => {
    expect(valueOf("codec")).toBeUndefined();
    expect(valueOf("resolution")).toBeUndefined();
    expect(valueOf("subtitle")).toBeUndefined();
    // Loaded metadata without subtitle support stays unknown (not false).
    expect(
      valueOf("subtitle", { meta: meta({ loaded: true, codec: "aac" }) }),
    ).toBeUndefined();
    expect(
      valueOf("subtitle", {
        meta: meta({ loaded: true, hasSubtitle: false }),
      }),
    ).toBe("drive.meta_no");
  });

  it("uses legacy/track fallbacks and returns undefined for unknown values", () => {
    expect(valueOf("artist", { item: item() })).toBeUndefined();
    expect(
      valueOf("artist", {
        item: item({
          trackInfo: {
            id: "x",
            title: "Song",
            artist: "Fallback",
            streamUrl: "",
            originalName: "x.mp3",
          },
        }),
      }),
    ).toBe("Fallback");
    expect(
      valueOf("duration", {
        item: item({
          trackInfo: {
            id: "x",
            title: "Song",
            artist: "",
            streamUrl: "",
            originalName: "x.mp3",
            durationSecs: 65,
          },
        }),
      }),
    ).toBe("1:05");
    expect(valueOf("bitrate")).toBeUndefined();
    expect(valueOf("modified")).toBeUndefined();
    expect(valueOf("size")).toBeUndefined();
    expect(valueOf("plays")).toBeUndefined();
    expect(valueOf("watched")).toBeUndefined();
    expect(valueOf("source")).toBe("drive.source_google_drive");
  });

  it("maps each source to its own label instead of collapsing web sources to Google", () => {
    const sourceItem = (
      source?:
        | "google"
        | "telegram"
        | "shared"
        | "hhpanda"
        | "sieutamphim"
        | "source3"
        | "sports",
    ) =>
      item({
        ...(source === undefined ? {} : { sourceKind: source }),
        trackInfo: {
          id: "x",
          title: "Song",
          artist: "",
          streamUrl: "",
          originalName: "x.mp4",
          ...(source === undefined ? {} : { source }),
        },
      });
    expect(valueOf("source", { item: sourceItem() })).toBe(
      "drive.source_google_drive",
    );
    expect(valueOf("source", { item: sourceItem("google") })).toBe(
      "drive.source_google_drive",
    );
    expect(valueOf("source", { item: sourceItem("shared") })).toBe(
      "drive.source_shared",
    );
    expect(valueOf("source", { item: sourceItem("hhpanda") })).toBe(
      "drive.source_hhpanda",
    );
    expect(valueOf("source", { item: sourceItem("sieutamphim") })).toBe(
      "drive.source_sieutamphim",
    );
    expect(valueOf("source", { item: sourceItem("source3") })).toBe(
      "drive.source_source3",
    );
  });

  it("formats bitrate/size/date/source/history variants", () => {
    expect(
      valueOf("bitrate", {
        meta: meta({ loaded: true, bitrate: 320_000 }),
      }),
    ).toBe("320 kbps");
    expect(
      valueOf("size", {
        item: item({
          trackInfo: {
            id: "x",
            title: "Song",
            artist: "",
            streamUrl: "",
            originalName: "x.flac",
          },
          size: 5 * 1024 * 1024,
        }),
      }),
    ).toBe("5 MB");
    expect(
      valueOf("source", {
        item: item({
          sourceKind: "telegram",
          trackInfo: {
            id: "x",
            title: "Song",
            artist: "",
            streamUrl: "",
            originalName: "x.mp3",
            source: "telegram",
          },
        }),
      }),
    ).toBe("drive.source_telegram");
    expect(
      valueOf("plays", {
        history: { playCount: 3, watched: true },
      }),
    ).toBe("3");
    expect(
      valueOf("watched", {
        history: { watched: true },
      }),
    ).toBe("drive.meta_yes");
    expect(
      valueOf("watched", {
        history: { watched: false },
      }),
    ).toBe("drive.meta_no");
  });

  it("unknown values render as a dim em dash through UnknownValue", () => {
    const { container } = render(<UnknownValue value={valueOf("artist")} />);
    const el = container.querySelector('[data-testid="unknown-value"]');
    expect(el?.textContent).toBe("—");
    expect(el?.getAttribute("data-unknown")).toBe("true");
    expect(el?.className).toContain("text-gray-400");
  });

  it("every display field maps to a search filter field id (search ↔ display symmetry)", () => {
    for (const id of LIST_FIELD_IDS) {
      expect(isFilterFieldId(id)).toBe(true);
    }
  });

  it("new drive settings keys exist in both locales", () => {
    const keys = [
      "columns_settings",
      "columns_title",
      "metadata_title",
      "col_none",
      "col_slot_1",
      "col_slot_2",
      "col_name_locked",
      "col_in_column",
      "col_in_metadata",
      "col_already_used",
      "meta_yes",
      "meta_no",
    ] as const;
    for (const key of keys) {
      expect(typeof en.drive[key]).toBe("string");
      expect(typeof vi.drive[key]).toBe("string");
      expect(en.drive[key].length).toBeGreaterThan(0);
      expect(vi.drive[key].length).toBeGreaterThan(0);
    }
  });

  it("builds fixed slot classes without responsive hiding", () => {
    const artist = getListFieldDef("artist");
    const modified = getListFieldDef("modified");
    const size = getListFieldDef("size");
    for (const slot of [0, 1] as const) {
      const track = listFieldTrackClass(artist, slot);
      expect(track).toContain("w-[160px]");
      expect(track).toContain("shrink-0");
      expect(track).not.toContain("hidden");
    }
    const modifiedTrack = listFieldTrackClass(modified, "fixed");
    expect(modifiedTrack).toContain("w-[128px]");
    expect(modifiedTrack).toContain("shrink-0");
    expect(modifiedTrack).not.toContain("hidden");
    const sizeTrack = listFieldTrackClass(size, "fixed");
    expect(sizeTrack).not.toContain("hidden");
    expect(sizeTrack).toContain("w-[88px]");
    expect(sizeTrack).toContain("text-right");
    expect(listFieldTrackClass(getListFieldDef("quality"), 0)).toContain(
      "w-[112px]",
    );
    expect(listFieldTrackClass(getListFieldDef("bitrate"), 0)).toContain(
      "w-[80px]",
    );
  });
});

import {
  normalizeTrackMuteSolo,
  type AudioFormatInfo,
  type Clip,
  type Edl,
  type Track,
} from "../edl";
import { validateEdl } from "../editing";
import {
  isTrackColor,
  resolveClipColor,
  resolveTrackColor,
} from "../trackColors";
import {
  PROJECT_SCHEMA_VERSION,
  ProjectStoreError,
  type CreateProjectDocumentInput,
  type ProjectDocument,
  type ProjectSelection,
  type ProjectSourceMeta,
  type ProjectState,
  type ProjectViewState,
  type SerializedClip,
  type SerializedFormatInfo,
  type SerializedTrack,
} from "./types";

function serializeFormat(info: AudioFormatInfo): SerializedFormatInfo {
  return {
    format: info.format,
    channels: info.channels,
    sampleRate: info.sampleRate,
    bitDepth: info.bitDepth,
    durationFrames: info.durationFrames.toString(),
    sizeBytes: info.sizeBytes,
    md5: info.md5,
  };
}

function serializeTrack(track: Track): SerializedTrack {
  return {
    id: track.id,
    name: track.name,
    volumeDb: track.volumeDb,
    muted: track.muted,
    solo: track.solo,
    color: track.color,
    ...(track.format ? { format: serializeFormat(track.format) } : {}),
  };
}

function serializeClip(clip: Clip): SerializedClip {
  return {
    id: clip.id,
    name: clip.name,
    sourceName: clip.sourceName,
    trackId: clip.trackId,
    color: clip.color,
    startFrame: clip.startFrame.toString(),
    durationFrames: clip.durationFrames.toString(),
    offsetFrames: clip.offsetFrames.toString(),
    ...(clip.sourceId !== undefined ? { sourceId: clip.sourceId } : {}),
    ...(clip.stretch !== undefined ? { stretch: clip.stretch } : {}),
    ...(clip.pitchSemitones !== undefined
      ? { pitchSemitones: clip.pitchSemitones }
      : {}),
    ...(clip.formantCompensation !== undefined
      ? { formantCompensation: clip.formantCompensation }
      : {}),
    ...(clip.sourceFormat
      ? { sourceFormat: serializeFormat(clip.sourceFormat) }
      : {}),
  };
}

function collectProjectSources(edl: Edl): ProjectSourceMeta[] {
  const map = new Map<string, ProjectSourceMeta>();
  for (const clip of edl.clips) {
    if (!clip.sourceId) continue;
    const existing = map.get(clip.sourceId);
    const sizeBytes = clip.sourceFormat?.sizeBytes ?? 0;
    const md5 = clip.sourceFormat?.md5 ?? "";
    if (!existing) {
      map.set(clip.sourceId, {
        id: clip.sourceId,
        name: clip.sourceName,
        sizeBytes,
        md5,
      });
    } else if (existing.sizeBytes === 0 && existing.md5 === "") {
      map.set(clip.sourceId, {
        id: clip.sourceId,
        name: existing.name || clip.sourceName,
        sizeBytes,
        md5,
      });
    }
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function createProjectDocument(
  input: CreateProjectDocumentInput,
): ProjectDocument {
  const { edl, view, playheadFrame, selection } = input;
  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    savedAt: input.savedAt ?? Date.now(),
    episode: input.episode,
    edl: {
      sampleRate: edl.sampleRate,
      tracks: edl.tracks.map(serializeTrack),
      clips: edl.clips.map(serializeClip),
      selectedTrackId: edl.selectedTrackId,
      selectedClipIds: [...edl.selectedClipIds],
    },
    sources: collectProjectSources(edl),
    view: {
      framesPerPixel: view.framesPerPixel,
      viewStartFrame: view.viewStartFrame.toString(),
      playheadFrame: playheadFrame.toString(),
      selection: selection
        ? {
            startFrame: selection.startFrame.toString(),
            endFrame: selection.endFrame.toString(),
            trackIds: [...selection.trackIds],
          }
        : null,
    },
  };
}

function invalid(what: string): ProjectStoreError {
  return new ProjectStoreError("invalid_project", `invalid project: ${what}`);
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid(what);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw invalid(what);
  return value;
}

function asString(value: unknown, what: string): string {
  if (typeof value !== "string") throw invalid(what);
  return value;
}

function asFiniteNumber(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalid(what);
  }
  return value;
}

function asBoolean(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") throw invalid(what);
  return value;
}

function asFrameString(value: unknown, what: string): string {
  const raw = asString(value, what);
  if (!/^\d+$/.test(raw)) throw invalid(what);
  const frame = BigInt(raw);
  if (frame > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid(what);
  return raw;
}

function parseFormat(value: unknown, what: string): SerializedFormatInfo {
  const rec = asRecord(value, what);
  const bitDepth =
    rec.bitDepth === null || rec.bitDepth === undefined
      ? null
      : asFiniteNumber(rec.bitDepth, `${what}.bitDepth`);
  const channels = asFiniteNumber(rec.channels, `${what}.channels`);
  const sampleRate = asFiniteNumber(rec.sampleRate, `${what}.sampleRate`);
  const sizeBytes = asFiniteNumber(rec.sizeBytes, `${what}.sizeBytes`);
  if (!Number.isInteger(channels) || channels < 1) {
    throw invalid(`${what}.channels`);
  }
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw invalid(`${what}.sampleRate`);
  }
  if (sizeBytes < 0) throw invalid(`${what}.sizeBytes`);
  if (
    bitDepth !== null &&
    (!Number.isInteger(bitDepth) || bitDepth <= 0 || bitDepth > 64)
  ) {
    throw invalid(`${what}.bitDepth`);
  }
  return {
    format: asString(rec.format, `${what}.format`),
    channels,
    sampleRate,
    bitDepth,
    durationFrames: asFrameString(rec.durationFrames, `${what}.durationFrames`),
    sizeBytes,
    md5: asString(rec.md5, `${what}.md5`),
  };
}

function parseTrack(value: unknown, index: number): SerializedTrack {
  const what = `edl.tracks[${String(index)}]`;
  const rec = asRecord(value, what);
  const muteSolo = normalizeTrackMuteSolo({
    muted: asBoolean(rec.muted, `${what}.muted`),
    solo: asBoolean(rec.solo, `${what}.solo`),
  });
  return {
    id: asString(rec.id, `${what}.id`),
    name: asString(rec.name, `${what}.name`),
    volumeDb: asFiniteNumber(rec.volumeDb, `${what}.volumeDb`),
    muted: muteSolo.muted,
    solo: muteSolo.solo,
    color: resolveTrackColor(rec.color, index),
    ...(rec.format !== undefined
      ? { format: parseFormat(rec.format, `${what}.format`) }
      : {}),
  };
}

function parseClip(value: unknown, index: number): SerializedClip {
  const what = `edl.clips[${String(index)}]`;
  const rec = asRecord(value, what);
  const stretch =
    rec.stretch === undefined
      ? undefined
      : asFiniteNumber(rec.stretch, `${what}.stretch`);
  if (stretch !== undefined && stretch <= 0) throw invalid(`${what}.stretch`);
  const pitchSemitones =
    rec.pitchSemitones === undefined
      ? undefined
      : asFiniteNumber(rec.pitchSemitones, `${what}.pitchSemitones`);
  const formantCompensation =
    rec.formantCompensation === undefined
      ? undefined
      : asBoolean(rec.formantCompensation, `${what}.formantCompensation`);
  return {
    id: asString(rec.id, `${what}.id`),
    name: asString(rec.name, `${what}.name`),
    sourceName: asString(rec.sourceName, `${what}.sourceName`),
    trackId: asString(rec.trackId, `${what}.trackId`),
    ...(isTrackColor(rec.color) ? { color: rec.color } : {}),
    startFrame: asFrameString(rec.startFrame, `${what}.startFrame`),
    durationFrames: asFrameString(rec.durationFrames, `${what}.durationFrames`),
    offsetFrames: asFrameString(rec.offsetFrames, `${what}.offsetFrames`),
    ...(rec.sourceId !== undefined
      ? { sourceId: asString(rec.sourceId, `${what}.sourceId`) }
      : {}),
    ...(stretch !== undefined ? { stretch } : {}),
    ...(pitchSemitones !== undefined ? { pitchSemitones } : {}),
    ...(formantCompensation !== undefined ? { formantCompensation } : {}),
    ...(rec.sourceFormat !== undefined
      ? { sourceFormat: parseFormat(rec.sourceFormat, `${what}.sourceFormat`) }
      : {}),
  };
}

function parseSource(value: unknown, index: number): ProjectSourceMeta {
  const what = `sources[${String(index)}]`;
  const rec = asRecord(value, what);
  const sizeBytes = asFiniteNumber(rec.sizeBytes, `${what}.sizeBytes`);
  if (sizeBytes < 0) throw invalid(`${what}.sizeBytes`);
  return {
    id: asString(rec.id, `${what}.id`),
    name: asString(rec.name, `${what}.name`),
    sizeBytes,
    md5: asString(rec.md5, `${what}.md5`),
  };
}

function parseSelection(value: unknown): ProjectSelection | null {
  if (value === null || value === undefined) return null;
  const rec = asRecord(value, "view.selection");
  return {
    startFrame: asFrameString(rec.startFrame, "view.selection.startFrame"),
    endFrame: asFrameString(rec.endFrame, "view.selection.endFrame"),
    trackIds: asArray(rec.trackIds, "view.selection.trackIds").map((id, i) =>
      asString(id, `view.selection.trackIds[${String(i)}]`),
    ),
  };
}

/** Parse and validate a stored project; throws ProjectStoreError on corruption. */
export function parseProjectDocument(raw: string): ProjectDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new ProjectStoreError("invalid_project", "invalid project JSON");
  }
  const rec = asRecord(parsed, "document");
  const schemaVersion = asFiniteNumber(rec.schemaVersion, "schemaVersion");
  if (schemaVersion !== PROJECT_SCHEMA_VERSION) {
    throw new ProjectStoreError(
      "unsupported_schema",
      `unsupported project schema ${String(schemaVersion)}`,
    );
  }
  const savedAt = asFiniteNumber(rec.savedAt, "savedAt");
  let episode: number | null = null;
  if (rec.episode !== null && rec.episode !== undefined) {
    episode = asFiniteNumber(rec.episode, "episode");
    if (!Number.isInteger(episode) || episode < 0) throw invalid("episode");
  }
  const edlRec = asRecord(rec.edl, "edl");
  const sampleRate = asFiniteNumber(edlRec.sampleRate, "edl.sampleRate");
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw invalid("edl.sampleRate");
  }
  const tracks = asArray(edlRec.tracks, "edl.tracks").map(parseTrack);
  const trackColors = new Map(
    tracks.map((track, index) => [
      track.id,
      resolveTrackColor(track.color, index),
    ]),
  );
  const clips = asArray(edlRec.clips, "edl.clips")
    .map(parseClip)
    .map((clip, index) => ({
      ...clip,
      color: resolveClipColor(clip.color, trackColors.get(clip.trackId), index),
    }));
  const selectedTrackId =
    edlRec.selectedTrackId === null || edlRec.selectedTrackId === undefined
      ? null
      : asString(edlRec.selectedTrackId, "edl.selectedTrackId");
  const selectedClipIds = asArray(
    edlRec.selectedClipIds,
    "edl.selectedClipIds",
  ).map((id, i) => asString(id, `edl.selectedClipIds[${String(i)}]`));
  const sources = asArray(rec.sources, "sources").map(parseSource);
  const viewRec = asRecord(rec.view, "view");
  const framesPerPixel = asFiniteNumber(
    viewRec.framesPerPixel,
    "view.framesPerPixel",
  );
  if (framesPerPixel <= 0) throw invalid("view.framesPerPixel");
  const view: ProjectViewState = {
    framesPerPixel,
    viewStartFrame: asFrameString(
      viewRec.viewStartFrame,
      "view.viewStartFrame",
    ),
    playheadFrame: asFrameString(viewRec.playheadFrame, "view.playheadFrame"),
    selection: parseSelection(viewRec.selection),
  };
  const doc: ProjectDocument = {
    schemaVersion,
    savedAt,
    episode,
    edl: {
      sampleRate,
      tracks,
      clips,
      selectedTrackId,
      selectedClipIds,
    },
    sources,
    view,
  };
  // Validate invariants on the deserialized EDL before handing it to the UI.
  projectDocumentToState(doc);
  return doc;
}

function deserializeFormat(info: SerializedFormatInfo): AudioFormatInfo {
  return {
    format: info.format,
    channels: info.channels,
    sampleRate: info.sampleRate,
    bitDepth: info.bitDepth,
    durationFrames: BigInt(info.durationFrames),
    sizeBytes: info.sizeBytes,
    md5: info.md5,
  };
}

/** Convert a validated document back to live EDL/view state (selection-safe). */
export function projectDocumentToState(doc: ProjectDocument): ProjectState {
  const tracks: Track[] = doc.edl.tracks.map((track, index) => {
    const muteSolo = normalizeTrackMuteSolo(track);
    return {
      id: track.id,
      name: track.name,
      volumeDb: track.volumeDb,
      muted: muteSolo.muted,
      solo: muteSolo.solo,
      color: resolveTrackColor(track.color, index),
      ...(track.format ? { format: deserializeFormat(track.format) } : {}),
    };
  });
  const trackColors = new Map(tracks.map((track) => [track.id, track.color]));
  const clips: Clip[] = doc.edl.clips.map((clip, index) => ({
    id: clip.id,
    name: clip.name,
    sourceName: clip.sourceName,
    trackId: clip.trackId,
    color: resolveClipColor(clip.color, trackColors.get(clip.trackId), index),
    startFrame: BigInt(clip.startFrame),
    durationFrames: BigInt(clip.durationFrames),
    offsetFrames: BigInt(clip.offsetFrames),
    ...(clip.sourceId !== undefined ? { sourceId: clip.sourceId } : {}),
    ...(clip.stretch !== undefined ? { stretch: clip.stretch } : {}),
    ...(clip.pitchSemitones !== undefined
      ? { pitchSemitones: clip.pitchSemitones }
      : {}),
    ...(clip.formantCompensation !== undefined
      ? { formantCompensation: clip.formantCompensation }
      : {}),
    ...(clip.sourceFormat
      ? { sourceFormat: deserializeFormat(clip.sourceFormat) }
      : {}),
  }));
  const trackIds = new Set(tracks.map((t) => t.id));
  const clipIds = new Set(clips.map((c) => c.id));
  const selectedClipIds = doc.edl.selectedClipIds.filter((id) =>
    clipIds.has(id),
  );
  const selectedTrackId =
    doc.edl.selectedTrackId !== null && trackIds.has(doc.edl.selectedTrackId)
      ? doc.edl.selectedTrackId
      : (tracks[0]?.id ?? null);
  const edl: Edl = {
    sampleRate: doc.edl.sampleRate,
    tracks,
    clips,
    selectedTrackId,
    selectedClipIds,
  };
  const errors = validateEdl(edl);
  if (errors.length > 0) {
    throw new ProjectStoreError(
      "invalid_project_edl",
      `invalid project EDL: ${errors.join("; ")}`,
    );
  }
  let selection: ProjectState["selection"] = null;
  const rawSelection = doc.view.selection;
  if (rawSelection) {
    const startFrame = BigInt(rawSelection.startFrame);
    const endFrame = BigInt(rawSelection.endFrame);
    const keptTracks = rawSelection.trackIds.filter((id) => trackIds.has(id));
    if (endFrame > startFrame && keptTracks.length > 0) {
      selection = { startFrame, endFrame, trackIds: keptTracks };
    }
  }
  return {
    edl,
    view: {
      framesPerPixel: doc.view.framesPerPixel,
      viewStartFrame: BigInt(doc.view.viewStartFrame),
    },
    playheadFrame: BigInt(doc.view.playheadFrame),
    selection,
  };
}

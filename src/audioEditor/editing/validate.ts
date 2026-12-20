import type { Clip, Edl, EdlCommand } from "../edl";
import { sourceFrameForTimelineFrame } from "../waveform";
import {
  clipSourceSampleRate,
  clipSourceTotalFrames,
  clipStretch,
} from "./clipModel";
import type { EditTransform } from "./types";

export const STRETCH_WARN_MIN = 0.5;
export const STRETCH_WARN_MAX = 2;

/** Playback speed percentage shown on a stretched clip badge. */
export function clipSpeedPercent(clip: Pick<Clip, "stretch">): number {
  return 100 / clipStretch(clip);
}

/** Exact speed value for inputs (up to 3 decimals, like auda clip speed). */
export function formatSpeedPercentValue(percent: number): string {
  if (!Number.isFinite(percent)) return "100";
  return String(Math.round(percent * 1000) / 1000);
}

export function isStretchOutOfQualityRange(
  clip: Pick<Clip, "stretch">,
): boolean {
  const stretch = clipStretch(clip);
  return stretch < STRETCH_WARN_MIN || stretch > STRETCH_WARN_MAX;
}

/** Run an edit as a reversible command and check EDL invariants after it. */
export function editCommand(
  id: string,
  label: string,
  transform: EditTransform,
): EdlCommand {
  let before: Edl | null = null;
  return {
    id,
    label,
    apply(edl) {
      const next = transform(edl);
      assertEdlInvariants(next);
      before = edl;
      return next;
    },
    revert(edl) {
      assertEdlInvariants(edl);
      return before ?? edl;
    },
  };
}

export function validateEdl(edl: Edl): string[] {
  const errors: string[] = [];
  const trackIds = new Set<string>();
  for (const track of edl.tracks) {
    if (trackIds.has(track.id)) errors.push(`duplicate track id ${track.id}`);
    trackIds.add(track.id);
  }
  const clipIds = new Set<string>();
  for (const clip of edl.clips) {
    if (clipIds.has(clip.id)) errors.push(`duplicate clip id ${clip.id}`);
    clipIds.add(clip.id);
    if (!trackIds.has(clip.trackId)) {
      errors.push(`clip ${clip.id} references unknown track ${clip.trackId}`);
    }
    if (clip.durationFrames < 0n) {
      errors.push(`clip ${clip.id} has negative duration`);
    }
    if (clip.startFrame < 0n) {
      errors.push(`clip ${clip.id} has negative start`);
    }
    if (clip.offsetFrames < 0n) {
      errors.push(`clip ${clip.id} has negative source offset`);
    }
    const stretch = clip.stretch ?? 1;
    if (!Number.isFinite(stretch) || stretch <= 0) {
      errors.push(`clip ${clip.id} has invalid stretch`);
    }
    if (
      clip.pitchSemitones !== undefined &&
      !Number.isFinite(clip.pitchSemitones)
    ) {
      errors.push(`clip ${clip.id} has invalid pitch`);
    }
    if (
      clip.formantCompensation !== undefined &&
      typeof clip.formantCompensation !== "boolean"
    ) {
      errors.push(`clip ${clip.id} has invalid formant compensation`);
    }
    const total = clipSourceTotalFrames(clip, edl);
    if (total !== null && Number.isFinite(stretch) && stretch > 0) {
      if (clip.offsetFrames > total) {
        errors.push(`clip ${clip.id} source offset exceeds source length`);
      } else {
        const endSource = sourceFrameForTimelineFrame(
          clip,
          clip.startFrame + clip.durationFrames,
          edl.sampleRate,
          clipSourceSampleRate(clip, edl),
        );
        if (endSource > total) {
          errors.push(`clip ${clip.id} source range exceeds source length`);
        }
      }
    }
  }
  for (const track of edl.tracks) {
    const clips = edl.clips
      .filter((clip) => clip.trackId === track.id && clip.durationFrames > 0n)
      .sort((a, b) =>
        a.startFrame < b.startFrame ? -1 : a.startFrame > b.startFrame ? 1 : 0,
      );
    for (let i = 1; i < clips.length; i++) {
      const prev = clips[i - 1];
      const cur = clips[i];
      if (prev && cur) {
        const prevEnd = prev.startFrame + prev.durationFrames;
        if (prevEnd > cur.startFrame) {
          errors.push(
            `clips ${prev.id} and ${cur.id} overlap on track ${track.id}`,
          );
        }
      }
    }
  }
  return errors;
}

export function assertEdlInvariants(edl: Edl): void {
  const errors = validateEdl(edl);
  if (errors.length > 0) {
    throw new Error(`EDL invariant violation: ${errors.join("; ")}`);
  }
}

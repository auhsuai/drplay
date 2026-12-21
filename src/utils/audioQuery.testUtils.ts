import { getMediaListChains } from "./audioQuery";
import type { MediaListChainId } from "./audioQuery";

export const AUDIO_QUERY =
  "trashed=false and (mimeType='application/vnd.google-apps.folder' or (name contains '.mp3' or name contains '.flac' or name contains '.wav' or name contains '.ogg' or name contains '.m4a' or name contains '.aac' or name contains '.opus' or name contains '.wma' or name contains '.aif' or name contains '.aiff' or name contains '.oga' or name contains '.m4b' or name contains '.ape' or name contains '.wv' or name contains '.tak' or name contains '.dsf' or name contains '.dff'))";

export const FOLDER_AUDIO_QUERY =
  "'abc123' in parents and trashed=false and (mimeType='application/vnd.google-apps.folder' or (name contains '.mp3' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.flac' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.wav' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.ogg' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.m4a' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.aac' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.opus' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.wma' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.aif' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.aiff' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.oga' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.m4b' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.ape' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.wv' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.tak' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.dsf' and (mimeType contains 'audio/' or mimeType='application/octet-stream')) or (name contains '.dff' and (mimeType contains 'audio/' or mimeType='application/octet-stream')))";

// Still unsupported: plausible audio-ish names that are genuinely absent from
// the allowlist. This is the negative control proving the predicate stayed an
// explicit allowlist and did not degrade into "matches any audio-ish name".
//   .alac — ALAC is normally carried in .m4a; a bare `.alac` file is not an
//           extension this app accepts.
//   .shn  — Shorten, a legacy lossless format; not enabled.
//   .tta  — TTA/True Audio lossless; not enabled.
//   .mka  — Matroska audio container; never added to either allowlist.
//   .wvx  — WavPack hybrid sidecar spelling; NOT `.wv`, so it must stay out.
//   .tak2 — a fake suffix that merely LOOKS like `.tak`: proving the predicate
//           is `endsWith('.tak')`, not a substring match.
export const NON_PLAYABLE_EXTENSIONS = [
  ".alac",
  ".shn",
  ".tta",
  ".mka",
  ".wvx",
  ".tak2",
];

// Mirror of PLAYABLE_VIDEO_EXTENSIONS (audioQuery.ts), kept in lockstep AND in
// order: mediaKind.test.ts asserts the exported list with an order-sensitive
// toEqual, so .mkv/.mp4 stay first and new containers are appended only after
// they are verified end-to-end on the real transport.
export const VIDEO_EXTENSIONS = [
  ".mkv",
  ".mp4",
  ".webm",
  ".m4v",
  ".mov",
  ".avi",
  ".wmv",
  ".flv",
  ".mpeg",
  ".mpg",
  ".ogv",
  ".3gp",
  ".vob",
  ".asf",
  ".ts",
] as const;

// Containers that are NOT enabled: mpv can demux some of them, but none has
// been verified end-to-end on this transport, so none may classify as video.
// These are the negative control that the predicate is still an explicit
// allowlist and did not degrade into "matches anything".
//
// `.3g2` is deliberately absent from this list even though it is also not
// enabled: it DOES appear in getVideoQuery() — as the `.3gp` exclusion
// (`not name contains '.3g2'`) — so a `.not.toContain('.3g2')` assertion would
// be false. It is covered separately below.
export const NOT_ENABLED_VIDEO_EXTENSIONS = [
  ".divx",
  ".xvid",
  ".m2ts",
  ".mts",
  ".f4v",
  ".rmvb",
  ".rm",
];

export const FOLDER_CLAUSE = "mimeType='application/vnd.google-apps.folder'";
export const NON_FOLDER_CLAUSE = "mimeType!='application/vnd.google-apps.folder'";

export function chainQuery(id: MediaListChainId): string {
  const chain = getMediaListChains().find((entry) => entry.id === id);
  if (!chain) throw new Error(`missing media list chain: ${id}`);
  return chain.query;
}

// getAudioQuery()/getVideoQuery() are `<TRASHED> and (<folder> or (<ext cond>))`
// — the same shape the old single-query sweep used. Both chains must emit that
// extension condition byte-for-byte, so the audio/video halves of the result set
// cannot drift when an extension is added.
export function extConditionOf(query: string): string {
  const marker = " or (";
  const start = query.indexOf(marker);
  if (start < 0) throw new Error("query has no extension condition");
  return query.slice(start + marker.length, query.length - 2);
}

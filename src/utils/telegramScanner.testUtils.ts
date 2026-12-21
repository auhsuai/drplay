import { type TelegramAudioPage, type TelegramAudioTrack } from "./telegram";
import { type TelegramScanProgress } from "./telegramScanner";

export const DB_NAME = "DrPlayDriveDB";

export const ACCOUNT = "telegram:42";

export const PEER = "-1001";

export function track(
  messageId: number,
  overrides: Partial<TelegramAudioTrack> = {},
): TelegramAudioTrack {
  return {
    peerId: PEER,
    messageId,
    title: `Song ${String(messageId)}`,
    performer: "Artist",
    durationSecs: 180,
    fileName: `song-${String(messageId)}.mp3`,
    fileSize: 2048,
    topicId: null,
    modifiedTime: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

export function page(
  tracks: TelegramAudioTrack[],
  nextOffsetId: number | null,
): TelegramAudioPage {
  return { tracks, nextOffsetId };
}

export interface PageCall {
  peerId?: string;
  offsetId?: number | null;
  minId?: number | null;
}

export function makeSleep() {
  const calls: number[] = [];
  const sleep = (ms: number): Promise<void> => {
    calls.push(ms);
    return Promise.resolve();
  };
  return { calls, sleep };
}

export function recordProgress() {
  const events: TelegramScanProgress[] = [];
  return {
    events,
    onProgress: (progress: TelegramScanProgress) => {
      events.push(progress);
    },
  };
}

import type { SkipSegmentRow } from "../../db/db";
import { USER_EMAIL_KEY } from "../storageKeys";
import type { SkipSegment } from "./types";

export interface CapturedError {
  level?: string;
  source: string;
  message: string;
}

export const EMAIL = "sync@example.com";
export const DAY_MS = 24 * 60 * 60 * 1000;

export function segment(overrides: Partial<SkipSegment> = {}): SkipSegment {
  return {
    id: "seg-1",
    scope: { kind: "file", trackId: "track-1" },
    start: 0,
    end: 10,
    category: "intro",
    enabled: true,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

export function row(overrides: Partial<SkipSegmentRow> = {}): SkipSegmentRow {
  return {
    id: "seg-1",
    userEmail: EMAIL,
    scopeKind: "file",
    trackId: "track-1",
    folderId: undefined,
    start: 0,
    end: 10,
    category: "intro",
    label: undefined,
    enabled: true,
    createdAt: 1_000,
    updatedAt: 1_000,
    deleted: undefined,
    ...overrides,
  };
}

export function setUser(email: string | null): void {
  if (email === null) localStorage.removeItem(USER_EMAIL_KEY);
  else localStorage.setItem(USER_EMAIL_KEY, email);
}

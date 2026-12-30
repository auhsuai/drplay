import { invoke } from "@tauri-apps/api/core";
import type { SourceMeta } from "./native";
import { getValidToken } from "../utils/tokenRefresh";
import { backoffDelay } from "../utils/retryDelay";
import { captureError } from "../utils/errorLog";
import { sanitizeString } from "../utils/logRedaction";

export type { SourceMeta } from "./native";

export const AUDIO_DOWNLOAD_CHUNK_SIZE = 6 * 1024 * 1024; // 4-8 MB range chunk
export const MAX_PARALLEL_CHUNKS = 4;
const MAX_CHUNK_RETRIES = 3;
const RETRY_BASE_MS = 250;

export interface DownloadDeps {
  invoke?: typeof import("@tauri-apps/api/core").invoke;
  getToken?: (force: boolean) => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
  onChunkDone?: (chunkIndex: number, doneChunks: number[]) => void;
  onProgress?: (done: number, total: number) => void;
}

interface Waiter {
  resolve: () => void;
  reject: (err: unknown) => void;
}

interface NormalizedError {
  code: string;
  message: string;
}

function normalizeError(err: unknown): NormalizedError {
  if (typeof err === "object" && err !== null) {
    const record = err as { code?: unknown; message?: unknown };
    if (typeof record.code === "string") {
      return {
        code: record.code,
        message:
          typeof record.message === "string" ? record.message : record.code,
      };
    }
    if (typeof record.message === "string") {
      return { code: "error", message: record.message };
    }
  }
  if (typeof err === "string") {
    try {
      const parsed: unknown = JSON.parse(err);
      if (typeof parsed === "object" && parsed !== null) {
        return normalizeError(parsed);
      }
    } catch {
      // plain string error
    }
    return { code: "error", message: err };
  }
  return { code: "error", message: "unknown download error" };
}

const RETRYABLE_CODES = new Set([
  "network",
  "timeout",
  "rate_limited",
  "server_error",
]);

export class SourceDownloadSession {
  readonly meta: SourceMeta;
  readonly chunkSize: number;
  private readonly deps: DownloadDeps;
  private readonly invokeFn: NonNullable<DownloadDeps["invoke"]>;
  private readonly getTokenFn: (force: boolean) => Promise<string | null>;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private chunkCount = 0;
  private readonly done = new Set<number>();
  private queue: number[] = [];
  private readonly inFlight = new Set<number>();
  private readonly waiters = new Map<number, Waiter[]>();
  private readonly retries = new Map<
    number,
    { normal: number; auth: number }
  >();
  private token: string | null = null;
  private cancelled = false;
  private started = false;
  private settled = false;
  private failure: NormalizedError | null = null;
  private startResolve: (() => void) | null = null;
  private startReject: ((err: unknown) => void) | null = null;

  constructor(
    meta: SourceMeta,
    deps: DownloadDeps = {},
    chunkSize: number = AUDIO_DOWNLOAD_CHUNK_SIZE,
  ) {
    this.meta = meta;
    this.deps = deps;
    this.chunkSize = chunkSize;
    this.invokeFn = deps.invoke ?? invoke;
    this.getTokenFn =
      deps.getToken ?? ((force: boolean) => getValidToken(force));
    this.sleepFn =
      deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  }

  getDoneChunks(): number[] {
    return [...this.done].sort((a, b) => a - b);
  }

  isComplete(): boolean {
    return (
      this.settled &&
      !this.cancelled &&
      this.failure === null &&
      this.done.size >= this.chunkCount
    );
  }

  isCancelled(): boolean {
    return this.cancelled;
  }

  getChunkCount(): number {
    return this.chunkCount;
  }

  getFailure(): NormalizedError | null {
    return this.failure;
  }

  private preparePromise: Promise<
    import("./native").PrepareSourceResult
  > | null = null;

  ensurePrepared(): Promise<import("./native").PrepareSourceResult> {
    if (!this.preparePromise) {
      this.preparePromise = this.runPrepare().catch((err: unknown) => {
        this.preparePromise = null;
        throw err instanceof Error ? err : new Error(String(err));
      });
    }
    return this.preparePromise;
  }

  private async runPrepare(): Promise<import("./native").PrepareSourceResult> {
    const raw: unknown = await this.invokeFn("audio_editor_prepare_source", {
      meta: this.meta,
      chunkSize: this.chunkSize,
    });
    if (
      typeof raw !== "object" ||
      raw === null ||
      !Array.isArray((raw as { doneChunks?: unknown }).doneChunks) ||
      typeof (raw as { chunkCount?: unknown }).chunkCount !== "number"
    ) {
      throw new Error("prepare_source returned invalid result");
    }
    const prepared = raw as import("./native").PrepareSourceResult;
    this.chunkCount = prepared.chunkCount;
    this.done.clear();
    for (const idx of prepared.doneChunks) this.done.add(idx);
    if (prepared.complete) {
      this.settled = true;
    }
    return prepared;
  }

  async prepare() {
    return this.ensurePrepared();
  }

  async start(): Promise<void> {
    if (this.started) {
      return this.startPromise ?? Promise.resolve();
    }
    this.started = true;
    const promise = new Promise<void>((resolve, reject) => {
      this.startResolve = resolve;
      this.startReject = reject;
    });
    this.startPromise = promise;
    try {
      const prepared = await this.ensurePrepared();
      if (prepared.complete) {
        if (this.settled) {
          // runPrepare already marked a fully cached source settled before
          // start() attached its waiter; still resolve the start promise.
          this.startResolve?.();
        } else {
          this.finishSuccess();
        }
        await promise;
        return;
      }
    } catch (err) {
      const normalized = normalizeError(err);
      this.fail(normalized);
      try {
        await promise;
      } catch {
        // start never rejects; keep the failure on the session
      }
      return;
    }
    if (this.isCancelledNow()) {
      this.finishCancelled();
      await promise;
      return;
    }
    // Priority: first chunk (headers/seek index), last chunk (M4A moov),
    // then every remaining missing chunk in order.
    const missing: number[] = [];
    for (let i = 0; i < this.chunkCount; i++) {
      if (!this.done.has(i)) missing.push(i);
    }
    const priority: number[] = [];
    if (missing.includes(0)) priority.push(0);
    const last = this.chunkCount - 1;
    if (last > 0 && missing.includes(last)) priority.push(last);
    for (const idx of missing) {
      if (!priority.includes(idx)) priority.push(idx);
    }
    this.queue = priority;
    this.schedule();
    await promise;
  }

  private startPromise: Promise<void> | null = null;

  private isCancelledNow(): boolean {
    return this.cancelled;
  }

  private isStopped(): boolean {
    return this.cancelled || this.failure !== null;
  }

  prioritizeChunk(chunkIndex: number): void {
    if (
      this.cancelled ||
      this.settled ||
      chunkIndex < 0 ||
      chunkIndex >= this.chunkCount ||
      this.done.has(chunkIndex) ||
      this.inFlight.has(chunkIndex)
    ) {
      return;
    }
    const pos = this.queue.indexOf(chunkIndex);
    if (pos >= 0) this.queue.splice(pos, 1);
    this.queue.unshift(chunkIndex);
    this.schedule();
  }

  waitForChunks(chunkIndices: readonly number[]): Promise<void> {
    if (this.cancelled) {
      return Promise.reject(new DOMException("aborted", "AbortError"));
    }
    if (this.failure) {
      return Promise.reject(new Error(this.failure.message));
    }
    const pending = chunkIndices.filter((idx) => !this.done.has(idx));
    if (pending.length === 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let remaining = pending.length;
      for (const idx of pending) {
        const list = this.waiters.get(idx) ?? [];
        list.push({
          resolve: () => {
            remaining--;
            if (remaining === 0) resolve();
          },
          reject,
        });
        this.waiters.set(idx, list);
      }
    });
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.queue.length = 0;
    this.rejectWaiters(new DOMException("aborted", "AbortError"));
    if (!this.settled) {
      this.finishCancelled();
    }
  }

  private schedule(): void {
    if (this.cancelled || this.failure) return;
    while (this.inFlight.size < MAX_PARALLEL_CHUNKS && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next === undefined) break;
      if (this.done.has(next) || this.inFlight.has(next)) continue;
      this.inFlight.add(next);
      void this.runChunk(next).finally(() => {
        this.inFlight.delete(next);
        this.schedule();
        this.maybeFinish();
      });
    }
    this.maybeFinish();
  }

  private maybeFinish(): void {
    if (this.settled || this.cancelled || this.failure) return;
    if (this.inFlight.size === 0 && this.queue.length === 0) {
      if (this.done.size >= this.chunkCount) {
        this.finishSuccess();
      }
    }
  }

  private finishSuccess(): void {
    if (this.settled) return;
    this.settled = true;
    this.deps.onProgress?.(this.done.size, this.chunkCount);
    this.startResolve?.();
  }

  private finishCancelled(): void {
    if (this.settled) return;
    this.settled = true;
    this.startResolve?.();
  }

  private fail(error: NormalizedError): void {
    if (this.settled) return;
    this.failure = error;
    this.settled = true;
    this.queue.length = 0;
    this.rejectWaiters(error);
    this.startResolve?.();
    void this.startReject;
    void captureError({
      level: "warn",
      source: "audioEditorDownload",
      message: `chunk-download-failed (${error.code}): ${sanitizeString(error.message)}`,
    });
  }

  private rejectWaiters(err: unknown): void {
    for (const list of this.waiters.values()) {
      for (const waiter of list) waiter.reject(err);
    }
    this.waiters.clear();
  }

  private resolveWaiters(chunkIndex: number): void {
    const list = this.waiters.get(chunkIndex);
    if (!list) return;
    this.waiters.delete(chunkIndex);
    for (const waiter of list) waiter.resolve();
  }

  private async obtainToken(force: boolean): Promise<string> {
    const token = await this.getTokenFn(force);
    if (!token) {
      throw Object.assign(new Error("No Google Drive access token"), {
        code: "unauthorized",
      });
    }
    this.token = token;
    return token;
  }

  private async runChunk(chunkIndex: number): Promise<void> {
    if (this.isStopped()) return;
    const attempts = this.retries.get(chunkIndex) ?? { normal: 0, auth: 0 };
    this.retries.set(chunkIndex, attempts);
    try {
      let token = this.token ?? (await this.obtainToken(false));
      for (;;) {
        if (this.isStopped()) return;
        try {
          const result = await this.invokeFn("audio_editor_download_chunk", {
            meta: this.meta,
            chunkSize: this.chunkSize,
            chunkIndex,
            accessToken: token,
          });
          if (
            !result ||
            typeof result !== "object" ||
            !Array.isArray((result as { doneChunks?: unknown }).doneChunks)
          ) {
            throw new Error("download command returned invalid result");
          }
          const doneList = (result as { doneChunks?: unknown }).doneChunks;
          if (Array.isArray(doneList)) {
            for (const idx of doneList) {
              if (typeof idx === "number") {
                this.markDone(idx);
                this.resolveWaiters(idx);
              }
            }
          }
          this.markDone(chunkIndex);
          this.resolveWaiters(chunkIndex);
          this.deps.onProgress?.(this.done.size, this.chunkCount);
          return;
        } catch (raw: unknown) {
          const error = normalizeError(raw);
          if (this.isCancelledNow()) return;
          if (error.code === "unauthorized" && attempts.auth < 2) {
            attempts.auth++;
            token = await this.obtainToken(true);
            continue;
          }
          if (
            RETRYABLE_CODES.has(error.code) &&
            attempts.normal < MAX_CHUNK_RETRIES
          ) {
            const delay = backoffDelay(attempts.normal);
            attempts.normal++;
            await this.sleepFn(Math.min(4000, RETRY_BASE_MS + delay));
            continue;
          }
          this.fail(error);
          return;
        }
      }
    } catch (err: unknown) {
      if (this.isCancelledNow()) return;
      this.fail(normalizeError(err));
    }
  }

  private markDone(chunkIndex: number): void {
    if (this.done.has(chunkIndex)) return;
    this.done.add(chunkIndex);
    this.deps.onChunkDone?.(chunkIndex, this.getDoneChunks());
  }
}

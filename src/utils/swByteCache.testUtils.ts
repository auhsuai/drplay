import { vi } from "vitest";
import swSource from "../../public/sw.js?raw";

export type FakeError = { name: string; message: string };

export interface FakeDbConfig {
  failPut?: FakeError;
  openError?: FakeError;
  /** Observability seam: counts meta-store getAll sweeps (eviction passes). */
  onGetAll?: (storeName: string) => void;
}

export class FakeRequest<T = unknown> {
  result: T | undefined = undefined;
  error: FakeError | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private settled = false;
  private readonly tx: FakeTransaction;
  private readonly setup: () => T;
  constructor(tx: FakeTransaction, setup: () => T) {
    this.tx = tx;
    this.setup = setup;
    tx.register();
  }
  execute(): void {
    let succeeded = true;
    try {
      this.result = this.setup();
    } catch (err) {
      succeeded = false;
      this.error = err as FakeError;
    }
    queueMicrotask(() => {
      if (this.settled) return;
      this.settled = true;
      if (succeeded) {
        this.onsuccess?.();
        this.tx.settle();
      } else {
        this.onerror?.();
        this.tx.fail(this.error as FakeError);
      }
    });
  }
}

export class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onabort: (() => void) | null = null;
  onerror: (() => void) | null = null;
  error: FakeError | null = null;
  private pendingRequests = 0;
  private finished = false;
  private readonly stores = new Map<string, FakeObjectStore>();
  readonly db: FakeDatabase;
  constructor(db: FakeDatabase, storeNames: readonly string[]) {
    this.db = db;
    for (const name of storeNames) {
      if (!db.data.has(name)) {
        throw new DOMException(`store ${name} not found`, "NotFoundError");
      }
      this.stores.set(name, new FakeObjectStore(this, name));
    }
  }
  objectStore(name: string): FakeObjectStore {
    const store = this.stores.get(name);
    if (!store) {
      throw new DOMException(`store ${name} out of scope`, "NotFoundError");
    }
    return store;
  }
  register(): void {
    this.pendingRequests += 1;
  }
  settle(): void {
    this.pendingRequests -= 1;
    // Chained requests created inside an onsuccess callback register before
    // this decrement, so completion only fires after the whole chain lands.
    if (this.pendingRequests <= 0 && !this.finished) {
      this.finished = true;
      queueMicrotask(() => this.oncomplete?.());
    }
  }
  fail(err: FakeError): void {
    if (this.finished) return;
    this.finished = true;
    this.error = err;
    queueMicrotask(() => {
      this.onerror?.();
      this.onabort?.();
    });
  }
  abort(): void {
    /* tests never abort explicitly */
  }
}

export class FakeObjectStore {
  private readonly tx: FakeTransaction;
  private readonly name: string;
  constructor(tx: FakeTransaction, name: string) {
    this.tx = tx;
    this.name = name;
  }
  private get data(): Map<string, unknown> {
    return this.tx.db.data.get(this.name) as Map<string, unknown>;
  }
  private keyFor(value: unknown, key: string | undefined): string {
    if (key !== undefined) return key;
    const record = value as { key?: unknown } | null;
    if (record && typeof record.key === "string") return record.key;
    throw new DOMException("DataError: no key for put", "DataError");
  }
  get(key: string): FakeRequest {
    const request = new FakeRequest(this.tx, () => this.data.get(key));
    request.execute();
    return request;
  }
  getAll(): FakeRequest<unknown[]> {
    this.tx.db.notifyGetAll(this.name);
    const request = new FakeRequest(this.tx, () => [...this.data.values()]);
    request.execute();
    return request;
  }
  put(value: unknown, key?: string): FakeRequest<string> {
    const resolvedKey = this.keyFor(value, key);
    const request = new FakeRequest(this.tx, () => {
      const failPut = this.tx.db.failPut;
      if (failPut) {
        const err = new Error(failPut.message) as Error & { name: string };
        err.name = failPut.name;
        throw err;
      }
      this.data.set(resolvedKey, value);
      return resolvedKey;
    });
    request.execute();
    return request;
  }
  delete(key: string): FakeRequest<undefined> {
    const request = new FakeRequest(this.tx, () => {
      this.data.delete(key);
      return undefined;
    });
    request.execute();
    return request;
  }
}

export class FakeDatabase {
  readonly data: Map<string, Map<string, unknown>>;
  private readonly config: FakeDbConfig;
  constructor(config: FakeDbConfig) {
    this.config = config;
    this.data = new Map<string, Map<string, unknown>>([
      ["chunks", new Map<string, unknown>()],
      ["meta", new Map<string, unknown>()],
      ["sizes", new Map<string, unknown>()],
    ]);
  }
  get failPut(): FakeError | undefined {
    return this.config.failPut;
  }
  notifyGetAll(storeName: string): void {
    this.config.onGetAll?.(storeName);
  }
  get objectStoreNames(): { contains: (name: string) => boolean } {
    return { contains: (name: string) => this.data.has(name) };
  }
  createObjectStore(name: string): void {
    if (!this.data.has(name)) this.data.set(name, new Map<string, unknown>());
  }
  transaction(storeNames: string | readonly string[]): FakeTransaction {
    const names =
      typeof storeNames === "string" ? [storeNames] : [...storeNames];
    return new FakeTransaction(this, names);
  }
  close(): void {}
}

export class FakeOpenRequest {
  result: FakeDatabase | null = null;
  error: FakeError | null = null;
  onupgradeneeded: (() => void) | null = null;
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onblocked: (() => void) | null = null;
  private readonly config: FakeDbConfig;
  private readonly getDb: () => FakeDatabase;
  constructor(config: FakeDbConfig, getDb: () => FakeDatabase) {
    this.config = config;
    this.getDb = getDb;
  }
  start(): void {
    queueMicrotask(() => {
      if (this.config.openError) {
        this.error = this.config.openError;
        queueMicrotask(() => this.onerror?.());
        return;
      }
      this.result = this.getDb();
      queueMicrotask(() => {
        this.onupgradeneeded?.();
        queueMicrotask(() => this.onsuccess?.());
      });
    });
  }
}

export function makeFakeIndexedDb(config: FakeDbConfig = {}) {
  let database: FakeDatabase | null = null;
  const deleteCalls: string[] = [];
  const getDb = () => {
    database ??= new FakeDatabase(config);
    return database;
  };
  return {
    open: () => {
      const request = new FakeOpenRequest(config, getDb);
      request.start();
      return request;
    },
    deleteDatabase: (name: string) => {
      deleteCalls.push(name);
      database = null;
      const request = {
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
    deleteCalls,
  };
}

export type SwListener = (event: unknown) => void;

export function makeSw(cap?: number) {
  const listeners = new Map<string, SwListener>();
  const fakeSelf: Record<string, unknown> = {
    addEventListener: (type: string, handler: SwListener) => {
      listeners.set(type, handler);
    },
    skipWaiting: vi.fn(),
    clients: { matchAll: vi.fn(() => []), claim: vi.fn() },
  };
  if (cap !== undefined) fakeSelf.DRPLAY_BYTE_CACHE_CAP = cap;
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call -- deliberate: runs the raw sw.js text in a sandboxed scope with a fake `self`
  new Function("self", swSource)(fakeSelf);
  return {
    emit: (type: string, event: unknown) => listeners.get(type)?.(event),
  };
}

export function emitToken(
  sw: ReturnType<typeof makeSw>,
  token: string,
  account?: string,
): void {
  const data: { type: string; token: string; account?: string } = {
    type: "UPDATE_TOKEN",
    token,
  };
  if (account !== undefined) data.account = account;
  sw.emit("message", { data });
}

export async function roundtrip(
  sw: ReturnType<typeof makeSw>,
  fileId: string,
  range: string | null,
  purpose?: string,
  account?: string,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (range !== null) headers.Range = range;
  if (purpose !== undefined) headers["X-DrPlay-Purpose"] = purpose;
  const request = new Request(
    `http://localhost/drive-stream/${fileId}?ext=mp3`,
    { headers },
  );
  const ev = { request, respondWith: vi.fn() };
  emitToken(sw, "tok", account);
  sw.emit("fetch", ev);
  return await (ev.respondWith.mock.calls[0]?.[0] as Promise<Response>);
}

export const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export function patternBody(size: number): string {
  let out = "";
  for (let i = 0; i < size; i++) out += String.fromCharCode(48 + (i % 10));
  return out;
}

export function corsFiltered(contentLength: number, body: string): Response {
  return new Response(body, {
    status: 206,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(contentLength),
    },
  });
}

export function callsFor(fetchMock: ReturnType<typeof vi.fn>, fileId: string): number {
  // The SW rewrites /drive-stream/{id} to Drive's /files/{id}?alt=media.
  return fetchMock.mock.calls.filter(([input]) =>
    (input as Request).url.includes(`files/${fileId}?`),
  ).length;
}

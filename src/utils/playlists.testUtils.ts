import { expect } from "vitest";
import type { PlaylistRow } from "../db/db";
import type { Track } from "../types";

export class InMemoryPlaylists {
  private rows = new Map<string, PlaylistRow>();

  get(id: string): PlaylistRow | undefined {
    return this.rows.get(id);
  }

  put(row: PlaylistRow): void {
    this.rows.set(row.id, row);
  }

  bulkPut(rows: PlaylistRow[]): void {
    for (const r of rows) this.rows.set(r.id, r);
  }

  delete(id: string): void {
    this.rows.delete(id);
  }

  // Minimal Dexie transaction shim: executes the scope function directly.
  // IndexedDB-level serialization is not emulated — the real `db.transaction`
  // call is asserted separately via the spy test below.
  async transaction<T>(
    _mode: string,
    _tables: unknown,
    fn: () => Promise<T>,
  ): Promise<T> {
    return fn();
  }

  where(field: "userEmail") {
    const rows = this.rows;
    return {
      equals: (value: string) => ({
        toArray(): PlaylistRow[] {
          return [...rows.values()].filter((r) => r[field] === value);
        },
      }),
    };
  }

  clear() {
    this.rows.clear();
  }
}

export const store = new InMemoryPlaylists();

export const EMAIL_A = "a@example.com";
export const EMAIL_B = "b@example.com";

export function setUser(email: string | null) {
  if (email) localStorage.setItem("drplay_current_user_email", email);
  else localStorage.removeItem("drplay_current_user_email");
}

export const track = (id: string): Track => ({
  id,
  title: `Track ${id}`,
  artist: "Artist",
  streamUrl: `https://stream/${id}`,
});

// Assert the optional value is present and return it narrowed — replaces the
// banned `!` after `expect(x).not.toBeNull()`.
export function nonNull<T>(value: T | null, what: string): T {
  expect(value).not.toBeNull();
  if (value === null) throw new Error(`expected ${what}`);
  return value;
}

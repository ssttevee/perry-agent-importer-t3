import { sha } from "./util.ts";

export type Entry = Record<string, any> & { type: string; id: string; parentId: string | null; timestamp: string };

/**
 * The place of an entry in the source thread. A number is the `ordinal` of the last T3 item that
 * the entry holds. `-1` marks an entry of the start (the title, the note) or a copied entry.
 * `null` marks an entry that no fork can start at (a digest, a link that the tool added).
 */
export type SourceOrdinal = number | null;

/** Make the entries of a pi session file: one linear chain with unique 8 hex ids. */
export class SessionBuilder {
  readonly entries: Entry[] = [];
  /** The source ordinal of each entry, in the order of `entries`. */
  readonly ordinals: SourceOrdinal[] = [];
  /** The source ordinal that the next entry gets. */
  ordinal: SourceOrdinal = -1;
  private readonly used = new Set<string>();
  private last: string | null = null;

  /** `prefix`: entries that the file has before its own entries (the copied part of a fork). */
  constructor(private readonly seed: string, prefix: Entry[] = []) {
    for (const entry of prefix) {
      this.entries.push(entry);
      this.ordinals.push(-1);
      this.used.add(entry.id);
      this.last = entry.id;
    }
  }

  private nextId(): string {
    for (let salt = 0; ; salt++) {
      const id = sha(`${this.seed}:${this.entries.length}:${salt}`).slice(0, 8);
      if (!this.used.has(id)) return id;
    }
  }

  add(type: string, fields: Record<string, unknown>, timestamp: string): Entry {
    const id = this.nextId();
    const entry = { type, id, parentId: this.last, timestamp, ...fields } as Entry;
    this.used.add(id);
    this.entries.push(entry);
    this.ordinals.push(this.ordinal);
    this.last = id;
    return entry;
  }
}

export const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

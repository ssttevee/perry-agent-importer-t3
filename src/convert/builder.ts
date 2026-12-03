import { sha } from "./util.ts";

export type Entry = Record<string, any> & { type: string; id: string; parentId: string | null; timestamp: string };

/** Make the entries of a pi session file: one linear chain with unique 8 hex ids. */
export class SessionBuilder {
  readonly entries: Entry[] = [];
  private readonly used = new Set<string>();
  private last: string | null = null;

  constructor(private readonly seed: string) {}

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

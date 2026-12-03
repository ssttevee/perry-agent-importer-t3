import { stripControl } from "./convert/util.ts";

export interface PickThread {
  id: string;
  title: string;
  updatedAt: string;
  provider: string;
  sizeBytes: number;
  archived: boolean;
  /** The number of child threads (delegates, side chats and forks) that come with the thread. */
  childCount: number;
}

export interface PickGroup {
  projectId: string;
  title: string;
  /** The reason why Perry cannot import the project (for example, no git remote), or `null`. */
  blockedReason: string | null;
  threads: PickThread[];
}

export interface PickIo {
  out(text: string): void;
  ask(prompt: string): Promise<string | null>;
}

export type Parsed =
  | { ok: true; command: "done" | "quit" | "list" | "change"; add: string[]; remove: string[]; notes: string[] }
  | { ok: false; message: string };

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The numbered lines of the list. The numbers of the threads are global, so `3` is one thread. */
export function renderGroups(groups: PickGroup[]): string {
  let n = 0;
  const lines: string[] = [];
  groups.forEach((g, index) => {
    const blocked = g.blockedReason ? ` [cannot import: ${g.blockedReason}]` : "";
    lines.push(`p${index + 1}  ${stripControl(g.title)} (${g.threads.length} threads)${blocked}`);
    for (const t of g.threads) {
      n++;
      const children = t.childCount > 0 ? `  (+${t.childCount} children)` : "";
      const archived = t.archived ? " [archived]" : "";
      lines.push(
        `  ${String(n).padStart(3)}  ${t.updatedAt.slice(0, 16).replace("T", " ")}  ${t.provider}  ${formatSize(t.sizeBytes)}  ${stripControl(t.title)}${children}${archived}`,
      );
    }
  });
  return lines.join("\n") + "\n";
}

/**
 * Read one line of the user. Words: numbers (`3`), ranges (`2-5`), `p2` (all threads of project 2),
 * `all`, `none`, a leading `-` to remove (`-3`, `-p2`), `list`, `done` (or an empty line) and `quit`.
 */
export function parseSelection(input: string, groups: PickGroup[]): Parsed {
  const flat = groups.flatMap((g, gi) => g.threads.map((t) => ({ t, gi })));
  const word = input.trim().toLowerCase();
  if (word === "" || word === "done" || word === "d") return { ok: true, command: "done", add: [], remove: [], notes: [] };
  if (word === "q" || word === "quit") return { ok: true, command: "quit", add: [], remove: [], notes: [] };
  if (word === "list" || word === "l" || word === "?") return { ok: true, command: "list", add: [], remove: [], notes: [] };

  const add: string[] = [];
  const remove: string[] = [];
  const notes: string[] = [];
  for (const rawToken of word.split(/[\s,]+/).filter((x) => x !== "")) {
    const negative = rawToken.startsWith("-") && rawToken.length > 1;
    const token = negative ? rawToken.slice(1) : rawToken;
    const target = negative ? remove : add;
    let ids: { t: PickThread; gi: number }[];
    let m: RegExpMatchArray | null;
    if (token === "all") ids = flat;
    else if (token === "none") {
      remove.push(...flat.map((x) => x.t.id));
      continue;
    } else if ((m = token.match(/^p(\d+)$/))) {
      const gi = Number(m[1]) - 1;
      if (!groups[gi]) return { ok: false, message: `There is no project ${m[1]}.` };
      ids = flat.filter((x) => x.gi === gi);
    } else if ((m = token.match(/^(\d+)-(\d+)$/))) {
      const from = Number(m[1]);
      const to = Number(m[2]);
      if (from < 1 || to > flat.length || from > to) return { ok: false, message: `The range ${token} is not in the list (1-${flat.length}).` };
      ids = flat.slice(from - 1, to);
    } else if ((m = token.match(/^(\d+)$/))) {
      const i = Number(m[1]);
      if (i < 1 || i > flat.length) return { ok: false, message: `There is no thread ${i}. Use a number from 1 to ${flat.length}.` };
      ids = [flat[i - 1]!];
    } else {
      return { ok: false, message: `Cannot read "${rawToken}". Use numbers (3), ranges (2-5), p1, all, none, list, done or quit.` };
    }
    for (const { t, gi } of ids) {
      if (!negative && groups[gi]!.blockedReason) {
        notes.push(`Skipped "${stripControl(t.title)}": ${groups[gi]!.blockedReason}.`);
        continue;
      }
      target.push(t.id);
    }
  }
  return { ok: true, command: "change", add, remove, notes };
}

/**
 * Let the user select threads. Return the ids, or `null` when the user quits.
 * The tool never changes T3. It reads only.
 */
export async function pickThreads(groups: PickGroup[], io: PickIo): Promise<string[] | null> {
  const total = groups.reduce((n, g) => n + g.threads.length, 0);
  if (total === 0) {
    io.out("No threads found.\n");
    return null;
  }
  const names = new Map(groups.flatMap((g) => g.threads.map((t) => [t.id, t] as const)));
  const selected = new Set<string>();
  io.out(renderGroups(groups));
  io.out(
    "\nSelect threads: numbers (3), ranges (2-5), p1 (a whole project), all, -3 (remove), list, done, quit.\n" +
      "A thread comes with its child threads.\n",
  );
  for (;;) {
    const line = await io.ask(`[${selected.size} selected] > `);
    if (line === null) return null; // End of input.
    const parsed = parseSelection(line, groups);
    if (!parsed.ok) {
      io.out(`${parsed.message}\n`);
      continue;
    }
    switch (parsed.command) {
      case "quit":
        return null;
      case "list":
        io.out(renderGroups(groups));
        continue;
      case "done":
        if (selected.size === 0) {
          io.out("Nothing is selected. Select a thread, or type quit.\n");
          continue;
        }
        // Keep the order of the list.
        return [...names.keys()].filter((id) => selected.has(id));
      case "change":
        for (const note of parsed.notes) io.out(`${note}\n`);
        for (const id of parsed.add) selected.add(id);
        for (const id of parsed.remove) selected.delete(id);
        break;
    }
  }
}

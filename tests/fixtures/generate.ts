// Make a synthetic T3 data folder: a database, attachment files and git repositories.
// All names, texts and ids here are invented. Nothing comes from a real machine.
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const SCHEMA = `
CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, created_at TEXT, name TEXT);
CREATE TABLE projection_projects (
  project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL,
  scripts_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
);
CREATE TABLE orchestration_v2_projection_threads (
  thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, default_provider TEXT NOT NULL,
  runtime_mode TEXT NOT NULL DEFAULT 'full-access', interaction_mode TEXT NOT NULL DEFAULT 'default',
  active_provider_thread_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
  deleted_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT, fork_run_ids_json TEXT
);
CREATE TABLE orchestration_v2_projection_runs (
  run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT NOT NULL,
  provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT,
  payload_json TEXT NOT NULL, provider_instance_id TEXT
);
CREATE TABLE orchestration_v2_projection_turn_items (
  turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT, provider_thread_id TEXT,
  provider_turn_id TEXT, parent_item_id TEXT, ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
  updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, inline_work_output INTEGER NOT NULL DEFAULT 0
);
`;

export interface ProjectSpec {
  id: string;
  title: string;
  /** `null` makes a repository with no remote. `false` makes a folder that is not a repository. */
  remote?: string | null | false;
  defaultBranch?: string;
  deleted?: boolean;
}

export interface ThreadSpec {
  id: string;
  projectId: string;
  title: string;
  provider?: string;
  model?: string;
  createdAt?: string;
  updatedAt?: string;
  archived?: boolean;
  deleted?: boolean;
  branch?: string | null;
  /** Make the thread a delegate or a fork. */
  parent?: { id: string; relationship: "subagent" | "fork"; sideChat?: boolean; forkRunId?: string; noLineage?: boolean };
}

export interface RunSpec {
  id: string;
  status?: string;
  provider?: string;
  model?: string;
}

export interface ItemSpec {
  type: string;
  runId?: string | null;
  status?: string;
  payload?: Record<string, unknown>;
  startedAt?: string;
}

/**
 * Make a git repository from plain files. This starts no git process, which is slow on Windows.
 * Git reads the result like a repository from `git init`.
 */
function makeRepository(folder: string, remote: string | null, defaultBranch: string | null): void {
  const gitDir = join(folder, ".git");
  mkdirSync(join(gitDir, "objects"), { recursive: true });
  mkdirSync(join(gitDir, "refs", "heads"), { recursive: true });
  writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  let config = "[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n";
  if (remote !== null) {
    config += `[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;
    if (defaultBranch) {
      mkdirSync(join(gitDir, "refs", "remotes", "origin"), { recursive: true });
      writeFileSync(join(gitDir, "refs", "remotes", "origin", "HEAD"), `ref: refs/remotes/origin/${defaultBranch}\n`);
    }
  }
  writeFileSync(join(gitDir, "config"), config);
}

export class FixtureBuilder {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly db: Database;
  private readonly ordinals = new Map<string, number>();
  private readonly runOrdinals = new Map<string, number>();
  private counter = 0;
  private clock = Date.parse("2026-11-01T10:00:00.000Z");

  constructor(root: string, readonly migrationVersion = 119) {
    this.dataDir = join(root, "userdata");
    mkdirSync(join(this.dataDir, "attachments"), { recursive: true });
    this.dbPath = join(this.dataDir, "statev2.sqlite");
    this.db = new Database(this.dbPath);
    // A fixture does not need to survive a crash. Without a sync for each write, many inserts are fast on Windows.
    this.db.exec("PRAGMA synchronous = OFF");
    this.db.exec(SCHEMA);
    this.db
      .query("INSERT INTO effect_sql_migrations (migration_id, created_at, name) VALUES (?, ?, ?)")
      .run(migrationVersion, "2026-11-01T00:00:00.000Z", "Synthetic");
  }

  /** The next time in the fake clock, as an ISO text. */
  tick(seconds = 1): string {
    this.clock += seconds * 1000;
    return new Date(this.clock).toISOString();
  }

  addProject(spec: ProjectSpec): this {
    const folder = join(this.dataDir, "..", "repos", spec.id);
    mkdirSync(folder, { recursive: true });
    if (spec.remote !== false) {
      makeRepository(folder, spec.remote ?? null, spec.defaultBranch ?? null);
    }
    this.db
      .query("INSERT INTO projection_projects (project_id, title, workspace_root, created_at, updated_at, deleted_at) VALUES (?,?,?,?,?,?)")
      .run(spec.id, spec.title, folder, this.tick(), this.tick(), spec.deleted ? this.tick() : null);
    return this;
  }

  addThread(spec: ThreadSpec): this {
    const created = spec.createdAt ?? this.tick(60);
    const updated = spec.updatedAt ?? this.tick(60);
    const provider = spec.provider ?? "claudeAgent";
    const payload: Record<string, unknown> = {
      id: spec.id,
      projectId: spec.projectId,
      title: spec.title,
      modelSelection: { instanceId: provider, model: spec.model ?? "synthetic-model-1" },
      branch: spec.branch === undefined ? "feature/synthetic" : spec.branch,
      worktreePath: "/synthetic/worktree",
      lineage: spec.parent && !spec.parent.noLineage
        ? {
            parentThreadId: spec.parent.id,
            relationshipToParent: spec.parent.relationship,
            rootThreadId: spec.parent.id,
            ...(spec.parent.sideChat ? { sideChat: true } : {}),
          }
        : { rootThreadId: spec.id },
      ...(spec.parent
        ? {
            forkedFrom: spec.parent.forkRunId
              ? { type: "run", threadId: spec.parent.id, runId: spec.parent.forkRunId }
              : { type: "node", nodeId: "node-1" },
          }
        : {}),
    };
    this.db
      .query(
        "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, created_at, updated_at, archived_at, deleted_at, payload_json, provider_instance_id) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        spec.id, spec.projectId, spec.title, provider, created, updated,
        spec.archived ? updated : null, spec.deleted ? updated : null, JSON.stringify(payload), provider,
      );
    return this;
  }

  addRun(threadId: string, spec: RunSpec): this {
    const ordinal = (this.runOrdinals.get(threadId) ?? 0) + 1;
    this.runOrdinals.set(threadId, ordinal);
    const provider = spec.provider ?? "claudeAgent";
    const payload = { id: spec.id, threadId, ordinal, modelSelection: { instanceId: provider, model: spec.model ?? "synthetic-model-1" } };
    this.db
      .query(
        "INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(spec.id, threadId, ordinal, provider, spec.status ?? "completed", this.tick(), this.tick(), JSON.stringify(payload), provider);
    return this;
  }

  /** Add an item with the next ordinal of the thread. The ordinals start high, as in T3. */
  addItem(threadId: string, spec: ItemSpec): string {
    const ordinal = (this.ordinals.get(threadId) ?? 1_000_000) + 1;
    this.ordinals.set(threadId, ordinal);
    const id = `${threadId}-item-${++this.counter}`;
    const started = spec.startedAt ?? this.tick();
    const payload = {
      id,
      threadId,
      runId: spec.runId ?? null,
      ordinal,
      status: spec.status ?? "completed",
      type: spec.type,
      startedAt: started,
      completedAt: started,
      updatedAt: started,
      nativeItemRef: null,
      ...spec.payload,
    };
    this.db
      .query(
        "INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(id, threadId, spec.runId ?? null, ordinal, spec.type, spec.status ?? "completed", started, JSON.stringify(payload));
    return id;
  }

  addAttachment(id: string, bytes: Uint8Array | string, extension: string): this {
    writeFileSync(join(this.dataDir, "attachments", `${id}${extension}`), bytes);
    return this;
  }

  close(): void {
    this.db.close();
  }
}

/** A standard data folder. The tests read the ids below. */
export const IDS = {
  alpha: "proj-alpha",
  bravo: "proj-bravo",
  gamma: "proj-gamma",
  claude: "thread-claude",
  codex: "thread-codex",
  opencode: "thread-opencode",
  archived: "thread-archived",
  deleted: "thread-deleted",
  noRemote: "thread-no-remote",
  delegate: "thread-delegate",
  fork: "thread-fork",
  long: "thread-long",
  empty: "thread-empty",
} as const;

export const REMOTE_ALPHA = "https://example.test/org/alpha.git";

export function buildStandardFixture(root: string): FixtureBuilder {
  const f = new FixtureBuilder(root);
  f.addProject({ id: IDS.alpha, title: "Alpha", remote: `https://user:secret@example.test/org/alpha.git`, defaultBranch: "main" });
  f.addProject({ id: IDS.bravo, title: "Bravo", remote: null });
  f.addProject({ id: IDS.gamma, title: "Gamma", remote: "git@example.test:org/gamma.git" });

  // A thread of Claude with most item types.
  f.addThread({ id: IDS.claude, projectId: IDS.alpha, title: "Fix the widget", provider: "claudeAgent", model: "synthetic-claude-1" });
  f.addRun(IDS.claude, { id: "run-c1", provider: "claudeAgent", model: "synthetic-claude-1" });
  f.addRun(IDS.claude, { id: "run-c2-rolled", status: "rolled_back" });
  f.addRun(IDS.claude, { id: "run-c3-running", status: "running" });
  f.addAttachment("att-image", Buffer.from(TINY_PNG_BASE64, "base64"), ".png");
  f.addAttachment("att-notes", "notes for the test\n", ".txt");
  f.addAttachment("att-huge", Buffer.alloc(6 * 1024 * 1024, 1), ".png");
  const c = (type: string, payload: Record<string, unknown>, extra: Partial<ItemSpec> = {}) =>
    f.addItem(IDS.claude, { type, runId: "run-c1", payload, ...extra });
  c("user_message", {
    text: "Please fix the widget. Look at the picture and the notes.",
    attachments: [
      { type: "image", id: "att-image", name: "shot one.png", mimeType: "image/png", sizeBytes: 70 },
      { type: "file", id: "att-notes", name: "notes (1).txt", mimeType: "text/plain", sizeBytes: 19 },
      { type: "image", id: "att-gone", name: "gone.png", mimeType: "image/png", sizeBytes: 10 },
      { type: "image", id: "att-huge", name: "huge.png", mimeType: "image/png", sizeBytes: 6 * 1024 * 1024 },
    ],
    context: { version: 1, records: [{ version: 1, contextId: "ctx-1", label: "terminal output", kind: "terminal" }] },
  });
  c("reasoning", { text: "I will read the file first." });
  c("assistant_message", { text: "I read the file.", phase: "commentary" });
  c("dynamic_tool", { toolName: "Read", input: { file_path: "/synthetic/widget.ts" }, output: { file: { content: "export const widget = 1;" } } }, {});
  c("command_execution", { input: "bun test", output: "1 pass", exitCode: 0 });
  c("command_execution", { input: "false", output: "", exitCode: 1 });
  c("command_execution", { input: "sleep 100", output: "partial", status: "failed" }, { status: "failed" });
  c("file_change", { fileName: "src/widget.ts", oldStr: "widget = 1", newStr: "widget = 2", diffStr: "-1\n+2" });
  c("file_change", { fileName: "src/new.ts", newStr: "export {};\n" });
  c("file_change", { changes: [{ operation: "update", path: "src/a.ts" }, { operation: "add", path: "src/b.ts" }], diffStr: "@@ patch @@" });
  c("dynamic_tool", {
    toolName: "mcp__tools__screenshot",
    input: { target: "window" },
    output: [
      { type: "text", text: "A screenshot." },
      { type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } },
      { type: "tool_reference", tool_name: "other_tool" },
    ],
  });
  c("dynamic_tool", { toolName: "mcp__tools__structured", input: { a: 1 }, output: { content: "plain text", structuredContent: { ok: true } } });
  c("dynamic_tool", { toolName: "mcp__tools__object", input: { a: 1 }, output: { ok: true } });
  c("web_search", { patterns: ["synthetic query"], results: [{ url: "https://example.test/a", snippet: "A result." }] });
  c("file_search", { pattern: "*.ts", results: [{ fileName: "src/widget.ts", preview: "export" }] });
  c("subagent", { subagentId: "sub-1", origin: "app_owned", childThreadId: IDS.delegate, prompt: "Check the tests.", result: "The tests pass.", title: "Checker" });
  c("user_input_request", {
    requestId: "req-1",
    questions: [{ id: "q1", header: "Choice", question: "Which one?", options: [], multiSelect: false }],
    questionAnswer: { requestId: "req-1", questionTextById: { q1: "Which one?" }, answers: { q1: "The first" } },
  });
  c("user_input_request", { requestId: "req-2", questions: [] }); // not answered: dropped
  c("handoff", { summary: "Earlier work: the widget was found.", strategy: "full_thread_summary" });
  c("compaction", { driver: "claudeAgent", beforeTokenCount: 10, afterTokenCount: 5 });
  c("notification", { text: "internal" });
  c("checkpoint", {});
  c("assistant_message", { text: "Done. A text with <perry-import://attachments/other/x.txt> inside." });
  c("command_execution", { input: "echo hidden", output: "hidden", status: "running" }, { status: "running" });
  f.addItem(IDS.claude, { type: "user_message", runId: "run-c2-rolled", payload: { text: "This was rolled back." } });
  f.addItem(IDS.claude, { type: "assistant_message", runId: "run-c3-running", payload: { text: "Still running." } });

  // A thread of Codex.
  f.addThread({ id: IDS.codex, projectId: IDS.gamma, title: "Add a parser", provider: "codex", model: "synthetic-codex-1" });
  f.addRun(IDS.codex, { id: "run-x1", provider: "codex", model: "synthetic-codex-1" });
  const x = (type: string, payload: Record<string, unknown>) => f.addItem(IDS.codex, { type, runId: "run-x1", payload });
  x("user_message", { text: "Add a parser.", attachments: [] });
  x("assistant_message", { text: "I will start.", phase: "commentary" });
  x("command_execution", { input: "ls", output: "a.txt\nb.txt", exitCode: 0 });
  x("file_change", { changes: [{ operation: "add", path: "parser.ts" }], diffStr: "+export {};" });
  x("web_search", { patterns: ["parser"], results: [] });
  x("assistant_message", { text: "The parser is ready.", phase: "final_answer" });

  // A thread of opencode, with no run row for its items.
  f.addThread({ id: IDS.opencode, projectId: IDS.alpha, title: "Small question", provider: "opencode", model: "synthetic-oc-1" });
  f.addItem(IDS.opencode, { type: "user_message", payload: { text: "Is it ready?" } });
  f.addItem(IDS.opencode, { type: "assistant_message", payload: { text: "Yes." } });

  // Archived, deleted, a project with no remote, a delegate, a fork, an empty thread.
  f.addThread({ id: IDS.archived, projectId: IDS.alpha, title: "Old work", archived: true });
  f.addItem(IDS.archived, { type: "user_message", payload: { text: "Old." } });
  f.addThread({ id: IDS.deleted, projectId: IDS.alpha, title: "Gone", deleted: true });
  f.addThread({ id: IDS.noRemote, projectId: IDS.bravo, title: "No remote here" });
  f.addItem(IDS.noRemote, { type: "user_message", payload: { text: "Hello." } });
  f.addThread({ id: IDS.delegate, projectId: IDS.alpha, title: "Checker thread", parent: { id: IDS.claude, relationship: "subagent" } });
  f.addItem(IDS.delegate, { type: "user_message", payload: { text: "Check the tests." } });
  f.addThread({ id: IDS.fork, projectId: IDS.alpha, title: "A fork", parent: { id: IDS.claude, relationship: "fork" } });
  f.addThread({ id: IDS.empty, projectId: IDS.gamma, title: "Empty thread" });

  // A long thread: 40 turns of 2,000 characters.
  f.addThread({ id: IDS.long, projectId: IDS.gamma, title: "A long thread" });
  f.addRun(IDS.long, { id: "run-l1" });
  for (let i = 1; i <= 40; i++) {
    f.addItem(IDS.long, { type: "user_message", runId: "run-l1", payload: { text: `Question ${i}: ${"q".repeat(2000)}` } });
    f.addItem(IDS.long, { type: "assistant_message", runId: "run-l1", payload: { text: `Answer ${i}: ${"a".repeat(2000)}` } });
    if (i % 10 === 0) {
      f.addItem(IDS.long, { type: "file_change", runId: "run-l1", payload: { fileName: `src/file${i}.ts`, oldStr: "a", newStr: "b" } });
    }
  }
  return f;
}

/** The ids of the children fixture. */
export const CIDS = {
  alpha: "proj-alpha",
  other: "proj-other",
  root: "c-root",
  delegate: "c-delegate",
  nested: "c-nested",
  fork: "c-fork",
  forkOfFork: "c-fork2",
  noRun: "c-norun",
  side: "c-side",
  sideOfDelegate: "c-side-of-delegate",
  deleted: "c-deleted",
  deletedChild: "c-deleted-child",
  archived: "c-archived",
  missingCall: "c-missing-call",
  elsewhere: "c-elsewhere",
  forkNoLineage: "c-fork-no-lineage",
} as const;

/** A fake token that has the form of a GitHub token. It is made at run time and it is not real. */
export const FAKE_TOKEN = `gh${"p_"}${"A1b2".repeat(9)}`;

/**
 * One root thread with all kinds of children: delegates, a side chat, forks, a fork of a fork,
 * nested threads, a deleted child, an archived child, a child with no call in its parent, a
 * fork with no usable run and a child of another project.
 */
export function buildChildrenFixture(root: string): FixtureBuilder {
  const f = new FixtureBuilder(root);
  f.addProject({ id: CIDS.alpha, title: "Alpha", remote: "https://example.test/org/alpha.git", defaultBranch: "main" });
  f.addProject({ id: CIDS.other, title: "Other", remote: "https://example.test/org/other.git" });
  f.addAttachment("att-early", "early notes\n", ".txt");
  f.addAttachment("att-late", "late notes\n", ".txt");
  f.addAttachment("att-fork-copied", "fork notes\n", ".txt");
  f.addAttachment("att-fork-later", "fork later notes\n", ".txt");

  f.addThread({ id: CIDS.root, projectId: CIDS.alpha, title: "Main work" });
  for (const r of ["r1", "r2", "r3"]) f.addRun(CIDS.root, { id: `root-${r}` });
  const m = (run: string, type: string, payload: Record<string, unknown>) =>
    f.addItem(CIDS.root, { type, runId: `root-${run}`, payload });
  m("r1", "user_message", {
    text: `Start the work. The key is ${FAKE_TOKEN} for the test.`,
    attachments: [{ type: "file", id: "att-early", name: "early.txt", mimeType: "text/plain", sizeBytes: 12 }],
  });
  m("r1", "assistant_message", { text: "I will start." });
  for (const [id, title] of [[CIDS.delegate, "Delegate one"], [CIDS.deleted, "Deleted delegate"], [CIDS.archived, "Archived delegate"], [CIDS.elsewhere, "Other project delegate"]]) {
    m("r1", "subagent", { subagentId: `sub-${id}`, origin: "app_owned", childThreadId: id, prompt: `Do ${title}.`, result: "Done.", title });
  }
  m("r2", "user_message", { text: "Second question." });
  m("r2", "assistant_message", { text: "Second answer." });
  m("r2", "command_execution", { input: "echo two", output: "two", exitCode: 0 });
  m("r3", "user_message", {
    text: "Third question.",
    attachments: [{ type: "file", id: "att-late", name: "late.txt", mimeType: "text/plain", sizeBytes: 11 }],
  });
  m("r3", "assistant_message", { text: "Third answer." });

  // Delegates and what is nested in them.
  f.addThread({ id: CIDS.delegate, projectId: CIDS.alpha, title: "Delegate one", parent: { id: CIDS.root, relationship: "subagent" } });
  f.addRun(CIDS.delegate, { id: "del-r1" });
  f.addItem(CIDS.delegate, { type: "user_message", runId: "del-r1", payload: { text: "Do Delegate one." } });
  f.addItem(CIDS.delegate, { type: "subagent", runId: "del-r1", payload: { subagentId: "sub-n", origin: "provider_native", childThreadId: CIDS.nested, prompt: "Go deeper.", result: "Deeper done.", title: "Nested" } });
  f.addItem(CIDS.delegate, { type: "assistant_message", runId: "del-r1", payload: { text: "Delegate one is done." } });
  f.addThread({ id: CIDS.nested, projectId: CIDS.alpha, title: "Nested thread", parent: { id: CIDS.delegate, relationship: "subagent" } });
  f.addItem(CIDS.nested, { type: "user_message", payload: { text: "Go deeper." } });
  f.addThread({ id: CIDS.sideOfDelegate, projectId: CIDS.alpha, title: "Side chat of a delegate", parent: { id: CIDS.delegate, relationship: "fork", sideChat: true, forkRunId: "del-r1" } });
  f.addItem(CIDS.sideOfDelegate, { type: "user_message", payload: { text: "A question about the delegate." } });

  // Forks and a side chat of the root.
  f.addThread({ id: CIDS.fork, projectId: CIDS.alpha, title: "A fork", parent: { id: CIDS.root, relationship: "fork", forkRunId: "root-r1" } });
  f.addRun(CIDS.fork, { id: "fork-r1" });
  f.addItem(CIDS.fork, {
    type: "user_message", runId: "fork-r1",
    payload: { text: "Try another way.", attachments: [{ type: "file", id: "att-fork-copied", name: "fork.txt", mimeType: "text/plain", sizeBytes: 11 }] },
  });
  f.addItem(CIDS.fork, { type: "assistant_message", runId: "fork-r1", payload: { text: "Another way works." } });
  // A message after the part that the fork of the fork copies.
  f.addRun(CIDS.fork, { id: "fork-r2" });
  f.addItem(CIDS.fork, {
    type: "user_message", runId: "fork-r2",
    payload: { text: "One more step.", attachments: [{ type: "file", id: "att-fork-later", name: "fork_later.txt", mimeType: "text/plain", sizeBytes: 17 }] },
  });
  f.addThread({ id: CIDS.forkOfFork, projectId: CIDS.alpha, title: "A fork of the fork", parent: { id: CIDS.fork, relationship: "fork", forkRunId: "fork-r1" } });
  f.addItem(CIDS.forkOfFork, { type: "user_message", payload: { text: "And a third way." } });
  f.addThread({ id: CIDS.noRun, projectId: CIDS.alpha, title: "A fork with no run", parent: { id: CIDS.fork, relationship: "fork", forkRunId: "run-that-is-gone" } });
  f.addItem(CIDS.noRun, { type: "user_message", payload: { text: "Where do I start?" } });
  f.addThread({ id: CIDS.forkNoLineage, projectId: CIDS.alpha, title: "A fork with no lineage", parent: { id: CIDS.root, relationship: "fork", forkRunId: "root-r1", noLineage: true } });
  f.addItem(CIDS.forkNoLineage, { type: "user_message", payload: { text: "Only forkedFrom names my parent." } });
  f.addThread({ id: CIDS.side, projectId: CIDS.alpha, title: "A side chat", parent: { id: CIDS.root, relationship: "fork", sideChat: true, forkRunId: "root-r2" } });
  f.addItem(CIDS.side, { type: "user_message", payload: { text: "A side question." } });

  // A deleted child with a living child, an archived child, a child with no call, a child of another project.
  f.addThread({ id: CIDS.deleted, projectId: CIDS.alpha, title: "Deleted delegate", deleted: true, parent: { id: CIDS.root, relationship: "subagent" } });
  f.addThread({ id: CIDS.deletedChild, projectId: CIDS.alpha, title: "Child of a deleted thread", parent: { id: CIDS.deleted, relationship: "subagent" } });
  f.addItem(CIDS.deletedChild, { type: "user_message", payload: { text: "I still exist." } });
  f.addThread({ id: CIDS.archived, projectId: CIDS.alpha, title: `Archived delegate ${FAKE_TOKEN}`, archived: true, parent: { id: CIDS.root, relationship: "subagent" } });
  f.addItem(CIDS.archived, { type: "user_message", payload: { text: "Old delegate work." } });
  f.addThread({ id: CIDS.missingCall, projectId: CIDS.alpha, title: "Delegate with no call", parent: { id: CIDS.root, relationship: "subagent" } });
  f.addItem(CIDS.missingCall, { type: "user_message", payload: { text: "Who called me?" } });
  f.addThread({ id: CIDS.elsewhere, projectId: CIDS.other, title: "Other project delegate", parent: { id: CIDS.root, relationship: "subagent" } });
  f.addItem(CIDS.elsewhere, { type: "user_message", payload: { text: "Elsewhere." } });
  return f;
}

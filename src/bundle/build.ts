import { readFileSync } from "node:fs";
import { join } from "node:path";
import { convertThread, type ConvertOptions, type ConvertResult, type SyntheticDelegate } from "../convert/session.ts";
import { maskText } from "../convert/mask.ts";
import { clip, isoTime, makeKey, stripControl } from "../convert/util.ts";
import { AttachmentStore } from "../reader/attachments.ts";
import { lookupGit } from "../reader/git.ts";
import { checkSchema } from "../reader/schema.ts";
import { type Snapshot } from "../reader/snapshot.ts";
import { readItems, readProjects, readRuns, readThreads, type T3Item, type T3Run, type T3Thread } from "../reader/t3.ts";
import { tarSize, type TarFile } from "./tar.ts";
import { flattenedTitle, planTree, type PlannedThread } from "./tree.ts";

export const FORMAT = "perry-import-v1";
export const APP_NAME = "perry-agent-importer-t3";

/** The default size limit of the tar file. A server can use a larger limit (a setting of the server). */
export const DEFAULT_MAX_BUNDLE_BYTES = 256 * 1024 * 1024;

export const BUNDLE_LIMITS = {
  tarBytes: DEFAULT_MAX_BUNDLE_BYTES,
  files: 10_000,
  threads: 5_000,
  projects: 1_000,
  warnings: 10_000,
  manifestBytes: 1024 * 1024,
  text: 4096,
};

/** A free text field of the manifest: no control character, at most 4,096 characters, or `null`. */
function textOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const clean = clip(stripControl(value), BUNDLE_LIMITS.text);
  return clean === "" ? null : clean;
}

/** The request has faults that the user can fix. The message lists all of them. */
export class BundleError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("\n"));
  }
}

export interface BuildOptions extends ConvertOptions {
  /** The folder of the attachment files. The default is `attachments` in the T3 data folder. */
  attachmentsDir?: string;
  exportedAt?: Date;
  appVersion: string;
  /** Add the child threads (delegates, side chats, forks) of each root. The default is `true`. */
  children?: boolean;
  /** The largest tar file and the largest session file, in bytes. The default is 256 MiB. */
  maxBundleBytes?: number;
  /** A bundle over this size gets a warning. The default is 256 MiB. Tests set a small value. */
  warnAboveBytes?: number;
}

export interface BuiltBundle {
  manifest: Record<string, unknown>;
  files: TarFile[];
  warnings: string[];
  threads: { id: string; title: string; entries: number; kind: string }[];
  totalBytes: number;
  /** The size of the tar file in bytes, with the headers and the padding. */
  tarBytes: number;
}

/** Make the files of a bundle for some root threads of T3. */
export function buildBundle(snapshot: Snapshot, threadIds: string[], options: BuildOptions): BuiltBundle {
  const { db } = snapshot;
  checkSchema(db);
  const allThreads = new Map(readThreads(db).map((t) => [t.id, t]));
  const allProjects = new Map(readProjects(db).map((p) => [p.id, p]));

  const problems: string[] = [];
  const unique = [...new Set(threadIds)];
  if (unique.length === 0) problems.push("Give at least one thread id.");
  const selected: T3Thread[] = [];
  for (const id of unique) {
    const t = allThreads.get(id);
    if (!t) problems.push(`The thread ${id} is not in the T3 database.`);
    else if (t.deleted) problems.push(`The thread ${id} is deleted in T3.`);
    else if (!t.isRoot) {
      const root = rootOf(t, allThreads);
      problems.push(
        `The thread ${id} is a delegate, a fork or a side chat.` +
          (root ? ` Select its root thread ${root.id}. The bundle then holds its children.` : " Its root thread is not in the T3 database."),
      );
    }
    else selected.push(t);
  }
  selected.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const plan = planTree(selected, [...allThreads.values()], options.children !== false);

  // Each project must have a git remote. Perry finds the project by this remote.
  const git = new Map<string, ReturnType<typeof lookupGit>>();
  for (const t of selected) {
    if (git.has(t.projectId)) continue;
    const project = allProjects.get(t.projectId);
    if (!project || project.deleted) {
      problems.push(`The project of the thread ${t.id} is not in the T3 database or is deleted.`);
      git.set(t.projectId, { ok: false, reason: "missing" });
      continue;
    }
    const found = lookupGit(project.workspaceRoot);
    git.set(t.projectId, found);
    if (!found.ok) problems.push(`The project "${stripControl(project.title)}" cannot be imported: ${found.reason}.`);
  }
  if (problems.length > 0) throw new BundleError(problems);

  const projectKeys = new Map<string, string>();
  const takenProjects = new Set<string>();
  const projects: Record<string, unknown>[] = [];
  for (const t of selected) {
    if (projectKeys.has(t.projectId)) continue;
    const project = allProjects.get(t.projectId)!;
    const info = (git.get(t.projectId) as { ok: true; info: { remote: string; defaultBranch: string | null } }).info;
    const key = makeKey("p", t.projectId, takenProjects);
    projectKeys.set(t.projectId, key);
    projects.push({
      key,
      name: clip(stripControl(project.title), 4096) || "Project",
      git_remote: textOrNull(info.remote),
      default_branch: textOrNull(info.defaultBranch),
      source_id: textOrNull(project.id),
    });
  }

  const store = new AttachmentStore(options.attachmentsDir ?? join(snapshot.dataDir, "attachments"));
  const takenThreads = new Set<string>();
  const warnings: string[] = [...plan.warnings];
  const threads: Record<string, unknown>[] = [];
  const sessionFiles: TarFile[] = [];
  const attachmentFiles: TarFile[] = [];
  const attachmentSizes: number[] = [];
  const summary: BuiltBundle["threads"] = [];
  let totalBytes = 0;

  // Facts that the tool must know before it converts a parent: the children that get a link that
  // the tool adds.
  const keys = new Map<string, string>();
  for (const item of plan.threads) keys.set(item.thread.id, makeKey("t", item.thread.id, takenThreads));
  const synthetic = new Map<string, SyntheticDelegate[]>();
  const forkCutoff = new Map<string, number | undefined>(); // child id -> item ordinal of its fork run
  const parentData = new Map<string, { items: T3Item[]; runs: T3Run[] }>();
  const dataOf = (id: string) => {
    let d = parentData.get(id);
    if (!d) parentData.set(id, (d = { items: readItems(db, id), runs: readRuns(db, id) }));
    return d;
  };
  const addSynthetic = (item: PlannedThread) => {
    const list = synthetic.get(item.parent!.thread.id) ?? [];
    list.push({ childThreadId: item.thread.id, title: item.title, oldParentTitle: item.oldParentTitle ?? item.parent!.title });
    synthetic.set(item.parent!.thread.id, list);
  };
  for (const item of plan.threads) {
    if (item.parent === null) continue;
    if (item.kind === "delegate") {
      if (item.flattened) addSynthetic(item);
    } else {
      const parent = item.parent.thread;
      const { items, runs } = dataOf(parent.id);
      const cutoff = forkOrdinal(items, runs, item.thread.forkRunId);
      forkCutoff.set(item.thread.id, cutoff);
    }
  }

  const results = new Map<string, ConvertResult>();
  const convert = (item: PlannedThread, extra: SyntheticDelegate[]): { result: ConvertResult; forkEntryId: string | null } => {
    const t = item.thread;
    const key = keys.get(t.id)!;
    let prefixLines: string[] | undefined;
    let forkEntryId: string | null = null;
    let note: string | undefined;
    if (item.kind === "fork" || item.kind === "side_chat") {
      const parent = results.get(item.parent!.thread.id)!;
      const cutoff = forkCutoff.get(t.id);
      let index = -1;
      for (let i = 0; i < parent.entryIds.length; i++) {
        const o = parent.entryOrdinals[i];
        if (o !== null && o !== undefined && (cutoff === undefined || o <= cutoff)) index = i;
      }
      if (cutoff === undefined) {
        warnings.push(`The thread "${clip(stripControl(t.title), 60)}" is a fork, but T3 does not name a usable run of its parent. It starts after the last message of the parent.`);
      }
      prefixLines = parent.lines.slice(0, index + 1);
      forkEntryId = parent.entryIds[index]!;
      note =
        "This thread is a fork of the thread above. The messages before this note are the history of the parent up to the fork point. " +
        "An import tool converted it from T3 Code. Paths in old tool calls name files on another machine.";
    } else if (item.kind === "delegate") {
      note =
        "This thread comes from T3 Code. An import tool converted it. It was a delegate of another thread" +
        (item.oldParentTitle !== null ? ` ("${clip(stripControl(item.oldParentTitle), 100)}")` : "") +
        ". Paths in old tool calls name files on another machine. Thinking blocks and exact tool schemas are not kept.";
    }
    const result = convertThread({
      thread: t,
      key,
      runs: parentData.get(t.id)?.runs ?? readRuns(db, t.id),
      items: parentData.get(t.id)?.items ?? readItems(db, t.id),
      attachments: store,
      options,
      prefixLines,
      syntheticDelegates: extra,
      note,
    });
    return { result, forkEntryId };
  };

  for (const item of plan.threads) {
    const t = item.thread;
    const key = keys.get(t.id)!;
    let extra = synthetic.get(t.id) ?? [];
    let { result, forkEntryId } = convert(item, extra);
    // A delegate that has no call in the file of its parent gets a call that the tool adds.
    const missing = plan.threads.filter(
      (c) => c.parent === item && c.kind === "delegate" && !c.flattened && !result.delegateCalls.some((d) => d.childThreadId === c.thread.id),
    );
    if (missing.length > 0) {
      for (const c of missing) {
        c.flattened = true;
        c.oldParentTitle = item.title;
        c.title = flattenedTitle(c.thread.title, item.title);
        warnings.push(`The thread "${clip(stripControl(c.thread.title), 60)}" has no delegate call in its parent. The tool added a call.`);
        extra = [...extra, { childThreadId: c.thread.id, title: c.title, oldParentTitle: item.title }];
      }
      synthetic.set(t.id, extra);
      ({ result, forkEntryId } = convert(item, extra));
    }
    results.set(t.id, result);
    warnings.push(...result.warnings);

    let parentKey: string | null = null;
    let callId: string | null = null;
    if (item.parent !== null) {
      parentKey = keys.get(item.parent.thread.id)!;
      if (item.kind === "delegate") {
        const pr = results.get(item.parent.thread.id)!;
        const call = [...pr.delegateCalls, ...pr.syntheticCalls].find((d) => d.childThreadId === t.id);
        callId = call!.toolCallId;
      }
    }
    const created = isoTime(t.createdAt, t.createdAt);
    const updated = isoTime(t.updatedAt, created);
    threads.push({
      key,
      project_key: projectKeys.get(planRoot(item).thread.projectId)!,
      title: clip(stripControl(options.mask ? maskText(item.title, options.mask) : item.title), 1024) || "Untitled thread",
      created_at: created,
      updated_at: Date.parse(updated) < Date.parse(created) ? created : updated,
      kind: item.kind,
      parent_key: parentKey,
      parent_tool_call_id: callId,
      fork_entry_id: item.kind === "fork" || item.kind === "side_chat" ? forkEntryId : null,
      file: `sessions/${key}.jsonl`,
      model_hint: textOrNull(t.model),
      archived: t.archived,
      branch: textOrNull(t.branch),
      source_id: textOrNull(t.id),
    });
    const data = new TextEncoder().encode(result.jsonl);
    totalBytes += data.length;
    sessionFiles.push({ path: `sessions/${key}.jsonl`, data });
    for (const a of result.attachments) {
      totalBytes += a.size;
      attachmentSizes.push(a.size);
      attachmentFiles.push({ path: `attachments/${key}/${a.name}`, data: () => readFileSync(a.sourcePath) });
    }
    summary.push({ id: t.id, title: t.title, entries: result.entryCount, kind: item.kind });
  }

  const limitProblems: string[] = [];
  if (projects.length > BUNDLE_LIMITS.projects) limitProblems.push(`The bundle would have ${projects.length} projects. The limit is ${BUNDLE_LIMITS.projects}.`);
  if (threads.length > BUNDLE_LIMITS.threads) limitProblems.push(`The bundle would have ${threads.length} threads. The limit is ${BUNDLE_LIMITS.threads}.`);
  if (warnings.length > BUNDLE_LIMITS.warnings) limitProblems.push(`The bundle would have ${warnings.length} warnings. The limit is ${BUNDLE_LIMITS.warnings}.`);
  if (limitProblems.length > 0) throw new BundleError([...limitProblems, "Select fewer threads."]);

  const fileCount = 1 + sessionFiles.length + attachmentFiles.length;
  if (fileCount > BUNDLE_LIMITS.files) {
    throw new BundleError([`The bundle would have ${fileCount} files. The limit is ${BUNDLE_LIMITS.files}. Select fewer threads.`]);
  }
  const maxBytes = options.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  const hint = "Use --max-bundle-size to change the limit, or select fewer threads. Check the server setting api.max_import_bytes (PERRY_API_MAX_IMPORT_BYTES).";
  for (const f of sessionFiles) {
    const size = (f.data as Uint8Array).length;
    if (size > maxBytes) {
      throw new BundleError([`The session file ${f.path} would be ${size} bytes. The limit is ${maxBytes} bytes. ${hint}`]);
    }
  }

  const manifest = {
    format: FORMAT,
    harness: "pi",
    session_format: "pi-session-v3",
    source: {
      app: APP_NAME,
      version: options.appVersion,
      exported_at: (options.exportedAt ?? new Date()).toISOString(),
    },
    projects,
    threads,
    warnings: [...new Set(warnings)].map((w) => clip(options.mask ? maskText(w, options.mask) : w, 4096)),
    counts: { projects: projects.length, threads: threads.length, attachments: attachmentFiles.length },
  };
  // Compact JSON keeps the manifest small. The limit of Perry is 1 MiB.
  const manifestData = new TextEncoder().encode(JSON.stringify(manifest) + "\n");
  if (manifestData.length > BUNDLE_LIMITS.manifestBytes) {
    throw new BundleError([
      `The manifest would be ${manifestData.length} bytes. The limit is ${BUNDLE_LIMITS.manifestBytes}. Select fewer threads.`,
    ]);
  }
  const files: TarFile[] = [{ path: "manifest.json", data: manifestData }, ...sessionFiles, ...attachmentFiles];
  const tarBytes = tarSize([
    manifestData.length,
    ...sessionFiles.map((f) => (f.data as Uint8Array).length),
    ...attachmentSizes,
  ]);
  if (tarBytes > maxBytes) {
    throw new BundleError([`The bundle would be ${tarBytes} bytes. The limit is ${maxBytes} bytes. ${hint}`]);
  }
  if (tarBytes > (options.warnAboveBytes ?? DEFAULT_MAX_BUNDLE_BYTES)) {
    warnings.push(`The bundle is ${tarBytes} bytes. It works only with a server whose import size limit is at least ${tarBytes} bytes.`);
  }
  return { manifest, files, warnings, threads: summary, totalBytes, tarBytes };
}


/** The root of a thread in T3, or `null` when a parent is missing. */
function rootOf(thread: T3Thread, all: Map<string, T3Thread>): T3Thread | null {
  const seen = new Set<string>();
  let current: T3Thread | undefined = thread;
  while (current && current.parentId !== null && !seen.has(current.id)) {
    seen.add(current.id);
    current = all.get(current.parentId);
  }
  return current && current.parentId === null ? current : null;
}

/** The root of a planned thread. */
function planRoot(item: PlannedThread): PlannedThread {
  let current = item;
  while (current.parent !== null) current = current.parent;
  return current;
}

/**
 * The `ordinal` of the last item that a fork copies from its parent: the last item of the fork
 * run, or of the runs before it. `undefined` when the run is not in the data of the parent.
 */
export function forkOrdinal(items: T3Item[], runs: T3Run[], runId: string | null): number | undefined {
  const run = runId === null ? undefined : runs.find((r) => r.id === runId);
  if (!run) return undefined;
  const before = new Set(runs.filter((r) => r.ordinal <= run.ordinal).map((r) => r.id));
  let max = -1;
  for (const item of items) {
    if (item.runId !== null && before.has(item.runId)) max = Math.max(max, item.ordinal);
  }
  return max;
}

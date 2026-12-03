import { readFileSync } from "node:fs";
import { join } from "node:path";
import { convertThread, type ConvertOptions } from "../convert/session.ts";
import { clip, isoTime, makeKey, stripControl } from "../convert/util.ts";
import { AttachmentStore } from "../reader/attachments.ts";
import { lookupGit } from "../reader/git.ts";
import { checkSchema } from "../reader/schema.ts";
import { type Snapshot } from "../reader/snapshot.ts";
import { readItems, readProjects, readRuns, readThreads } from "../reader/t3.ts";
import type { TarFile } from "./tar.ts";

export const FORMAT = "perry-import-v1";
export const APP_NAME = "perry-agent-importer-t3";

export const BUNDLE_LIMITS = {
  tarBytes: 256 * 1024 * 1024,
  files: 10_000,
  threads: 5_000,
  projects: 1_000,
};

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
}

export interface BuiltBundle {
  manifest: Record<string, unknown>;
  files: TarFile[];
  warnings: string[];
  threads: { id: string; title: string; entries: number }[];
  totalBytes: number;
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
  for (const id of unique) {
    const t = allThreads.get(id);
    if (!t) problems.push(`The thread ${id} is not in the T3 database.`);
    else if (t.deleted) problems.push(`The thread ${id} is deleted in T3.`);
    else if (!t.isRoot) problems.push(`The thread ${id} is a delegate, a fork or a side chat. This version imports root threads only.`);
  }
  if (problems.length > 0) throw new BundleError(problems);

  const selected = unique
    .map((id) => allThreads.get(id)!)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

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
      git_remote: info.remote,
      default_branch: info.defaultBranch,
      source_id: project.id,
    });
  }

  const store = new AttachmentStore(options.attachmentsDir ?? join(snapshot.dataDir, "attachments"));
  const takenThreads = new Set<string>();
  const warnings: string[] = [];
  const threads: Record<string, unknown>[] = [];
  const sessionFiles: TarFile[] = [];
  const attachmentFiles: TarFile[] = [];
  const summary: BuiltBundle["threads"] = [];
  let totalBytes = 0;

  for (const t of selected) {
    const key = makeKey("t", t.id, takenThreads);
    const result = convertThread({
      thread: t,
      key,
      runs: readRuns(db, t.id),
      items: readItems(db, t.id),
      attachments: store,
      options,
    });
    warnings.push(...result.warnings);
    const created = isoTime(t.createdAt, t.createdAt);
    const updated = isoTime(t.updatedAt, created);
    threads.push({
      key,
      project_key: projectKeys.get(t.projectId)!,
      title: clip(stripControl(t.title), 1024) || "Untitled thread",
      created_at: created,
      updated_at: Date.parse(updated) < Date.parse(created) ? created : updated,
      kind: "root",
      parent_key: null,
      parent_tool_call_id: null,
      fork_entry_id: null,
      file: `sessions/${key}.jsonl`,
      model_hint: t.model,
      archived: t.archived,
      branch: t.branch,
      source_id: t.id,
    });
    const data = new TextEncoder().encode(result.jsonl);
    totalBytes += data.length;
    sessionFiles.push({ path: `sessions/${key}.jsonl`, data });
    for (const a of result.attachments) {
      totalBytes += a.size;
      attachmentFiles.push({ path: `attachments/${key}/${a.name}`, data: () => readFileSync(a.sourcePath) });
    }
    summary.push({ id: t.id, title: t.title, entries: result.entryCount });
  }

  const fileCount = 1 + sessionFiles.length + attachmentFiles.length;
  if (fileCount > BUNDLE_LIMITS.files) {
    throw new BundleError([`The bundle would have ${fileCount} files. The limit is ${BUNDLE_LIMITS.files}. Select fewer threads.`]);
  }
  if (totalBytes > BUNDLE_LIMITS.tarBytes - 1024 * 1024) {
    throw new BundleError([`The bundle would be about ${totalBytes} bytes. The limit is ${BUNDLE_LIMITS.tarBytes}. Select fewer threads.`]);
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
    warnings: warnings.map((w) => clip(w, 4096)),
    counts: { projects: projects.length, threads: threads.length, attachments: attachmentFiles.length },
  };
  const manifestData = new TextEncoder().encode(JSON.stringify(manifest, null, 2) + "\n");
  const files: TarFile[] = [{ path: "manifest.json", data: manifestData }, ...sessionFiles, ...attachmentFiles];
  return { manifest, files, warnings, threads: summary, totalBytes };
}


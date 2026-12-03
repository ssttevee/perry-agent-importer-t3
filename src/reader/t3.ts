import type { Database } from "bun:sqlite";

export interface T3Project {
  id: string;
  title: string;
  workspaceRoot: string;
  deleted: boolean;
}

export interface T3Thread {
  id: string;
  projectId: string;
  title: string;
  provider: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  deleted: boolean;
  /** `true` for a thread that is not a delegate, a fork or a side chat. */
  isRoot: boolean;
  /** The id of the parent thread in T3 (`lineage.parentThreadId`), or `null` for a root. */
  parentId: string | null;
  /** How the thread relates to its parent: a delegate (`subagent`), or a `fork` (also a side chat). */
  relationship: "subagent" | "fork" | null;
  /** `true` for a fork that T3 hides from its thread list (`lineage.sideChat`). */
  sideChat: boolean;
  /** For a fork: the run of the parent after which the fork starts (`forkedFrom.runId`). */
  forkRunId: string | null;
  /** For a fork: the thread that the fork run belongs to (`forkedFrom.threadId`). */
  forkThreadId: string | null;
  branch: string | null;
  worktreePath: string | null;
  model: string | null;
  itemCount: number;
  sizeBytes: number;
}

export interface T3Run {
  id: string;
  ordinal: number;
  provider: string;
  status: string;
  model: string | null;
}

export interface T3Item {
  id: string;
  runId: string | null;
  ordinal: number;
  type: string;
  status: string;
  updatedAt: string;
  payload: Record<string, any>;
}

export function readProjects(db: Database): T3Project[] {
  const rows = db
    .query("SELECT project_id, title, workspace_root, deleted_at FROM projection_projects")
    .all() as { project_id: string; title: string; workspace_root: string; deleted_at: string | null }[];
  return rows.map((r) => ({
    id: r.project_id,
    title: r.title,
    workspaceRoot: r.workspace_root,
    deleted: r.deleted_at !== null,
  }));
}

export function readThreads(db: Database): T3Thread[] {
  const stats = new Map<string, { count: number; size: number }>();
  const statRows = db
    .query(
      "SELECT thread_id, COUNT(*) AS n, SUM(LENGTH(payload_json)) AS size FROM orchestration_v2_projection_turn_items GROUP BY thread_id",
    )
    .all() as { thread_id: string; n: number; size: number }[];
  for (const r of statRows) stats.set(r.thread_id, { count: r.n, size: r.size });

  const rows = db
    .query(
      `SELECT thread_id, project_id, title, default_provider, created_at, updated_at, archived_at, deleted_at,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END AS relationship,
              CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.forkedFrom') END AS forked_type,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END AS parent_id,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END AS side_chat,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.type') END AS fork_kind,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.runId') END AS fork_run_id,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.threadId') END AS fork_thread_id,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.branch') END AS branch,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END AS worktree_path,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.modelSelection.model') END AS model
       FROM orchestration_v2_projection_threads`,
    )
    .all() as any[];
  return rows.map((r) => ({
    id: r.thread_id,
    projectId: r.project_id,
    title: r.title,
    provider: r.default_provider,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archived: r.archived_at !== null,
    deleted: r.deleted_at !== null,
    isRoot: r.relationship === null && (r.forked_type === null || r.forked_type === "null"),
    // A fork that has only `forkedFrom` (no `lineage`) still names its parent thread.
    parentId:
      typeof r.parent_id === "string" && r.parent_id !== ""
        ? r.parent_id
        : typeof r.fork_thread_id === "string" && r.fork_thread_id !== "" ? r.fork_thread_id : null,
    relationship:
      r.relationship === "subagent" || r.relationship === "fork"
        ? r.relationship
        : r.fork_kind === "run" ? "fork" : null,
    sideChat: r.side_chat === 1 || r.side_chat === true,
    forkRunId: typeof r.fork_run_id === "string" && r.fork_run_id !== "" ? r.fork_run_id : null,
    forkThreadId: typeof r.fork_thread_id === "string" && r.fork_thread_id !== "" ? r.fork_thread_id : null,
    branch: typeof r.branch === "string" && r.branch !== "" ? r.branch : null,
    worktreePath: typeof r.worktree_path === "string" && r.worktree_path !== "" ? r.worktree_path : null,
    model: typeof r.model === "string" && r.model !== "" ? r.model : null,
    itemCount: stats.get(r.thread_id)?.count ?? 0,
    sizeBytes: stats.get(r.thread_id)?.size ?? 0,
  }));
}

export function readRuns(db: Database, threadId: string): T3Run[] {
  const rows = db
    .query(
      `SELECT run_id, ordinal, provider, status,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.modelSelection.model') END AS model
       FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal`,
    )
    .all(threadId) as any[];
  return rows.map((r) => ({
    id: r.run_id,
    ordinal: r.ordinal,
    provider: r.provider,
    status: r.status,
    model: typeof r.model === "string" && r.model !== "" ? r.model : null,
  }));
}

/** The items of a thread in the order of the conversation: `ordinal`, then the item id. */
export function readItems(db: Database, threadId: string): T3Item[] {
  const rows = db
    .query(
      `SELECT turn_item_id, run_id, ordinal, type, status, updated_at, payload_json
       FROM orchestration_v2_projection_turn_items WHERE thread_id = ? ORDER BY ordinal, turn_item_id`,
    )
    .all(threadId) as any[];
  const items: T3Item[] = [];
  for (const r of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(r.payload_json);
    } catch {
      continue; // A row with broken JSON has no usable content.
    }
    if (typeof payload !== "object" || payload === null) continue;
    items.push({
      id: r.turn_item_id,
      runId: r.run_id,
      ordinal: r.ordinal,
      type: r.type,
      status: r.status,
      updatedAt: r.updated_at,
      payload: payload as Record<string, any>,
    });
  }
  return items;
}

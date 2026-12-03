import type { Database } from "bun:sqlite";
import { ReaderError } from "./snapshot.ts";

/**
 * The versions of the T3 database that this tool knows. The version is the highest
 * `migration_id` in `effect_sql_migrations`. Add a number here only after you check the
 * tables and columns below against that version of T3.
 */
export const SUPPORTED_SCHEMA_VERSIONS: readonly number[] = [119];

/** The tables and columns that the reader needs. */
const REQUIRED_COLUMNS: Record<string, string[]> = {
  projection_projects: ["project_id", "title", "workspace_root", "deleted_at"],
  orchestration_v2_projection_threads: [
    "thread_id", "project_id", "title", "default_provider", "created_at", "updated_at",
    "archived_at", "deleted_at", "payload_json",
  ],
  orchestration_v2_projection_runs: ["run_id", "thread_id", "ordinal", "provider", "status", "payload_json"],
  orchestration_v2_projection_turn_items: [
    "turn_item_id", "thread_id", "run_id", "ordinal", "type", "status", "updated_at", "payload_json",
  ],
};

function tableColumns(db: Database, table: string): string[] {
  return (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

/** Refuse a database that this tool does not know. Throw an error with a clear message. */
export function checkSchema(db: Database): number {
  const hasMigrations = db
    .query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'")
    .get();
  if (!hasMigrations) {
    throw new ReaderError(
      "This database has no table effect_sql_migrations. It is not a T3 Code v2 database (statev2.sqlite).",
    );
  }
  const row = db.query("SELECT MAX(migration_id) AS version FROM effect_sql_migrations").get() as {
    version: number | null;
  };
  const version = row.version ?? 0;
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(version)) {
    throw new ReaderError(
      `This T3 database has schema version ${version}. This tool knows only version ${SUPPORTED_SCHEMA_VERSIONS.join(", ")}. ` +
        "Update this tool, or open an issue with the version number. The tool did not read any thread.",
    );
  }
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const present = tableColumns(db, table);
    const missing = columns.filter((c) => !present.includes(c));
    if (missing.length > 0) {
      throw new ReaderError(
        `The T3 database has schema version ${version}, but the table ${table} lacks the columns: ${missing.join(", ")}.`,
      );
    }
  }
  return version;
}

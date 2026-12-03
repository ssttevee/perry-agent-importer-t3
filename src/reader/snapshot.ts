import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const DATABASE_FILE = "statev2.sqlite";

export class ReaderError extends Error {}

/** A consistent copy of the T3 database. The tool reads the copy and never the live file. */
export interface Snapshot {
  db: Database;
  /** The folder that holds the T3 data (the `attachments` folder is in it). */
  dataDir: string;
  close(): void;
}

/** The default folder of the T3 data. */
export function defaultDataDir(): string {
  return join(homedir(), ".t3", "userdata");
}

/** `--db` can name the database file or the folder that holds it. */
export function resolveDatabasePath(option: string | undefined): string {
  const given = option ?? defaultDataDir();
  if (!existsSync(given)) {
    throw new ReaderError(`The T3 database path does not exist: ${given}. Use --db to name it.`);
  }
  const path = statSync(given).isDirectory() ? join(given, DATABASE_FILE) : given;
  if (!existsSync(path)) {
    throw new ReaderError(`The file ${DATABASE_FILE} is not in ${given}. Use --db to name the database.`);
  }
  return path;
}

/**
 * Make a copy of the database with `VACUUM INTO`. The source opens read-only, so the live
 * database is never written. The copy lives in a private temporary folder until `close`.
 */
export function takeSnapshot(sourcePath: string): Snapshot {
  const folder = mkdtempSync(join(tmpdir(), "perry-t3-"));
  const copyPath = join(folder, "snapshot.sqlite");
  const cleanup = () => rmSync(folder, { recursive: true, force: true });
  try {
    const source = new Database(sourcePath, { readonly: true });
    try {
      source.query("VACUUM INTO ?").run(copyPath);
    } finally {
      source.close();
    }
    const db = new Database(copyPath, { readonly: true });
    return {
      db,
      dataDir: dirname(sourcePath),
      close() {
        db.close();
        cleanup();
      },
    };
  } catch (error) {
    cleanup();
    if (error instanceof ReaderError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new ReaderError(`The tool cannot read the T3 database ${sourcePath}: ${reason}`);
  }
}

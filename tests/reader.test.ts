import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkSchema } from "../src/reader/schema.ts";
import { ReaderError, resolveDatabasePath, takeSnapshot } from "../src/reader/snapshot.ts";
import { readItems, readRuns, readThreads } from "../src/reader/t3.ts";
import { lookupGit, stripCredentials } from "../src/reader/git.ts";
import { buildStandardFixture, FixtureBuilder, IDS } from "./fixtures/generate.ts";
import { makeTempDir } from "./support/helpers.ts";

const temp = makeTempDir();
let fixture: FixtureBuilder;
beforeAll(() => {
  fixture = buildStandardFixture(temp.dir);
  fixture.close();
});
afterAll(() => temp.cleanup());

const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("the database path", () => {
  test("a folder, a file and a missing path", () => {
    expect(resolveDatabasePath(fixture.dataDir)).toBe(fixture.dbPath);
    expect(resolveDatabasePath(fixture.dbPath)).toBe(fixture.dbPath);
    expect(() => resolveDatabasePath(join(temp.dir, "missing"))).toThrow(ReaderError);
    const empty = join(temp.dir, "empty-folder");
    mkdirSync(empty);
    expect(() => resolveDatabasePath(empty)).toThrow(/statev2.sqlite is not in/);
  });
});

describe("the snapshot", () => {
  test("the source file and its folder do not change", () => {
    const before = [sha(fixture.dbPath), readdirSync(fixture.dataDir).sort().join()];
    const snapshot = takeSnapshot(fixture.dbPath);
    expect(readThreads(snapshot.db).length).toBeGreaterThan(5);
    snapshot.close();
    expect([sha(fixture.dbPath), readdirSync(fixture.dataDir).sort().join()]).toEqual(before);
  });

  test("the copy is read-only", () => {
    const snapshot = takeSnapshot(fixture.dbPath);
    try {
      expect(() => snapshot.db.exec("DELETE FROM projection_projects")).toThrow();
    } finally {
      snapshot.close();
    }
  });

  test("data in the WAL file is in the copy", () => {
    const root = makeTempDir();
    try {
      const f = new FixtureBuilder(root.dir);
      f.db.exec("PRAGMA journal_mode = WAL");
      f.db.exec("PRAGMA wal_autocheckpoint = 0");
      f.addProject({ id: "p", title: "P", remote: "https://example.test/o/p.git" });
      f.addThread({ id: "in-wal", projectId: "p", title: "In the WAL" });
      // The writer stays open, so the data stays in the WAL file.
      const snapshot = takeSnapshot(f.dbPath);
      try {
        expect(readThreads(snapshot.db).map((t) => t.id)).toEqual(["in-wal"]);
      } finally {
        snapshot.close();
        f.close();
      }
    } finally {
      root.cleanup();
    }
  });

  test("a file that is not a database gives a clear error", () => {
    const bad = join(temp.dir, "bad.sqlite");
    writeFileSync(bad, "this is not a database, but it is long enough to look like a file\n".repeat(20));
    expect(() => takeSnapshot(bad)).toThrow(/cannot read the T3 database/);
  });
});

describe("the schema gate", () => {
  test("the known version passes", () => {
    const snapshot = takeSnapshot(fixture.dbPath);
    try {
      expect(checkSchema(snapshot.db)).toBe(119);
    } finally {
      snapshot.close();
    }
  });

  test("an unknown version is refused with the number and a clear message", () => {
    const root = makeTempDir();
    try {
      const f = new FixtureBuilder(root.dir, 120);
      f.close();
      const snapshot = takeSnapshot(f.dbPath);
      try {
        expect(() => checkSchema(snapshot.db)).toThrow(/schema version 120.*knows only version 119.*did not read any thread/);
      } finally {
        snapshot.close();
      }
    } finally {
      root.cleanup();
    }
  });

  test("a database with no migration table is refused", () => {
    const db = new Database(":memory:");
    expect(() => checkSchema(db)).toThrow(/not a T3 Code v2 database/);
  });

  test("a missing column is refused and the message names it", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER); INSERT INTO effect_sql_migrations VALUES (119);");
    db.exec("CREATE TABLE projection_projects (project_id TEXT, title TEXT)");
    expect(() => checkSchema(db)).toThrow(/projection_projects lacks the columns: workspace_root, deleted_at/);
  });
});

describe("the T3 queries", () => {
  test("roots, delegates and forks are told apart", () => {
    const snapshot = takeSnapshot(fixture.dbPath);
    try {
      const byId = new Map(readThreads(snapshot.db).map((t) => [t.id, t]));
      expect(byId.get(IDS.claude)).toMatchObject({ isRoot: true, archived: false, deleted: false, provider: "claudeAgent" });
      expect(byId.get(IDS.delegate)?.isRoot).toBe(false);
      expect(byId.get(IDS.fork)?.isRoot).toBe(false);
      expect(byId.get(IDS.archived)?.archived).toBe(true);
      expect(byId.get(IDS.deleted)?.deleted).toBe(true);
      expect(byId.get(IDS.claude)!.sizeBytes).toBeGreaterThan(1000);
      expect(byId.get(IDS.empty)!.itemCount).toBe(0);
    } finally {
      snapshot.close();
    }
  });

  test("items come in the order of the ordinal, and runs in the order of the ordinal", () => {
    const snapshot = takeSnapshot(fixture.dbPath);
    try {
      const items = readItems(snapshot.db, IDS.long);
      expect(items.map((i) => i.ordinal)).toEqual([...items.map((i) => i.ordinal)].sort((a, b) => a - b));
      expect(readRuns(snapshot.db, IDS.claude).map((r) => r.status)).toEqual(["completed", "rolled_back", "running"]);
    } finally {
      snapshot.close();
    }
  });
});

describe("git", () => {
  test("remote, default branch and a stripped password", () => {
    const alpha = lookupGit(join(temp.dir, "repos", IDS.alpha));
    expect(alpha).toEqual({ ok: true, info: { remote: "https://example.test/org/alpha.git", defaultBranch: "main" } });
    const gamma = lookupGit(join(temp.dir, "repos", IDS.gamma));
    expect(gamma).toEqual({ ok: true, info: { remote: "git@example.test:org/gamma.git", defaultBranch: null } });
  });

  test("no remote, no repository and no folder give a reason", () => {
    const none = lookupGit(join(temp.dir, "repos", IDS.bravo));
    expect(none).toEqual({ ok: false, reason: "the repository has no git remote" });
    const plain = join(temp.dir, "plain-folder");
    mkdirSync(plain);
    expect(lookupGit(plain).ok).toBe(false);
    expect(lookupGit(join(temp.dir, "does-not-exist")).ok).toBe(false);
  });

  test("stripCredentials keeps ssh users and removes http passwords", () => {
    expect(stripCredentials("https://u:p@host/x.git")).toBe("https://host/x.git");
    expect(stripCredentials("https://token@host/x.git")).toBe("https://host/x.git");
    expect(stripCredentials("ssh://git@host/x.git")).toBe("ssh://git@host/x.git");
    expect(stripCredentials("ssh://git:hunter2@host/x.git")).toBe("ssh://git@host/x.git");
    expect(stripCredentials("git://user:pw@host/x.git")).toBe("git://user@host/x.git");
    expect(stripCredentials("git@host:x.git")).toBe("git@host:x.git");
  });
});

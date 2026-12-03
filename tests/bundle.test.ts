import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BundleError } from "../src/bundle/build.ts";
import { buildStandardFixture, IDS, type FixtureBuilder } from "./fixtures/generate.ts";
import { bundleFrom, makeTempDir } from "./support/helpers.ts";

const temp = makeTempDir();
let fixture: FixtureBuilder;
beforeAll(() => {
  fixture = buildStandardFixture(temp.dir);
  fixture.close();
});
afterAll(() => temp.cleanup());

const bundle = (ids: string[], options = {}) => bundleFrom(fixture.dbPath, temp.dir, ids, options);

describe("bundle of root threads", () => {
  test("a bundle of all provider kinds passes the schema and the Perry rules", () => {
    const b = bundle([IDS.claude, IDS.codex, IDS.opencode, IDS.long, IDS.empty]);
    expect(b.report.errors).toEqual([]);
    expect(b.report.warnings).toEqual([]);
    expect(b.manifest.threads.map((t: any) => t.source_id).sort()).toEqual(
      [IDS.claude, IDS.codex, IDS.opencode, IDS.long, IDS.empty].sort(),
    );
    expect(b.manifest.counts).toEqual({ projects: 2, threads: 5, attachments: 1 });
  });

  test("the manifest has the project, the remote without a password, the branch and the times", () => {
    const b = bundle([IDS.claude]);
    expect(b.manifest.projects).toEqual([
      {
        key: "p-proj-alpha",
        name: "Alpha",
        git_remote: "https://example.test/org/alpha.git",
        default_branch: "main",
        source_id: IDS.alpha,
      },
    ]);
    const t = b.manifest.threads[0];
    expect(t).toMatchObject({
      key: "t-thread-claude",
      project_key: "p-proj-alpha",
      title: "Fix the widget",
      kind: "root",
      parent_key: null,
      parent_tool_call_id: null,
      fork_entry_id: null,
      file: "sessions/t-thread-claude.jsonl",
      model_hint: "synthetic-claude-1",
      archived: false,
      branch: "feature/synthetic",
      source_id: IDS.claude,
    });
    expect(Date.parse(t.updated_at)).toBeGreaterThanOrEqual(Date.parse(t.created_at));
    expect(b.manifest.source.app).toBe("perry-agent-importer-t3");
    expect(JSON.stringify(b.manifest)).not.toContain("secret");
  });

  test("the tool is deterministic apart from the export time", () => {
    const a = bundle([IDS.claude, IDS.long]);
    const b = bundle([IDS.claude, IDS.long]);
    expect(a.files.get("sessions/t-thread-claude.jsonl")).toEqual(b.files.get("sessions/t-thread-claude.jsonl"));
    expect(a.files.get("sessions/t-thread-long.jsonl")).toEqual(b.files.get("sessions/t-thread-long.jsonl"));
  });

  test("an archived thread keeps the flag", () => {
    const b = bundle([IDS.archived]);
    expect(b.report.errors).toEqual([]);
    expect(b.manifest.threads[0].archived).toBe(true);
  });

  test("the same thread twice gives one thread", () => {
    expect(bundle([IDS.opencode, IDS.opencode]).manifest.threads).toHaveLength(1);
  });

  test("the manifest is the first file of the tar file", () => {
    const b = bundle([IDS.claude]);
    expect([...b.files.keys()][0]).toBe("manifest.json");
  });
});

describe("refusals", () => {
  const problems = (ids: string[]): string[] => {
    try {
      bundle(ids);
    } catch (error) {
      if (error instanceof BundleError) return error.problems;
      throw error;
    }
    return [];
  };

  test("a project with no git remote is refused with the reason", () => {
    const p = problems([IDS.noRemote]);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain('The project "Bravo" cannot be imported');
    expect(p[0]).toContain("no git remote");
  });

  test("an unknown, a deleted, a delegate and a fork thread are refused, all in one message", () => {
    const p = problems(["nope", IDS.deleted, IDS.delegate, IDS.fork]);
    expect(p).toHaveLength(4);
    expect(p[0]).toContain("not in the T3 database");
    expect(p[1]).toContain("deleted");
    expect(p[2]).toContain("delegate, a fork or a side chat");
    expect(p[3]).toContain("delegate, a fork or a side chat");
  });

  test("no thread id is refused", () => {
    expect(problems([])[0]).toContain("at least one thread id");
  });

  test("one bad project refuses the whole bundle and writes nothing", () => {
    expect(problems([IDS.claude, IDS.noRemote])).toHaveLength(1);
  });
});

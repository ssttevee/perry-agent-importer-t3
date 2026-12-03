import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BundleError, DEFAULT_MAX_BUNDLE_BYTES } from "../src/bundle/build.ts";
import { tarSize } from "../src/bundle/tar.ts";
import { takeSnapshot } from "../src/reader/snapshot.ts";
import { buildBundle } from "../src/bundle/build.ts";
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

describe("size limit", () => {
  const build = (options: Record<string, unknown>) => {
    const snapshot = takeSnapshot(fixture.dbPath);
    try {
      return buildBundle(snapshot, [IDS.claude], { appVersion: "0.0.0-test", children: false, ...options });
    } finally {
      snapshot.close();
    }
  };
  const refusal = (options: Record<string, unknown>): string[] => {
    try {
      build(options);
    } catch (error) {
      if (error instanceof BundleError) return error.problems;
      throw error;
    }
    return [];
  };

  test("the default limit is 256 MiB", () => {
    expect(DEFAULT_MAX_BUNDLE_BYTES).toBe(268_435_456);
  });

  test("tarSize counts headers, padded bodies and the two end blocks", () => {
    expect(tarSize([])).toBe(1024);
    expect(tarSize([1, 512, 513])).toBe(1024 + 3 * 512 + 512 + 512 + 1024);
  });

  test("tarSize equals the size of the tar file that the tool writes", () => {
    const built = build({});
    const actual = built.files.reduce((n, f) => n + 512 + Math.ceil((typeof f.data === "function" ? f.data() : f.data).length / 512) * 512, 1024);
    expect(built.tarBytes).toBe(actual);
  });

  test("a small limit refuses the bundle with the size, the limit, the option and the server setting", () => {
    const p = refusal({ maxBundleBytes: 4096 });
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/^The (bundle|session file .*) would be \d+ bytes\. The limit is 4096 bytes\./);
    expect(p[0]).toContain("--max-bundle-size");
    expect(p[0]).toContain("api.max_import_bytes (PERRY_API_MAX_IMPORT_BYTES)");
  });

  test("the limit is exact: the bundle passes at its own size and fails one byte below", () => {
    const size = build({}).tarBytes;
    expect(build({ maxBundleBytes: size }).tarBytes).toBe(size);
    const p = refusal({ maxBundleBytes: size - 1 });
    expect(p.join("\n")).toContain(`The limit is ${size - 1} bytes`);
  });

  test("the limit of one session file follows the option", () => {
    const built = build({});
    const biggest = Math.max(...built.files.filter((f) => f.path.startsWith("sessions/")).map((f) => (f.data as Uint8Array).length));
    const p = refusal({ maxBundleBytes: biggest - 1 });
    expect(p[0]).toContain("The session file sessions/");
    expect(p[0]).toContain(`The limit is ${biggest - 1} bytes`);
  });

  test("a bundle over the warning size gets a warning; a bundle below it does not", () => {
    const size = build({}).tarBytes;
    const warned = build({ warnAboveBytes: size - 1 });
    expect(warned.warnings).toContain(`The bundle is ${size} bytes. It works only with a server whose import size limit is at least ${size} bytes.`);
    expect(build({ warnAboveBytes: size }).warnings.some((w) => w.startsWith("The bundle is "))).toBe(false);
    expect(build({}).warnings.some((w) => w.startsWith("The bundle is "))).toBe(false);
  });
});

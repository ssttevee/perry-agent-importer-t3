import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseBundleSize, run } from "../src/cli.ts";
import { buildStandardFixture, FixtureBuilder, IDS } from "./fixtures/generate.ts";
import { makeTempDir } from "./support/helpers.ts";
import { validateBundle } from "./support/validate-bundle.ts";

const temp = makeTempDir();
let fixture: FixtureBuilder;
beforeAll(() => {
  fixture = buildStandardFixture(temp.dir);
  fixture.close();
});
afterAll(() => temp.cleanup());

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await run(argv, { out: (t) => (out += t), err: (t) => (err += t) });
  return { code, out, err };
}
const withDb = (...argv: string[]) => cli(...argv, "--db", fixture.dataDir);

describe("list", () => {
  test("groups the root threads by project and hides archived, deleted and child threads", async () => {
    const r = await withDb("list");
    expect(r.code).toBe(0);
    const lines = r.out.trimEnd().split("\n");
    const heads = lines.filter((l) => !l.startsWith("  "));
    expect(heads).toEqual([
      "Alpha (2 threads)",
      "Bravo (1 threads) [cannot import: the repository has no git remote]",
      "Gamma (3 threads)",
    ]);
    expect(r.out).toContain(IDS.claude);
    expect(r.out).toContain("claudeAgent");
    for (const hidden of [IDS.archived, IDS.deleted, IDS.delegate, IDS.fork]) expect(r.out).not.toContain(hidden);
  });

  test("--archived shows archived threads with a mark", async () => {
    const r = await withDb("list", "--archived");
    expect(r.out).toContain(`${IDS.archived}`);
    expect(r.out).toContain("[archived]");
    expect(r.out).toContain("Alpha (3 threads)");
  });

  test("--project selects one project, with any case", async () => {
    const r = await withDb("list", "--project", "gAMMa");
    expect(r.out).toContain("Gamma (3 threads)");
    expect(r.out).not.toContain("Alpha");
    expect((await withDb("list", "--project", "nothing")).out).toBe("No threads found.\n");
  });

  test("--json gives the fields for a picker", async () => {
    const r = await withDb("list", "--json");
    const rows = JSON.parse(r.out) as any[];
    expect(rows).toHaveLength(6);
    const claude = rows.find((x) => x.id === IDS.claude);
    expect(claude).toMatchObject({
      title: "Fix the widget",
      project: { id: IDS.alpha, title: "Alpha" },
      provider: "claudeAgent",
      model: "synthetic-claude-1",
      archived: false,
      importable: true,
      notImportableReason: null,
    });
    expect(claude.sizeBytes).toBeGreaterThan(0);
    const bravo = rows.find((x) => x.id === IDS.noRemote);
    expect(bravo).toMatchObject({ importable: false, notImportableReason: "the repository has no git remote" });
  });

  test("an unknown schema version gives an error and no list", async () => {
    const root = makeTempDir();
    try {
      const f = new FixtureBuilder(root.dir, 200);
      f.close();
      const r = await cli("list", "--db", f.dataDir);
      expect(r.code).toBe(1);
      expect(r.out).toBe("");
      expect(r.err).toContain("schema version 200");
    } finally {
      root.cleanup();
    }
  });

  test("a missing database gives an error", async () => {
    const r = await cli("list", "--db", join(temp.dir, "missing"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not exist");
  });
});

describe("bundle", () => {
  test("writes a valid bundle, the warnings and the notice about secrets", async () => {
    const out = join(temp.dir, "one.tar");
    const r = await withDb("bundle", IDS.claude, IDS.codex, "--out", out, "--no-children");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Wrote ${out}: 2 thread(s)`);
    expect(r.out).toContain("Warning: Thread \"Fix the widget\"");
    expect(r.out).toContain("can hold secrets");
    expect(validateBundle(readFileSync(out)).errors).toEqual([]);
  });

  test("a refused request writes no file and lists the faults", async () => {
    const out = join(temp.dir, "refused.tar");
    const r = await withDb("bundle", IDS.noRemote, IDS.delegate, "--out", out);
    expect(r.code).toBe(1);
    expect(r.err).toContain("The tool wrote no bundle:");
    expect(r.err).toContain("no git remote");
    expect(r.err).toContain("delegate, a fork or a side chat");
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(temp.dir).filter((f) => f.includes("partial"))).toEqual([]);
  });

  test("an existing output file needs --force, and the old file stays without it", async () => {
    const out = join(temp.dir, "exists.tar");
    writeFileSync(out, "old");
    const r = await withDb("bundle", IDS.opencode, "--out", out);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Use --force");
    expect(readFileSync(out, "utf8")).toBe("old");
    expect((await withDb("bundle", IDS.opencode, "--out", out, "--force")).code).toBe(0);
    expect(validateBundle(readFileSync(out)).errors).toEqual([]);
    expect(readdirSync(temp.dir).filter((f) => f.includes("partial"))).toEqual([]);
  });

  test("--force replaces the old file only after the new file is complete", async () => {
    const out = join(temp.dir, "keep.tar");
    writeFileSync(out, "old");
    // A refused request must keep the old file, even with --force.
    expect((await withDb("bundle", IDS.noRemote, "--out", out, "--force")).code).toBe(1);
    expect(readFileSync(out, "utf8")).toBe("old");
  });

  test("--out is required, and --context-window is checked", async () => {
    expect((await withDb("bundle", IDS.claude)).code).toBe(2);
    const r = await withDb("bundle", IDS.claude, "--out", join(temp.dir, "z.tar"), "--context-window", "abc");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--context-window");
  });

  test("--context-window changes the digest", async () => {
    const out = join(temp.dir, "long.tar");
    const r = await withDb("bundle", IDS.long, "--out", out, "--context-window", "8000");
    expect(r.code).toBe(0);
    expect(r.out).toContain("is long");
  });

  test("--attachments names another folder", async () => {
    const out = join(temp.dir, "att.tar");
    const r = await withDb("bundle", IDS.claude, "--out", out, "--attachments", join(temp.dir, "no-such-folder"));
    expect(r.code).toBe(0);
    expect(r.out).toContain("attachment file(s) were not available");
  });
});

describe("other commands", () => {
  test("help, version, unknown command and unknown option", async () => {
    expect((await cli("--help")).out).toContain("Usage:");
    expect((await cli("--version")).out).toMatch(/^\d+\.\d+\.\d+\n$/);
    expect((await cli()).code).toBe(2);
    const unknown = await cli("nothing");
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("Unknown command: nothing");
    const option = await cli("list", "--nope");
    expect(option.code).toBe(2);
    expect(option.err).toContain("Error:");
  });
});


describe("--max-bundle-size", () => {
  test("parseBundleSize accepts bytes, MiB and GiB with any case", () => {
    expect(parseBundleSize("1")).toBe(1);
    expect(parseBundleSize("1048576")).toBe(1048576);
    expect(parseBundleSize("512MiB")).toBe(512 * 1024 * 1024);
    expect(parseBundleSize("2gib")).toBe(2 * 1024 ** 3);
    expect(parseBundleSize("1MIB")).toBe(1024 * 1024);
  });

  test("parseBundleSize refuses 0, signs, fractions, spaces, unknown units, words and overflow", () => {
    for (const bad of ["0", "0MiB", "-1", "+1", "1.5MiB", "1 MiB", "10MB", "10GB", "KiB", "abc", "", "0x10", "9007199254740992", "9007199254740991GiB"]) {
      expect(parseBundleSize(bad)).toBeNull();
    }
    expect(parseBundleSize("9007199254740991")).toBe(Number.MAX_SAFE_INTEGER);
  });

  for (const command of ["bundle", "pick"]) {
    test(`${command} refuses a bad value with exit code 2 and writes no file`, async () => {
      const out = join(temp.dir, `bad-${command}.tar`);
      const ids = command === "bundle" ? [IDS.claude] : [];
      const r = await withDb(command, ...ids, "--out", out, "--max-bundle-size", "0");
      expect(r.code).toBe(2);
      expect(r.err).toContain("--max-bundle-size must be a positive whole number");
      expect(existsSync(out)).toBe(false);
    });
  }

  test("a small limit refuses the bundle and writes no file", async () => {
    const out = join(temp.dir, "small.tar");
    const r = await withDb("bundle", IDS.claude, "--out", out, "--max-bundle-size", "2048");
    expect(r.code).not.toBe(0);
    expect(existsSync(out)).toBe(false);
    expect(r.err).toContain("--max-bundle-size");
    expect(r.err).toContain("api.max_import_bytes (PERRY_API_MAX_IMPORT_BYTES)");
  });

  test("a large limit in MiB writes the bundle", async () => {
    const out = join(temp.dir, "large.tar");
    const r = await withDb("bundle", IDS.claude, "--out", out, "--max-bundle-size", "1MiB");
    expect(r.code).toBe(0);
    expect(existsSync(out)).toBe(true);
    expect(r.out).not.toContain("Warning: The bundle is ");
  });

  test("the help names the option", async () => {
    const r = await cli("--help");
    expect(r.out).toContain("--max-bundle-size <size>");
  });
});

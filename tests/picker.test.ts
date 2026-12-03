import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { run, type Io } from "../src/cli.ts";
import { maskText, maskValue, newMaskStats } from "../src/convert/mask.ts";
import { parseSelection, pickThreads, type PickGroup } from "../src/picker.ts";
import { CIDS, FAKE_TOKEN, buildChildrenFixture, buildStandardFixture, type FixtureBuilder } from "./fixtures/generate.ts";
import { makeTempDir } from "./support/helpers.ts";
import { validateBundle } from "./support/validate-bundle.ts";

const group = (title: string, ids: string[], blocked: string | null = null): PickGroup => ({
  projectId: title,
  title,
  blockedReason: blocked,
  threads: ids.map((id) => ({ id, title: `Thread ${id}`, updatedAt: "2026-11-01T10:00:00Z", provider: "p", sizeBytes: 10, archived: false, childCount: 0 })),
});
const groups = [group("Alpha", ["a1", "a2", "a3"]), group("Bravo", ["b1"], "the repository has no git remote"), group("Gamma", ["g1", "g2"])];

describe("parseSelection", () => {
  test("numbers, ranges, projects, all and remove", () => {
    expect(parseSelection("1 3", groups)).toMatchObject({ ok: true, add: ["a1", "a3"] });
    expect(parseSelection("1-2,6", groups)).toMatchObject({ ok: true, add: ["a1", "a2", "g2"] });
    expect(parseSelection("p3", groups)).toMatchObject({ ok: true, add: ["g1", "g2"] });
    expect(parseSelection("-2", groups)).toMatchObject({ ok: true, add: [], remove: ["a2"] });
    expect(parseSelection("all", groups)).toMatchObject({ ok: true, add: ["a1", "a2", "a3", "g1", "g2"] });
  });

  test("a project that cannot be imported is skipped with a note", () => {
    const r = parseSelection("4", groups);
    expect(r).toMatchObject({ ok: true, add: [] });
    expect((r as any).notes[0]).toContain("no git remote");
  });

  test("bad input gives a message", () => {
    expect(parseSelection("99", groups)).toMatchObject({ ok: false });
    expect(parseSelection("p9", groups)).toMatchObject({ ok: false });
    expect(parseSelection("5-2", groups)).toMatchObject({ ok: false });
    expect(parseSelection("what", groups)).toMatchObject({ ok: false });
    expect(parseSelection("", groups)).toMatchObject({ ok: true, command: "done" });
    expect(parseSelection("q", groups)).toMatchObject({ ok: true, command: "quit" });
  });
});

describe("pickThreads", () => {
  const scripted = (lines: (string | null)[]) => {
    const out: string[] = [];
    return { out, io: { out: (t: string) => void out.push(t), ask: async () => (lines.length ? lines.shift()! : null) } };
  };

  test("returns the selected ids in the order of the list", async () => {
    const s = scripted(["3", "1", "p3", "-5", "done"]);
    expect(await pickThreads(groups, s.io)).toEqual(["a1", "a3", "g2"]);
  });

  test("done with nothing selected asks again, and quit gives null", async () => {
    const s = scripted(["done", "q"]);
    expect(await pickThreads(groups, s.io)).toBeNull();
    expect(s.out.join("")).toContain("Nothing is selected");
  });

  test("the end of the input gives null", async () => {
    expect(await pickThreads(groups, scripted([]).io)).toBeNull();
  });
});

describe("the picker in the commands", () => {
  const temp = makeTempDir();
  let fixture: FixtureBuilder;
  let children: FixtureBuilder;
  beforeAll(() => {
    fixture = buildStandardFixture(join(temp.dir, "std"));
    fixture.close();
    children = buildChildrenFixture(join(temp.dir, "kids"));
    children.close();
  });
  afterAll(() => temp.cleanup());

  async function cli(argv: string[], extra: Partial<Io> = {}) {
    let out = "";
    let err = "";
    const code = await run(argv, { out: (t) => (out += t), err: (t) => (err += t), ...extra });
    return { code, out, err };
  }
  const terminal = (answers: string[]) => {
    const asked: string[] = [];
    return { asked, io: { interactive: true, ask: async (p: string) => (asked.push(p), answers.length ? answers.shift()! : null) } };
  };

  test("with no thread id and no terminal the command refuses and says what to do", async () => {
    const r = await cli(["bundle", "--out", join(temp.dir, "x.tar"), "--db", fixture.dataDir]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("thread id");
  });

  test("the picker groups by project, hides archived threads and builds one bundle", async () => {
    const t = terminal(["p1", "done"]);
    const out = join(temp.dir, "picked.tar");
    const r = await cli(["bundle", "--out", out, "--db", fixture.dataDir], t.io);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Alpha (2 threads)");
    expect(r.out).toContain("Bravo (1 threads) [cannot import");
    expect(r.out).not.toContain("Old work"); // the archived thread is hidden
    expect(r.out).toContain("(+2 children)"); // the root with a delegate and a fork
    const bytes = readFileSync(out);
    const report = validateBundle(bytes);
    expect(report.errors).toEqual([]);
    expect(r.out).toContain("thread(s)");
  });

  test("--archived shows archived threads in the picker", async () => {
    const t = terminal(["q"]);
    const r = await cli(["pick", "--out", join(temp.dir, "y.tar"), "--db", fixture.dataDir, "--archived"], t.io);
    expect(r.out).toContain("Old work");
    expect(r.out).toContain("[archived]");
    expect(r.code).toBe(1);
  });

  test("quit writes no bundle", async () => {
    const t = terminal(["quit"]);
    const out = join(temp.dir, "none.tar");
    const r = await cli(["pick", "--out", out, "--db", fixture.dataDir], t.io);
    expect(r.code).toBe(1);
    expect(r.out).toContain("Nothing selected");
    expect(await Bun.file(out).exists()).toBe(false);
  });

  test("the non-interactive path takes ids and adds the children", async () => {
    const out = join(temp.dir, "ids.tar");
    const r = await cli(["bundle", CIDS.root, "--out", out, "--db", children.dataDir]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Wrote .*: \d+ thread\(s\)/);
    expect(validateBundle(readFileSync(out)).errors).toEqual([]);
    const withoutChildren = join(temp.dir, "ids2.tar");
    const r2 = await cli(["bundle", CIDS.root, "--no-children", "--out", withoutChildren, "--db", children.dataDir]);
    expect(r2.out).toContain("1 thread(s)");
  });

  test("a child id is refused with the root named", async () => {
    const r = await cli(["bundle", CIDS.delegate, "--out", join(temp.dir, "c.tar"), "--db", children.dataDir]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`Select its root thread ${CIDS.root}`);
  });

  test("--mask masks the token, and the help and the output say that masking is not reliable", async () => {
    const out = join(temp.dir, "masked.tar");
    const r = await cli(["bundle", CIDS.root, "--mask", "--out", out, "--db", children.dataDir]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("not reliable");
    expect(r.out).toContain("github-token");
    expect(readFileSync(out).includes(Buffer.from(FAKE_TOKEN))).toBe(false);
    expect(validateBundle(readFileSync(out)).errors).toEqual([]);
    const help = await cli(["--help"]);
    expect(help.out).toContain("MASKING IS NOT RELIABLE");
  });
});

describe("mask", () => {
  const cases: [string, string, string][] = [
    ["github-token", `x ${FAKE_TOKEN} y`, "x [MASKED:github-token] y"],
    ["aws-access-key", "key AKIAABCDEFGHIJKLMNOP end", "key [MASKED:aws-access-key] end"],
    ["api-key", "use sk-" + "a1B2c3D4e5F6g7H8i9J0k1 now", "use [MASKED:api-key] now"],
    ["private-key", "-----BEGIN RSA PRIVATE KEY-----\nabc\ndef\n-----END RSA PRIVATE KEY-----\nafter", "[MASKED:private-key]\nafter"],
    ["bearer-token", "Authorization: Bearer abcdefghijklmnop1234", "Authorization: Bearer [MASKED:bearer-token]"],
    ["url-password", "git clone https://user:hunter2hunter2@example.test/x.git", "git clone https://user:[MASKED:url-password]@example.test/x.git"],
    ["assigned-secret", "API_KEY=abcdef123456\nDB_PASSWORD: 'longpassword1'", "API_KEY=[MASKED:assigned-secret]\nDB_PASSWORD: '[MASKED:assigned-secret]'"],
    ["jwt", "t eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk end", "t [MASKED:jwt] end"],
  ];
  for (const [kind, input, expected] of cases) {
    test(`masks ${kind}`, () => {
      const stats = newMaskStats();
      expect(maskText(input, stats)).toBe(expected);
      expect(stats.counts.get(kind)).toBeGreaterThan(0);
    });
  }

  test("plain text and short values stay", () => {
    const text = "The token budget is fine. Set password to something later. key=1234";
    expect(maskText(text)).toBe(text);
  });

  test("a reference to an attachment stays, even when its name looks like a secret", () => {
    const ref = `<perry-import://attachments/t-k/1_x-${FAKE_TOKEN}.txt>`;
    const out = maskText(`token: ${ref}\n${FAKE_TOKEN}`);
    expect(out).toContain(ref);
    expect(out.endsWith("[MASKED:github-token]")).toBe(true);
  });

  test("masking twice gives the same text", () => {
    const once = maskText(`a ${FAKE_TOKEN} API_KEY=abcdef123456`);
    expect(maskText(once)).toBe(once);
  });

  test("ids, types and image data stay, and text and tool arguments are masked", () => {
    const entry = {
      type: "message", id: "abcdef01", parentId: null, timestamp: "2026-11-01T10:00:00.000Z",
      message: {
        role: "assistant", provider: "t3-claude", model: "m",
        content: [
          { type: "toolCall", id: "toolu_AKIAABCDEFGHIJKLMNOP", name: "bash", arguments: { command: `echo ${FAKE_TOKEN}` } },
          { type: "image", data: "AKIAABCDEFGHIJKLMNOP", mimeType: "image/png" },
          { type: "text", text: `see ${FAKE_TOKEN}` },
        ],
      },
    };
    const m: any = maskValue(entry);
    expect(m.id).toBe("abcdef01");
    expect(m.message.content[0].id).toBe("toolu_AKIAABCDEFGHIJKLMNOP");
    expect(m.message.content[0].arguments.command).toBe("echo [MASKED:github-token]");
    expect(m.message.content[1].data).toBe("AKIAABCDEFGHIJKLMNOP");
    expect(m.message.content[2].text).toBe("see [MASKED:github-token]");
    expect(entry.message.content[2]).toEqual({ type: "text", text: `see ${FAKE_TOKEN}` }); // the input is not changed
  });
});

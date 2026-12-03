import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CIDS, FAKE_TOKEN, buildChildrenFixture, type FixtureBuilder } from "./fixtures/generate.ts";
import { bundleFrom, makeTempDir } from "./support/helpers.ts";
import { newMaskStats } from "../src/convert/mask.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeTarFile } from "../src/bundle/tar.ts";
import { validateBundle } from "./support/validate-bundle.ts";
import { planTree, flattenedTitle } from "../src/bundle/tree.ts";

const temp = makeTempDir();
let fixture: FixtureBuilder;
beforeAll(() => {
  fixture = buildChildrenFixture(temp.dir);
  fixture.close();
});
afterAll(() => temp.cleanup());

const build = (options = {}) => bundleFrom(fixture.dbPath, temp.dir, [CIDS.root], { children: true, ...options });
const thread = (b: ReturnType<typeof build>, id: string) => b.manifest.threads.find((t: any) => t.source_id === id);
const toolCalls = (entries: any[], name: string) =>
  entries.flatMap((e) => (e.type === "message" && e.message.role === "assistant" ? e.message.content : [])).filter((c: any) => c.type === "toolCall" && c.name === name);

describe("children in the bundle", () => {
  test("the bundle passes the schema and the Perry rules", () => {
    const b = build();
    expect(b.report.errors).toEqual([]);
    expect(b.report.warnings).toEqual([]);
    expect(b.manifest.counts.threads).toBe(b.manifest.threads.length);
  });

  test("each kind has the fields that the format needs", () => {
    const b = build();
    const root = thread(b, CIDS.root);
    expect(root).toMatchObject({ kind: "root", parent_key: null, parent_tool_call_id: null, fork_entry_id: null });

    const delegate = thread(b, CIDS.delegate);
    expect(delegate).toMatchObject({ kind: "delegate", parent_key: root.key, fork_entry_id: null, title: "Delegate one" });
    // The call is in the file of the parent, and it is the call of the T3 subagent item.
    const rootCalls = toolCalls(b.sessions.get(CIDS.root)!, "delegate").map((c: any) => c.id);
    expect(rootCalls).toContain(delegate.parent_tool_call_id);

    const fork = thread(b, CIDS.fork);
    expect(fork).toMatchObject({ kind: "fork", parent_key: root.key, parent_tool_call_id: null });
    expect(fork.fork_entry_id).toMatch(/^[0-9a-f]{8}$/);
    const side = thread(b, CIDS.side);
    expect(side).toMatchObject({ kind: "side_chat", parent_key: root.key, parent_tool_call_id: null });
    expect(side.fork_entry_id).toMatch(/^[0-9a-f]{8}$/);
    expect(thread(b, CIDS.archived)).toMatchObject({ kind: "delegate", archived: true, parent_key: root.key });
  });

  test("a fork that has only forkedFrom is still a child of its parent", () => {
    const b = build();
    expect(thread(b, CIDS.forkNoLineage)).toMatchObject({ kind: "fork", parent_key: thread(b, CIDS.root).key });
  });

  test("a fork of a fork has the fork as its parent", () => {
    const b = build();
    expect(thread(b, CIDS.forkOfFork)).toMatchObject({ kind: "fork", parent_key: thread(b, CIDS.fork).key });
  });

  test("a fork copies the lines of its parent byte for byte up to the fork entry", () => {
    const b = build();
    for (const [childId, parentId] of [[CIDS.fork, CIDS.root], [CIDS.side, CIDS.root], [CIDS.forkOfFork, CIDS.fork]] as [string, string][]) {
      const child = thread(b, childId);
      const parentFile = new TextDecoder().decode(b.files.get(thread(b, parentId).file)!).split("\n");
      const childFile = new TextDecoder().decode(b.files.get(child.file)!).split("\n");
      const at = parentFile.findIndex((l) => l.includes(`"id":"${child.fork_entry_id}"`) && l.startsWith("{\"type\":"));
      expect(at).toBeGreaterThan(0);
      expect(childFile.slice(1, at + 1)).toEqual(parentFile.slice(1, at + 1));
      // The header is the own header of the child, and the child has its own entries after the copy.
      expect(childFile[0]).not.toBe(parentFile[0]);
      expect(childFile.length).toBeGreaterThan(at + 2);
    }
  });

  test("the fork point follows the run of T3: a fork at the first run has no later message of the parent", () => {
    const b = build();
    const fork = JSON.stringify(b.sessions.get(CIDS.fork));
    expect(fork).toContain("Start the work");
    expect(fork).not.toContain("Second answer");
    const side = JSON.stringify(b.sessions.get(CIDS.side));
    expect(side).toContain("Second answer");
    expect(side).not.toContain("Third answer");
  });

  test("a child of a delegate, a child of a deleted thread and a thread with no call become delegates of the root", () => {
    const b = build();
    const root = thread(b, CIDS.root);
    for (const id of [CIDS.nested, CIDS.sideOfDelegate, CIDS.deletedChild, CIDS.missingCall]) {
      const t = thread(b, id);
      expect(t).toMatchObject({ kind: "delegate", parent_key: root.key, fork_entry_id: null });
      const links = toolCalls(b.sessions.get(CIDS.root)!, "delegate").filter((c: any) => c.id === t.parent_tool_call_id);
      expect(links).toHaveLength(1);
    }
    // The old parent is in the title.
    expect(thread(b, CIDS.nested).title).toBe("Nested thread (T3 parent: Delegate one)");
    expect(thread(b, CIDS.sideOfDelegate).title).toContain("T3 parent: Delegate one");
    expect(thread(b, CIDS.deletedChild).title).toContain("T3 parent: Deleted delegate");
    // Each call id is used once.
    const ids = b.manifest.threads.filter((t: any) => t.parent_tool_call_id).map((t: any) => `${t.parent_key}/${t.parent_tool_call_id}`);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("a deleted child and a child of another project are not in the bundle", () => {
    const b = build();
    const sources = b.manifest.threads.map((t: any) => t.source_id);
    expect(sources).not.toContain(CIDS.deleted);
    expect(sources).not.toContain(CIDS.elsewhere);
    expect(b.warnings.some((w) => w.includes("Deleted delegate") && w.includes("deleted in T3"))).toBe(true);
    expect(b.warnings.some((w) => w.includes("another project"))).toBe(true);
  });

  test("a fork with no usable run starts after the last message of its parent, with a warning", () => {
    const b = build();
    const t = thread(b, CIDS.noRun);
    expect(t).toMatchObject({ kind: "fork", parent_key: thread(b, CIDS.fork).key });
    expect(b.warnings.some((w) => w.includes("no usable run") || w.includes("does not name a usable run"))).toBe(true);
    expect(JSON.stringify(b.sessions.get(CIDS.noRun))).toContain("Another way works");
  });

  const refsOf = (entries: any[]): string[] =>
    JSON.stringify(entries).match(/<perry-import:\/\/attachments\/[^<>\s"\\]+>/g) ?? [];
  const attachmentPaths = (b: ReturnType<typeof build>) => [...b.files.keys()].filter((p) => p.startsWith("attachments/"));

  test("an attachment in the copied part is a reference to the parent, and the file is in the bundle one time", () => {
    const b = build();
    const root = thread(b, CIDS.root);
    const paths = attachmentPaths(b);
    // The copied attachment of the root, the later one of the root, and the two of the fork. No file is twice.
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths.filter((p) => p.startsWith(`attachments/${root.key}/`))).toHaveLength(2);
    expect(paths.filter((p) => p.endsWith("_early.txt"))).toHaveLength(1);
    const early = paths.find((p) => p.endsWith("_early.txt"))!;
    const ref = `<perry-import://${early}>`;
    // The fork and the side chat copy the line with the reference to the root, byte for byte.
    expect(refsOf(b.sessions.get(CIDS.root)!)).toContain(ref);
    for (const id of [CIDS.fork, CIDS.side, CIDS.forkNoLineage, CIDS.forkOfFork]) {
      expect(refsOf(b.sessions.get(id)!)).toContain(ref);
    }
    expect(JSON.stringify([...b.sessions.values()])).not.toContain("attachment not included");
    expect(b.warnings.some((w) => w.includes("text notes, because a fork"))).toBe(false);
    expect(b.report.errors).toEqual([]);
  });

  test("a fork of a fork keeps the reference to the thread whose line the fork copied", () => {
    const b = build();
    const fork = thread(b, CIDS.fork);
    const copied = attachmentPaths(b).find((p) => p.endsWith("_fork.txt"))!;
    expect(copied.startsWith(`attachments/${fork.key}/`)).toBe(true);
    const ref = `<perry-import://${copied}>`;
    expect(refsOf(b.sessions.get(CIDS.fork)!)).toContain(ref);
    expect(refsOf(b.sessions.get(CIDS.forkOfFork)!)).toContain(ref);
    // The file is only under the fork, not under the fork of the fork.
    expect(attachmentPaths(b).some((p) => p.startsWith(`attachments/${thread(b, CIDS.forkOfFork).key}/`))).toBe(false);
  });

  test("a reference after the copied part names only the own thread", () => {
    const b = build();
    const root = thread(b, CIDS.root);
    const fork = thread(b, CIDS.fork);
    const late = attachmentPaths(b).find((p) => p.endsWith("_late.txt"))!;
    expect(late.startsWith(`attachments/${root.key}/`)).toBe(true);
    // The side chat copies up to the second run of the root. The third run is only in the root.
    expect(refsOf(b.sessions.get(CIDS.side)!)).not.toContain(`<perry-import://${late}>`);
    expect(refsOf(b.sessions.get(CIDS.root)!)).toContain(`<perry-import://${late}>`);
    // The later message of the fork is after the part that the fork of the fork copies.
    const later = attachmentPaths(b).find((p) => p.endsWith("_fork_later.txt"))!;
    expect(later.startsWith(`attachments/${fork.key}/`)).toBe(true);
    expect(refsOf(b.sessions.get(CIDS.fork)!)).toContain(`<perry-import://${later}>`);
    expect(refsOf(b.sessions.get(CIDS.forkOfFork)!)).not.toContain(`<perry-import://${later}>`);
    // The fork with no usable run copies all of the fork, so it has the later reference as a copy.
    expect(refsOf(b.sessions.get(CIDS.noRun)!)).toContain(`<perry-import://${later}>`);
  });

  test("the validator refuses a foreign key in the own part of a child", () => {
    const b = build();
    const root = thread(b, CIDS.root);
    const child = thread(b, CIDS.forkOfFork);
    const early = attachmentPaths(b).find((p) => p.endsWith("_early.txt"))!;
    const bad = new TextDecoder().decode(b.files.get(child.file)!).replace(
      '"content":"And a third way."',
      `"content":"And a third way. <perry-import://${early}>"`,
    );
    expect(bad.includes("And a third way. <perry-import://")).toBe(true);
    expect(early.startsWith(`attachments/${root.key}/`)).toBe(true);
    const files = new Map(b.files);
    files.set(child.file, new TextEncoder().encode(bad));
    const out = join(temp.dir, "bad-ref.tar");
    writeTarFile(out, [...files].map(([path, data]) => ({ path, data })));
    const report = validateBundle(readFileSync(out));
    expect(report.errors.some((e: any) => e.code === "invalid_attachment_ref")).toBe(true);
  });

  test("the bundle is the same when it is made again", () => {
    const a = build();
    const b = build();
    expect([...a.files.keys()]).toEqual([...b.files.keys()]);
    for (const [path, data] of a.files) {
      if (path !== "manifest.json") expect(Buffer.from(data).equals(Buffer.from(b.files.get(path)!))).toBe(true);
    }
  });

  test("--no-children writes the root only", () => {
    const b = build({ children: false });
    expect(b.manifest.threads.map((t: any) => t.source_id)).toEqual([CIDS.root]);
    expect(b.report.errors).toEqual([]);
  });
});

describe("the mask step in a bundle", () => {
  test("the token is in the bundle without the mask and not in the bundle with the mask", () => {
    const plain = build();
    expect(JSON.stringify([...plain.sessions.values()])).toContain(FAKE_TOKEN);
    const stats = newMaskStats();
    const masked = build({ mask: stats });
    expect(masked.report.errors).toEqual([]);
    for (const [path, data] of masked.files) expect(new TextDecoder().decode(data)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(masked.sessions.get(CIDS.fork))).toContain("[MASKED:github-token]");
    expect(stats.counts.get("github-token")).toBeGreaterThan(0);
  });
});

describe("the tree plan", () => {
  test("the title of a flattened thread names the old parent and fits the limit", () => {
    expect(flattenedTitle("Child", "Parent")).toBe("Child (T3 parent: Parent)");
    expect(Array.from(flattenedTitle("c".repeat(2000), "p".repeat(500))).length).toBeLessThanOrEqual(1024);
  });

  test("a cycle in the data does not loop", () => {
    const base = { projectId: "p", provider: "x", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", archived: false, deleted: false, branch: null, worktreePath: null, model: null, itemCount: 0, sizeBytes: 0, forkRunId: null, forkThreadId: null, sideChat: false };
    const root = { ...base, id: "r", title: "R", isRoot: true, parentId: null, relationship: null } as any;
    const a = { ...base, id: "a", title: "A", isRoot: false, parentId: "b", relationship: "subagent" } as any;
    const b = { ...base, id: "b", title: "B", isRoot: false, parentId: "a", relationship: "subagent" } as any;
    const plan = planTree([root], [root, a, b], true);
    expect(plan.threads.map((t) => t.thread.id)).toEqual(["r"]);
  });
});

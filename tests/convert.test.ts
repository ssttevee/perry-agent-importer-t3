import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { capText, makeKey, neutralizeRefs } from "../src/convert/util.ts";
import { extractOutput } from "../src/convert/session.ts";
import {
  buildStandardFixture, FixtureBuilder, IDS, TINY_PNG_BASE64,
} from "./fixtures/generate.ts";
import { bundleFrom, makeTempDir } from "./support/helpers.ts";

const temp = makeTempDir();
let fixture: FixtureBuilder;
beforeAll(() => {
  fixture = buildStandardFixture(temp.dir);
  fixture.close();
});
afterAll(() => temp.cleanup());

const messages = (entries: any[]) => entries.filter((e) => e.type === "message").map((e) => e.message);
const calls = (entries: any[]) =>
  messages(entries)
    .filter((m) => m.role === "assistant")
    .flatMap((m) => m.content.filter((b: any) => b.type === "toolCall"));
const resultOf = (entries: any[], id: string) =>
  messages(entries).find((m) => m.role === "toolResult" && m.toolCallId === id);

describe("a Claude thread", () => {
  const get = () => bundleFrom(fixture.dbPath, temp.dir, [IDS.claude]);

  test("the file starts with the title and the start note", () => {
    const entries = get().sessions.get(IDS.claude)!;
    expect(entries[0]).toMatchObject({ type: "session", version: 3, id: "t3-t-thread-claude", cwd: "/" });
    expect(entries[1]).toMatchObject({ type: "session_info", name: "Fix the widget", parentId: null });
    expect(entries[2]).toMatchObject({ type: "custom_message", display: true, customType: "t3-import" });
    expect(entries[2].content).toContain("T3 Code");
  });

  test("hidden and active runs are dropped", () => {
    const text = JSON.stringify(get().sessions.get(IDS.claude));
    expect(text).not.toContain("rolled back");
    expect(text).not.toContain("Still running");
    expect(text).not.toContain("echo hidden");
  });

  test("T3 internal items are dropped, and a handoff is a custom message", () => {
    const entries = get().sessions.get(IDS.claude)!;
    const text = JSON.stringify(entries);
    expect(text).not.toContain("internal");
    expect(entries.find((e) => e.customType === "t3-handoff")?.content).toContain("widget was found");
  });

  test("tool names: shell, read, edit and write use the pi names", () => {
    const names = calls(get().sessions.get(IDS.claude)!).map((c) => c.name);
    expect(names).toEqual([
      "read", "bash", "bash", "bash", "edit", "write", "apply_patch",
      "mcp__tools__screenshot", "mcp__tools__structured", "mcp__tools__object",
      "web_search", "file_search", "delegate", "ask_user",
    ]);
  });

  test("every tool call has one result with the same id, and the ids are unique", () => {
    const entries = get().sessions.get(IDS.claude)!;
    const all = calls(entries);
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length);
    for (const call of all) expect(resultOf(entries, call.id)?.toolName).toBe(call.name);
  });

  test("the arguments of the file tools", () => {
    const all = calls(get().sessions.get(IDS.claude)!);
    expect(all.find((c) => c.name === "read")?.arguments).toEqual({ path: "/synthetic/widget.ts" });
    expect(all.find((c) => c.name === "edit")?.arguments).toEqual({ path: "src/widget.ts", oldText: "widget = 1", newText: "widget = 2" });
    expect(all.find((c) => c.name === "write")?.arguments).toEqual({ path: "src/new.ts", content: "export {};\n" });
    expect(all.find((c) => c.name === "apply_patch")?.arguments).toEqual({ files: ["src/a.ts", "src/b.ts"], diff: "@@ patch @@" });
    expect(all.find((c) => c.name === "delegate")?.arguments).toEqual({ task: "Check the tests.", title: "Checker" });
  });

  test("an error result for a failed command or a non-zero exit code", () => {
    const entries = get().sessions.get(IDS.claude)!;
    const bash = calls(entries).filter((c) => c.name === "bash");
    expect(bash.map((c) => resultOf(entries, c.id).isError)).toEqual([false, true, true]);
    expect(resultOf(entries, bash[1].id).content).toEqual([{ type: "text", text: "(no output)" }]);
  });

  test("tool results: text, structured content, an image and a tool reference", () => {
    const entries = get().sessions.get(IDS.claude)!;
    const byName = (n: string) => resultOf(entries, calls(entries).find((c) => c.name === n)!.id);
    expect(byName("mcp__tools__structured").content).toEqual([{ type: "text", text: "plain text" }]);
    expect(byName("mcp__tools__object").content).toEqual([{ type: "text", text: '{"ok":true}' }]);
    const shot = byName("mcp__tools__screenshot").content;
    expect(shot[0].text).toContain("[tool reference: other_tool]");
    expect(shot[1]).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
    expect(byName("delegate").content[0].text).toBe("The tests pass.");
    expect(byName("ask_user").content[0].text).toBe("Which one?: The first");
  });

  test("an assistant message uses a foreign provider, a complete usage and a stop reason", () => {
    const assistant = messages(get().sessions.get(IDS.claude)!).filter((m) => m.role === "assistant");
    for (const m of assistant) {
      expect(m.api).toBe("t3-import");
      expect(m.provider).toBe("t3-claudeAgent");
      expect(m.model).toBe("synthetic-claude-1");
      expect(m.usage.cost.total).toBe(0);
      expect(["stop", "toolUse"]).toContain(m.stopReason);
    }
    expect(assistant[0].content.map((b: any) => b.type)).toEqual(["thinking", "text", "toolCall"]);
    expect(assistant[0].stopReason).toBe("toolUse");
  });

  test("the user message: an image block, a file reference, notes for the missing and the big file", () => {
    const b = get();
    const user = messages(b.sessions.get(IDS.claude)!).find((m) => m.role === "user")!;
    const text = user.content.find((x: any) => x.type === "text").text as string;
    const images = user.content.filter((x: any) => x.type === "image");
    expect(images).toEqual([{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }]);
    expect(text).toContain("<perry-import://attachments/t-thread-claude/1_notes_1_.txt>");
    expect(text).toContain("[attachment not available: gone.png]");
    expect(text).toContain("[image omitted: huge.png");
    expect(text).toContain("[context: terminal terminal output]");
    expect(new TextDecoder().decode(b.files.get("attachments/t-thread-claude/1_notes_1_.txt")!)).toBe("notes for the test\n");
    expect(b.manifest.warnings.join("\n")).toContain("1 attachment file(s) were not available");
    expect(b.manifest.warnings.join("\n")).toContain("1 file(s) or image(s) were too large");
  });

  test("a text that looks like a reference is made harmless", () => {
    const text = JSON.stringify(get().sessions.get(IDS.claude));
    expect(text).toContain("<perry-import: //attachments/other/x.txt>");
    expect(text).not.toContain("<perry-import://attachments/other");
  });

  test("the unanswered question is dropped", () => {
    const names = calls(get().sessions.get(IDS.claude)!).filter((c) => c.name === "ask_user");
    expect(names).toHaveLength(1);
  });
});

describe("other providers", () => {
  test("a Codex thread: the diff of a change and a web search", () => {
    const entries = bundleFrom(fixture.dbPath, temp.dir, [IDS.codex]).sessions.get(IDS.codex)!;
    const all = calls(entries);
    expect(all.map((c) => c.name)).toEqual(["bash", "apply_patch", "web_search"]);
    expect(all[1].arguments).toEqual({ files: ["parser.ts"], diff: "+export {};" });
    expect(messages(entries).find((m) => m.role === "assistant")!.provider).toBe("t3-codex");
  });

  test("an opencode thread whose items have no run", () => {
    const entries = bundleFrom(fixture.dbPath, temp.dir, [IDS.opencode]).sessions.get(IDS.opencode)!;
    expect(messages(entries).map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(messages(entries)[1].provider).toBe("t3-opencode");
    expect(messages(entries)[1].model).toBe("synthetic-oc-1");
  });

  test("a thread with no items is valid", () => {
    const b = bundleFrom(fixture.dbPath, temp.dir, [IDS.empty]);
    expect(b.report.errors).toEqual([]);
    expect(b.sessions.get(IDS.empty)!.map((e) => e.type)).toEqual(["session", "session_info", "custom_message"]);
  });
});

describe("long threads", () => {
  test("a thread over the threshold gets a digest at the end", () => {
    const b = bundleFrom(fixture.dbPath, temp.dir, [IDS.long], { contextWindow: 8000 });
    expect(b.report.errors).toEqual([]);
    const entries = b.sessions.get(IDS.long)!;
    const last = entries[entries.length - 1];
    expect(last.type).toBe("compaction");
    const keptIndex = entries.findIndex((e) => e.id === last.firstKeptEntryId);
    expect(keptIndex).toBeGreaterThan(2);
    expect(keptIndex).toBeLessThan(entries.length - 1);
    expect(["user", "assistant"]).toContain(entries[keptIndex].message.role); // never a tool result
    expect(last.tokensBefore).toBeGreaterThan(8000 * 0.6);
    expect(last.summary).toContain("First user message:");
    expect(last.summary).toContain("Question 1:");
    expect(last.summary).toContain("src/file10.ts");
    expect(last.summary).toContain("The full history is above");
    expect(b.manifest.warnings.join("\n")).toContain("is long");
  });

  test("the kept history fits in the share of the window", () => {
    const entries = bundleFrom(fixture.dbPath, temp.dir, [IDS.long], { contextWindow: 8000 }).sessions.get(IDS.long)!;
    const last = entries[entries.length - 1];
    const from = entries.findIndex((e) => e.id === last.firstKeptEntryId);
    const chars = entries.slice(from, -1).reduce((n, e) => n + JSON.stringify(e.message?.content ?? "").length, 0);
    expect(chars / 4).toBeLessThanOrEqual(8000 * 0.25 + 50);
  });

  test("a thread under the threshold gets no digest", () => {
    const entries = bundleFrom(fixture.dbPath, temp.dir, [IDS.long]).sessions.get(IDS.long)!;
    expect(entries.some((e) => e.type === "compaction")).toBe(false);
  });

  test("the digest stays small for a thread with many messages", () => {
    const root = makeTempDir();
    try {
      const f = new FixtureBuilder(root.dir);
      f.addProject({ id: "p", title: "P", remote: "https://example.test/o/p.git" });
      f.addThread({ id: "many", projectId: "p", title: "Many" });
      f.addRun("many", { id: "r" });
      for (let i = 0; i < 400; i++) {
        f.addItem("many", { type: "user_message", runId: "r", payload: { text: `Message ${i} ${"x".repeat(1000)}` } });
        f.addItem("many", { type: "assistant_message", runId: "r", payload: { text: "ok" } });
      }
      f.close();
      const entries = bundleFrom(f.dbPath, root.dir, ["many"], { contextWindow: 4000 }).sessions.get("many")!;
      const last = entries[entries.length - 1];
      expect(last.type).toBe("compaction");
      expect(last.summary.length).toBeLessThan(30_000);
      expect(last.summary).toContain("messages are not listed");
    } finally {
      root.cleanup();
    }
  });

  test("a thread with one user message gets no digest, as nothing is before the kept part", () => {
    const root = makeTempDir();
    try {
      const f = new FixtureBuilder(root.dir);
      f.addProject({ id: "p", title: "P", remote: "https://example.test/o/p.git" });
      f.addThread({ id: "one", projectId: "p", title: "One" });
      f.addItem("one", { type: "user_message", payload: { text: "x".repeat(40_000) } });
      f.close();
      const entries = bundleFrom(f.dbPath, root.dir, ["one"], { contextWindow: 4000 }).sessions.get("one")!;
      expect(entries.some((e) => e.type === "compaction")).toBe(false);
    } finally {
      root.cleanup();
    }
  });
});

describe("limits", () => {
  test("a big tool result and a big argument are cut to 50 KB, with a note and a warning", () => {
    const root = makeTempDir();
    try {
      const f = new FixtureBuilder(root.dir);
      f.addProject({ id: "p", title: "P", remote: "https://example.test/o/p.git" });
      f.addThread({ id: "big", projectId: "p", title: "Big" });
      f.addRun("big", { id: "r" });
      f.addItem("big", { type: "command_execution", runId: "r", payload: { input: "cat big", output: "é".repeat(100_000), exitCode: 0 } });
      f.addItem("big", { type: "file_change", runId: "r", payload: { fileName: "a.txt", newStr: "z".repeat(100_000) } });
      f.close();
      const b = bundleFrom(f.dbPath, root.dir, ["big"]);
      expect(b.report.errors).toEqual([]);
      const entries = b.sessions.get("big")!;
      const result = messages(entries).find((m) => m.role === "toolResult")!;
      expect(result.content[0].text).toContain("output cut by the import");
      expect(new TextEncoder().encode(result.content[0].text).length).toBeLessThan(51 * 1024);
      const write = calls(entries).find((c) => c.name === "write")!;
      expect(write.arguments.content).toContain("output cut by the import");
      expect(b.manifest.warnings.join("\n")).toContain("2 long text(s) or tool result(s) were cut");
    } finally {
      root.cleanup();
    }
  });

  test("a big tool image becomes a text note", () => {
    const root = makeTempDir();
    try {
      const f = new FixtureBuilder(root.dir);
      f.addProject({ id: "p", title: "P", remote: "https://example.test/o/p.git" });
      f.addThread({ id: "img", projectId: "p", title: "Img" });
      const data = Buffer.alloc(2 * 1024 * 1024, 7).toString("base64");
      f.addItem("img", {
        type: "dynamic_tool",
        payload: { toolName: "shot", input: {}, output: [{ type: "image", source: { data, media_type: "image/png" } }] },
      });
      f.close();
      const b = bundleFrom(f.dbPath, root.dir, ["img"]);
      expect(b.report.errors).toEqual([]);
      const result = messages(b.sessions.get("img")!).find((m) => m.role === "toolResult")!;
      expect(result.content[0].text).toContain("image omitted");
      expect(b.manifest.warnings.join("\n")).toContain("tool image(s)");
    } finally {
      root.cleanup();
    }
  });

  test("two attachments with the same name get different names", () => {
    const root = makeTempDir();
    try {
      const f = new FixtureBuilder(root.dir);
      f.addProject({ id: "p", title: "P", remote: "https://example.test/o/p.git" });
      f.addThread({ id: "att", projectId: "p", title: "Att" });
      f.addAttachment("a1", "one", ".txt").addAttachment("a2", "two", ".txt");
      f.addItem("att", {
        type: "user_message",
        payload: {
          text: "files",
          attachments: [
            { type: "file", id: "a1", name: "../../etc/passwd.txt", mimeType: "text/plain", sizeBytes: 3 },
            { type: "file", id: "a2", name: "../../etc/passwd.txt", mimeType: "text/plain", sizeBytes: 3 },
          ],
        },
      });
      f.close();
      const b = bundleFrom(f.dbPath, root.dir, ["att"]);
      expect(b.report.errors).toEqual([]);
      expect(b.manifest.counts.attachments).toBe(2);
      for (const path of b.files.keys()) expect(path).not.toContain("..");
    } finally {
      root.cleanup();
    }
  });
});

describe("attachment names", () => {
  test("a very long name with non-ASCII characters gives a name that fits in the tar header", () => {
    const root = makeTempDir();
    try {
      const f = new FixtureBuilder(root.dir);
      f.addProject({ id: "p", title: "P", remote: "https://example.test/o/p.git" });
      f.addThread({ id: "t".repeat(90), projectId: "p", title: "Long" });
      f.addAttachment("a1", "one", ".txt");
      f.addItem("t".repeat(90), {
        type: "user_message",
        payload: {
          text: "file",
          attachments: [{ type: "file", id: "a1", name: `${"é".repeat(300)}.${"x".repeat(40)}`, mimeType: "text/plain", sizeBytes: 3 }],
        },
      });
      f.close();
      const b = bundleFrom(f.dbPath, root.dir, ["t".repeat(90)]);
      expect(b.report.errors).toEqual([]);
      const name = [...b.files.keys()].find((p) => p.startsWith("attachments/"))!.split("/")[2]!;
      expect(name.length).toBeLessThanOrEqual(100);
      expect(name).toMatch(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
    } finally {
      root.cleanup();
    }
  });
});

describe("helpers", () => {
  test("capText cuts at a character border and counts the removed bytes", () => {
    const capped = capText("é".repeat(10), 5);
    expect(capped.cut).toBe(true);
    expect(capped.text.startsWith("éé\n[output cut by the import: 16 bytes removed]")).toBe(true);
    expect(capText("abc", 5)).toEqual({ text: "abc", cut: false });
  });

  test("makeKey gives valid and unique keys", () => {
    const taken = new Set<string>();
    const a = makeKey("t", "Ab/Cd 12", taken);
    const b = makeKey("t", "ab-cd-12", taken);
    expect(a).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
    expect(b).not.toBe(a);
    expect(makeKey("t", "x".repeat(200), taken).length).toBeLessThanOrEqual(64);
    expect(makeKey("t", "---", taken)).toMatch(/^t-[0-9a-f]+$/);
  });

  test("neutralizeRefs changes only the reference form", () => {
    expect(neutralizeRefs("a <perry-import://attachments/k/n> b")).not.toContain("perry-import://");
    expect(neutralizeRefs("plain")).toBe("plain");
  });

  test("extractOutput reads each known shape", () => {
    expect(extractOutput(null)).toEqual({ text: "", images: [] });
    expect(extractOutput("text").text).toBe("text");
    expect(extractOutput({ file: { content: "body" } }).text).toBe("body");
    expect(extractOutput({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }).text).toBe("a\nb");
    expect(extractOutput([{ type: "image", mimeType: "image/jpg", data: "AAAA" }]).images).toEqual([{ mimeType: "image/jpeg", data: "AAAA" }]);
    expect(extractOutput([{ type: "image", source: { data: "AAAA", media_type: "image/bmp" } }]).text).toContain("unknown image format");
  });
});


describe("review fixes", () => {
  const small = (build: (f: FixtureBuilder) => void, id: string, options = {}) => {
    const root = makeTempDir();
    try {
      const f = new FixtureBuilder(root.dir);
      f.addProject({ id: "p", title: "P", remote: "https://example.test/o/p.git" });
      f.addThread({ id, projectId: "p", title: "T" });
      build(f);
      f.close();
      return bundleFrom(f.dbPath, root.dir, [id], options);
    } finally {
      root.cleanup();
    }
  };

  test("a completed tool call whose output has an error flag gives an error result", () => {
    const b = small((f) => {
      f.addItem("e1", { type: "dynamic_tool", payload: { toolName: "mcp__x__y", input: {}, output: { isError: true, content: "It failed." } } });
      f.addItem("e1", { type: "dynamic_tool", payload: { toolName: "Read", input: { file_path: "a" }, output: { is_error: true, content: "No file." } } });
      f.addItem("e1", { type: "dynamic_tool", payload: { toolName: "mcp__x__y", input: {}, output: { content: "fine" } } });
    }, "e1");
    expect(b.report.errors).toEqual([]);
    const results = messages(b.sessions.get("e1")!).filter((m) => m.role === "toolResult");
    expect(results.map((m) => m.isError)).toEqual([true, true, false]);
  });

  test("a context record keeps its text", () => {
    const b = small((f) => {
      f.addItem("c1", {
        type: "user_message",
        payload: { text: "See this.", context: { records: [{ kind: "review_comment", label: "src/a.ts:3", comment: "Rename this variable." }, { kind: "terminal", text: "exit code 2" }] } },
      });
    }, "c1");
    const user = messages(b.sessions.get("c1")!).find((m) => m.role === "user")!;
    expect(user.content).toContain("[context: review_comment src/a.ts:3]\nRename this variable.");
    expect(user.content).toContain("[context: terminal]\nexit code 2");
  });

  test("a long single turn gets a digest that starts at an assistant message, not at a result", () => {
    const b = small((f) => {
      f.addRun("s1", { id: "r" });
      f.addItem("s1", { type: "user_message", runId: "r", payload: { text: "Do all of it." } });
      for (let i = 0; i < 60; i++) {
        f.addItem("s1", { type: "assistant_message", runId: "r", payload: { text: `Step ${i}` } });
        f.addItem("s1", { type: "command_execution", runId: "r", payload: { input: `cmd ${i}`, output: "o".repeat(3000), exitCode: 0 } });
      }
    }, "s1", { contextWindow: 4000 });
    expect(b.report.errors).toEqual([]);
    const entries = b.sessions.get("s1")!;
    const last = entries[entries.length - 1];
    expect(last.type).toBe("compaction");
    const kept = entries.find((e) => e.id === last.firstKeptEntryId)!;
    expect(kept.message.role).toBe("assistant");
    const index = entries.indexOf(kept);
    // The entry before the kept one is a tool result, so no call is apart from its result.
    expect(entries[index - 1].message.role).toBe("toolResult");
  });

  test("too many threads for the manifest limit are refused with the limit named", () => {
    const root = makeTempDir();
    try {
      const f = new FixtureBuilder(root.dir);
      f.addProject({ id: "p", title: "P", remote: "https://example.test/o/p.git" });
      const ids: string[] = [];
      for (let i = 0; i < 900; i++) {
        ids.push(`m${i}`);
        f.addThread({ id: `m${i}`, projectId: "p", title: "x".repeat(1024) });
      }
      f.close();
      expect(() => bundleFrom(f.dbPath, root.dir, ids)).toThrow(/manifest would be \d+ bytes\. The limit is 1048576/);
    } finally {
      root.cleanup();
    }
  });
});

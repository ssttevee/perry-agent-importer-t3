import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, type Io } from "../src/cli.ts";
import { importUrl, summarizeBundle } from "../src/upload.ts";
import { IDS, buildStandardFixture, type FixtureBuilder } from "./fixtures/generate.ts";
import { makeTempDir } from "./support/helpers.ts";

const TOKEN = "perry-test-token-1234567890";
const temp = makeTempDir();
let fixture: FixtureBuilder;
let bundlePath: string;
let bundleBytes: Buffer;

interface Seen { method: string; path: string; auth: string | null; type: string | null; body: Buffer }
let seen: Seen[] = [];
let reply: () => Response = () => new Response("{}", { status: 500 });

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    seen.push({
      method: request.method,
      path: new URL(request.url).pathname,
      auth: request.headers.get("authorization"),
      type: request.headers.get("content-type"),
      body: Buffer.from(await request.arrayBuffer()),
    });
    return reply();
  },
});
const base = `http://127.0.0.1:${server.port}`;

beforeAll(async () => {
  fixture = buildStandardFixture(temp.dir);
  fixture.close();
  bundlePath = join(temp.dir, "bundle.tar");
  const r = await cli(["bundle", IDS.opencode, IDS.codex, "--no-children", "--out", bundlePath, "--db", fixture.dataDir]);
  expect(r.code).toBe(0);
  bundleBytes = readFileSync(bundlePath);
});
afterAll(() => {
  server.stop(true);
  temp.cleanup();
});

async function cli(argv: string[], extra: Partial<Io> = {}) {
  let out = "";
  let err = "";
  const code = await run(argv, { out: (t) => (out += t), err: (t) => (err += t), env: { PERRY_TOKEN: TOKEN }, ...extra });
  return { code, out, err };
}
const upload = (extra: string[] = [], io: Partial<Io> = {}) =>
  cli(["upload", bundlePath, "--server", base, "--workspace", "ws-1", ...extra], io);
const json = (status: number, body: unknown) => () => Response.json(body, { status });

describe("upload", () => {
  test("sends the tar file to the route with the bearer token and shows the answer", async () => {
    seen = [];
    reply = json(201, {
      sessions: [{ key: "t-thread-opencode", session_id: "sess-1" }, { key: "t-thread-codex", session_id: "sess-2" }],
      warnings: ["a thread was skipped"],
      source: { app: "perry-agent-importer-t3", version: "0.1.0", exported_at: "2026-11-01T00:00:00Z" },
    });
    const r = await upload(["--yes"]);
    expect(r.code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/v1/workspaces/ws-1/imports", auth: `Bearer ${TOKEN}`, type: "application/x-tar" });
    expect(seen[0]!.body.equals(bundleBytes)).toBe(true);
    expect(r.out).toContain("Imported 2 session(s)");
    expect(r.out).toContain("t-thread-opencode -> session sess-1");
    expect(r.out).toContain("Warning: a thread was skipped");
    expect(r.out + r.err).not.toContain(TOKEN);
  });

  test("the warning names full transcripts, and the workspace id is encoded", async () => {
    seen = [];
    reply = json(201, { sessions: [], warnings: [], source: null });
    const r = await cli(["upload", bundlePath, "--server", `${base}/prefix/`, "--workspace", "a b/c", "--yes"]);
    expect(r.code).toBe(0);
    expect(seen[0]!.path).toBe("/prefix/api/v1/workspaces/a%20b%2Fc/imports");
    expect(r.out).toContain("full transcripts of 2 thread(s) in 2 project(s)");
    expect(r.out).toContain("can hold secrets");
  });

  test("without --yes and without a terminal nothing is sent", async () => {
    seen = [];
    const r = await upload();
    expect(r.code).toBe(1);
    expect(r.err).toContain("--yes");
    expect(seen).toHaveLength(0);
  });

  test("in a terminal the user must confirm; no sends nothing, yes sends", async () => {
    seen = [];
    reply = json(201, { sessions: [], warnings: [], source: null });
    const no = await upload([], { interactive: true, ask: async () => "no" });
    expect(no.code).toBe(1);
    expect(no.out).toContain("Cancelled");
    expect(seen).toHaveLength(0);
    const asked: string[] = [];
    const yes = await upload([], { interactive: true, ask: async (p) => (asked.push(p), "yes") });
    expect(yes.code).toBe(0);
    expect(asked[0]).toContain("Upload this bundle?");
    expect(seen).toHaveLength(1);
  });

  const failures: [string, number, unknown, string[]][] = [
    ["400 invalid_bundle", 400, { code: "invalid_bundle", message: "the bundle is not valid: invalid_fork at threads[1]" }, ["HTTP 400, invalid_bundle", "invalid_fork at threads[1]", "Make the bundle again"]],
    ["400 project_not_found", 400, { code: "project_not_found", message: "no project has this remote" }, ["project_not_found", "git remote"]],
    ["409 already_imported", 409, { code: "already_imported", message: "thread was imported" }, ["HTTP 409, already_imported", "imported nothing", "without that thread"]],
    ["409 ambiguous_project", 409, { code: "ambiguous_project", message: "two projects" }, ["ambiguous_project", "Archive one"]],
    ["413 too_large", 413, { code: "too_large", message: "the body is too large" }, ["HTTP 413", "Select fewer threads"]],
    ["401", 401, { code: "unauthorized", message: "bad token" }, ["HTTP 401", "token is not valid"]],
    ["403", 403, { code: "forbidden", message: "no right" }, ["HTTP 403", "no right to make sessions"]],
    ["404", 404, { code: "not_found", message: "workspace not found" }, ["HTTP 404", "no such workspace"]],
    ["501 runner_outdated", 501, { code: "runner_outdated", message: "old runner" }, ["runner_outdated", "Recreate the workspace container"]],
  ];
  for (const [name, status, body, words] of failures) {
    test(`shows the error ${name}`, async () => {
      reply = json(status, body);
      const r = await upload(["--yes"]);
      expect(r.code).toBe(1);
      for (const w of words) expect(r.err).toContain(w);
      expect(r.out + r.err).not.toContain(TOKEN);
    });
  }

  describe("413 too_large", () => {
    const HINT = "ask an admin to change the server setting api.max_import_bytes (PERRY_API_MAX_IMPORT_BYTES)";
    test("shows the limit that the message of the server names", async () => {
      reply = json(413, { code: "too_large", message: "the bundle is larger than 268435456 bytes" });
      const r = await upload(["--yes"]);
      expect(r.err).toContain("The server limit is 268435456 bytes.");
      expect(r.err).toContain(HINT);
    });
    test("shows the limit from a numeric field of the answer", async () => {
      reply = json(413, { code: "too_large", message: "too big", limit_bytes: 1048576 });
      const r = await upload(["--yes"]);
      expect(r.err).toContain("The server limit is 1048576 bytes.");
    });
    test("shows no limit when the value is not valid", async () => {
      for (const body of [{ code: "too_large", message: "x", limit_bytes: -5 }, { code: "too_large", message: "x", limit_bytes: "big" }, { code: "too_large", message: "larger than 0 bytes" }]) {
        reply = json(413, body);
        const r = await upload(["--yes"]);
        expect(r.err).not.toContain("The server limit is");
        expect(r.err).toContain(HINT);
      }
    });
    test("keeps the hint for an answer that is not JSON", async () => {
      reply = () => new Response("Request Entity Too Large", { status: 413 });
      const r = await upload(["--yes"]);
      expect(r.err).not.toContain("The server limit is");
      expect(r.err).toContain(HINT);
    });
  });

  test("an answer that is not JSON still gives a clear error", async () => {
    reply = () => new Response("<html>Bad gateway</html>", { status: 502 });
    const r = await upload(["--yes"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("HTTP 502");
    expect(r.err).toContain("Bad gateway");
    expect(r.err).toContain("Nothing was imported");
  });

  test("a redirect is an error and the token goes nowhere else", async () => {
    seen = [];
    reply = () => new Response(null, { status: 302, headers: { Location: "http://127.0.0.1:1/elsewhere" } });
    const r = await upload(["--yes"]);
    expect(r.code).toBe(1);
    expect(seen).toHaveLength(1);
  });

  test("a server that does not answer gives a network error", async () => {
    const r = await cli(["upload", bundlePath, "--server", "http://127.0.0.1:1", "--workspace", "w", "--yes"], { env: { PERRY_TOKEN: TOKEN } });
    expect(r.code).toBe(1);
    expect(r.err).toContain("The upload failed.");
    expect(r.err).not.toContain(TOKEN);
  });
});

describe("the token", () => {
  test("it is never an argument", async () => {
    const r = await upload(["--token", "abc", "--yes"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Do not give the token as an argument");
    const r2 = await upload(["--token=abc", "--yes"]);
    expect(r2.code).toBe(2);
  });

  test("it comes from a file, or from a named variable", async () => {
    seen = [];
    reply = json(201, { sessions: [], warnings: [], source: null });
    const file = join(temp.dir, "token.txt");
    writeFileSync(file, "  token-from-file-1234  \n");
    expect((await upload(["--yes", "--token-file", file], { env: {} })).code).toBe(0);
    expect(seen[0]!.auth).toBe("Bearer token-from-file-1234");
    expect((await upload(["--yes", "--token-env", "OTHER_NAME"], { env: { OTHER_NAME: "other-token-5678" } })).code).toBe(0);
    expect(seen[1]!.auth).toBe("Bearer other-token-5678");
  });

  test("a missing, empty or bad token gives a clear error and sends nothing", async () => {
    seen = [];
    const none = await upload(["--yes"], { env: {} });
    expect(none.code).toBe(1);
    expect(none.err).toContain("PERRY_TOKEN");
    const empty = join(temp.dir, "empty.txt");
    writeFileSync(empty, "\n");
    expect((await upload(["--yes", "--token-file", empty])).err).toContain("empty");
    expect((await upload(["--yes", "--token-file", join(temp.dir, "missing.txt")])).err).toContain("Cannot read the token file");
    expect((await upload(["--yes"], { env: { PERRY_TOKEN: "two words" } })).err).toContain("not allowed in a header");
    expect(seen).toHaveLength(0);
  });
});

describe("the request check", () => {
  test("server and workspace come from the options or the environment", async () => {
    seen = [];
    reply = json(201, { sessions: [], warnings: [], source: null });
    const r = await cli(["upload", bundlePath, "--yes"], { env: { PERRY_TOKEN: TOKEN, PERRY_SERVER: base, PERRY_WORKSPACE: "ws-env" } });
    expect(r.code).toBe(0);
    expect(seen[0]!.path).toBe("/api/v1/workspaces/ws-env/imports");
    expect((await cli(["upload", bundlePath, "--yes"])).code).toBe(2);
  });

  test("a file that is not a bundle is refused before the request", async () => {
    seen = [];
    const bad = join(temp.dir, "bad.tar");
    writeFileSync(bad, Buffer.alloc(2048, 1));
    const r = await cli(["upload", bad, "--server", base, "--workspace", "w", "--yes"], { env: { PERRY_TOKEN: TOKEN } });
    expect(r.code).toBe(1);
    expect(r.err).toContain("not a Perry import bundle");
    expect(seen).toHaveLength(0);
    expect(() => summarizeBundle(join(temp.dir, "nothing.tar"))).toThrow("Cannot read the bundle");
  });

  test("the URL is checked", () => {
    expect(() => importUrl("not a url", "w")).toThrow("not a valid URL");
    expect(() => importUrl("ftp://example.test", "w")).toThrow("http://");
    expect(() => importUrl("https://user:pw@example.test", "w")).toThrow("user name");
    expect(importUrl("https://example.test", "w").href).toBe("https://example.test/api/v1/workspaces/w/imports");
  });

  test("a plain http server that is not on this machine gets a warning", async () => {
    // The request goes nowhere: the confirm is refused after the warning.
    const r = await cli(["upload", bundlePath, "--server", "http://perry.example.test", "--workspace", "w"], { env: { PERRY_TOKEN: TOKEN } });
    expect(r.out).toContain("does not use https");
    expect(r.code).toBe(1);
  });
});

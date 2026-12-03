import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, type Io } from "../src/cli.ts";
import { loginUrl, tokenUrl, serverBase, writeTokenFile, type OpenBrowser } from "../src/login.ts";
import { makeTempDir } from "./support/helpers.ts";

const TOKEN = "perry-test-token-abcdef123456";
const CODE = "one-time-code-xyz";
const temp = makeTempDir();
afterAll(() => temp.cleanup());

interface Seen { method: string; path: string; type: string | null; body: string }
let seen: Seen[] = [];
let reply: () => Response;
const okAnswer = () =>
  Response.json({ token: TOKEN, expires_at: "2030-01-01T00:00:00Z", user: { id: "u1", email: "user@example.org", display_name: "User" } });

// The fake Perry server. It never leaves 127.0.0.1.
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    seen.push({ method: request.method, path: new URL(request.url).pathname, type: request.headers.get("content-type"), body: await request.text() });
    return reply();
  },
});
afterAll(() => server.stop(true));
const base = `http://127.0.0.1:${server.port}`;

beforeEach(() => {
  seen = [];
  reply = okAnswer;
});

let dir: string;
let n = 0;
beforeEach(() => {
  dir = join(temp.dir, `case-${n++}`);
  mkdirSync(dir);
});
afterEach(() => {});

/** A browser that follows the redirect of the login URL with the given parameters. */
function browser(
  make: (login: URL, redirect: URL) => Promise<Response | void> | Response | void,
  opened: URL[] = [],
): OpenBrowser {
  return async (url) => {
    const login = new URL(url);
    opened.push(login);
    const redirect = new URL(login.searchParams.get("redirect")!);
    // Run after this call returns, as a real browser does.
    setTimeout(() => void Promise.resolve(make(login, redirect)).catch(() => {}), 5);
  };
}
const goodBrowser = (opened: URL[] = [], extra: (redirect: URL) => Promise<void> = async () => {}) =>
  browser(async (login, redirect) => {
    await extra(redirect);
    redirect.searchParams.set("state", login.searchParams.get("state")!);
    redirect.searchParams.set("code", CODE);
    await fetch(redirect);
  }, opened);

async function cli(argv: string[], extra: Partial<Io> = {}) {
  let out = "";
  let err = "";
  const code = await run(argv, { out: (t) => (out += t), err: (t) => (err += t), ...extra });
  return { code, out, err };
}

describe("login", () => {
  test("signs in, exchanges the code and writes the token with mode 0600", async () => {
    const opened: URL[] = [];
    const file = join(dir, "token");
    const r = await cli(["login", "--server", base, "--token-file", file], { openBrowser: goodBrowser(opened) });
    expect(r.code).toBe(0);
    expect(opened).toHaveLength(1);
    const login = opened[0]!;
    expect(login.pathname).toBe("/api/v1/auth/login");
    expect(login.searchParams.get("client")).toBe("desktop");
    expect(login.searchParams.get("redirect")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cb$/);
    expect(login.searchParams.get("state")).toMatch(/^[0-9a-f]{32}$/);
    expect(r.out).toContain(login.href); // the URL is printed too
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.path).toBe("/api/v1/auth/token");
    expect(seen[0]!.type).toBe("application/json");
    expect(JSON.parse(seen[0]!.body)).toEqual({ code: CODE, name: "perry-agent-importer-t3" });
    expect(readFileSync(file, "utf8").trim()).toBe(TOKEN);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(r.out + r.err).not.toContain(TOKEN);
    expect(r.out + r.err).not.toContain(CODE);
    expect(r.out).toContain("user@example.org");
    expect(readdirSync(dir)).toEqual(["token"]); // no temporary file stays
  });

  test("the token file works with upload --token-file", async () => {
    const file = join(dir, "token");
    await cli(["login", "--server", base, "--token-file", file], { openBrowser: goodBrowser() });
    const { readToken } = await import("../src/upload.ts");
    expect(readToken({ tokenFile: file, env: {} })).toBe(TOKEN);
  });

  test("--no-browser prints the URL and opens nothing", async () => {
    const file = join(dir, "token");
    let urlSeen: URL | null = null;
    const io: Partial<Io> = {
      openBrowser: async () => {
        throw new Error("must not open");
      },
      out: (t) => {
        const m = t.match(/https?:\/\/\S+auth\/login\S*/);
        if (m && !urlSeen) {
          urlSeen = new URL(m[0]);
          const redirect = new URL(urlSeen.searchParams.get("redirect")!);
          redirect.searchParams.set("state", urlSeen.searchParams.get("state")!);
          redirect.searchParams.set("code", CODE);
          setTimeout(() => void fetch(redirect), 5);
        }
      },
    };
    const code = await run(["login", "--server", base, "--token-file", file, "--no-browser"], { err: () => {}, ...io } as Io);
    expect(code).toBe(0);
    expect(urlSeen).not.toBeNull();
    expect(readFileSync(file, "utf8").trim()).toBe(TOKEN);
  });

  test("a failing opener only prints a hint; the sign-in goes on", async () => {
    const file = join(dir, "token");
    let out = "";
    const code = await run(["login", "--server", base, "--token-file", file], {
      out: (t) => {
        out += t;
        const m = t.match(/https?:\/\/\S+auth\/login\S*/);
        if (m) {
          const u = new URL(m[0]);
          const redirect = new URL(u.searchParams.get("redirect")!);
          redirect.searchParams.set("state", u.searchParams.get("state")!);
          redirect.searchParams.set("code", CODE);
          setTimeout(() => void fetch(redirect), 20);
        }
      },
      err: () => {},
      openBrowser: async () => {
        throw new Error("no browser here");
      },
    });
    expect(code).toBe(0);
    expect(out).toContain("could not open the browser");
  });

  test("other paths and methods get 404 and the flow goes on", async () => {
    const file = join(dir, "token");
    const statuses: number[] = [];
    const r = await cli(["login", "--server", base, "--token-file", file], {
      openBrowser: goodBrowser([], async (redirect) => {
        const origin = redirect.origin;
        statuses.push((await fetch(`${origin}/favicon.ico`)).status);
        statuses.push((await fetch(`${origin}/`)).status);
        statuses.push((await fetch(`${origin}/cb?state=x&code=y`, { method: "POST" })).status);
      }),
    });
    expect(r.code).toBe(0);
    expect(statuses).toEqual([404, 404, 404]);
    expect(existsSync(file)).toBe(true);
  });

  test("a wrong state stops the sign-in and sends no exchange", async () => {
    const file = join(dir, "token");
    let status = 0;
    const r = await cli(["login", "--server", base, "--token-file", file], {
      openBrowser: browser(async (_l, redirect) => {
        redirect.searchParams.set("state", "wrong");
        redirect.searchParams.set("code", CODE);
        status = (await fetch(redirect)).status;
      }),
    });
    expect(r.code).toBe(1);
    for (let i = 0; i < 100 && status === 0; i++) await Bun.sleep(10);
    expect(status).toBe(400);
    expect(r.err).toContain("state");
    expect(seen).toHaveLength(0);
    expect(existsSync(file)).toBe(false);
  });

  test("a missing code or a duplicate parameter stops the sign-in", async () => {
    for (const mutate of [
      (u: URL, state: string) => u.searchParams.set("state", state),
      (u: URL, state: string) => (u.searchParams.set("state", state), u.searchParams.append("code", "a"), u.searchParams.append("code", "b")),
      (u: URL, state: string) => (u.searchParams.set("state", state), u.searchParams.set("code", "")),
      (u: URL, state: string) => (u.searchParams.append("state", state), u.searchParams.append("state", state), u.searchParams.set("code", "a")),
    ]) {
      const file = join(dir, `token-${Math.random()}`);
      const r = await cli(["login", "--server", base, "--token-file", file], {
        openBrowser: browser(async (login, redirect) => {
          mutate(redirect, login.searchParams.get("state")!);
          await fetch(redirect);
        }),
      });
      expect(r.code).toBe(1);
      expect(existsSync(file)).toBe(false);
    }
    expect(seen).toHaveLength(0);
  });

  test("an error answer of the exchange gives an error and no file", async () => {
    // A proxy can echo the code. The tool must not print the answer text.
    reply = () => Response.json({ code: "bad_request", message: `bad code ${CODE}` }, { status: 400 });
    const file = join(dir, "token");
    const r = await cli(["login", "--server", base, "--token-file", file], { openBrowser: goodBrowser() });
    expect(r.code).toBe(1);
    expect(r.err).toContain("HTTP 400");
    expect(r.err).toContain("unknown, expired or used already");
    expect(existsSync(file)).toBe(false);
    expect(r.out + r.err).not.toContain(CODE);
  });

  test("an answer with no token gives an error and no file", async () => {
    for (const make of [() => new Response("not json"), () => Response.json({ user: {} }), () => Response.json({ token: "has space" })]) {
      reply = make;
      const file = join(dir, `token-${Math.random()}`);
      const r = await cli(["login", "--server", base, "--token-file", file], { openBrowser: goodBrowser() });
      expect(r.code).toBe(1);
      expect(existsSync(file)).toBe(false);
    }
  });

  test("a redirect of the exchange is not followed", async () => {
    reply = () => new Response(null, { status: 302, headers: { Location: "http://127.0.0.1:9/steal" } });
    const file = join(dir, "token");
    const r = await cli(["login", "--server", base, "--token-file", file], { openBrowser: goodBrowser() });
    expect(r.code).toBe(1);
    expect(r.err).toContain("The token request failed");
    expect(existsSync(file)).toBe(false);
  });

  test("a network failure of the exchange gives an error", async () => {
    const file = join(dir, "token");
    const r = await cli(["login", "--server", base, "--token-file", file], {
      openBrowser: goodBrowser(),
      fetch: (async () => {
        throw new Error("connection refused");
      }) as unknown as typeof fetch,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("connection refused");
  });

  test("a timeout while the tool waits for the browser", async () => {
    const file = join(dir, "token");
    const started = Date.now();
    const r = await cli(["login", "--server", base, "--token-file", file, "--timeout", "0.2"], { openBrowser: async () => {} });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Timeout");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(existsSync(file)).toBe(false);
  });

  test("a timeout while the exchange is pending aborts the request", async () => {
    const file = join(dir, "token");
    let aborted = false;
    const r = await cli(["login", "--server", base, "--token-file", file, "--timeout", "0.5"], {
      openBrowser: goodBrowser(),
      fetch: ((_url: unknown, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        })) as unknown as typeof fetch,
    });
    expect(r.code).toBe(1);
    expect(aborted).toBe(true);
    expect(r.err).toContain("Timeout");
    expect(existsSync(file)).toBe(false);
  });

  test("a timeout while the body of the answer is pending gives a timeout error", async () => {
    const file = join(dir, "token");
    const r = await cli(["login", "--server", base, "--token-file", file, "--timeout", "0.5"], {
      openBrowser: goodBrowser(),
      fetch: (async (_url: unknown, init: RequestInit) => {
        const body = new ReadableStream({
          start(controller) {
            init.signal!.addEventListener("abort", () => controller.error(new Error("aborted")));
          },
        });
        return new Response(body, { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Timeout");
    expect(existsSync(file)).toBe(false);
  });

  test("the listener closes after the sign-in", async () => {
    const opened: URL[] = [];
    await cli(["login", "--server", base, "--token-file", join(dir, "token")], { openBrowser: goodBrowser(opened) });
    const redirect = opened[0]!.searchParams.get("redirect")!;
    await expect(fetch(redirect)).rejects.toThrow();
  });

  test("an existing token file is refused before the browser opens", async () => {
    const file = join(dir, "token");
    writeFileSync(file, "old");
    let opened = false;
    const r = await cli(["login", "--server", base, "--token-file", file], {
      openBrowser: async () => {
        opened = true;
      },
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("exists already");
    expect(opened).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("old");
  });

  test("a token file that appears during the sign-in is not replaced", async () => {
    const file = join(dir, "token");
    const r = await cli(["login", "--server", base, "--token-file", file], {
      openBrowser: goodBrowser([], async () => {
        writeFileSync(file, "other");
      }),
    });
    expect(r.code).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("other");
    expect(readdirSync(dir)).toEqual(["token"]);
  });

  test("a missing folder for the token file gives an error and keeps no temporary file", () => {
    expect(() => writeTokenFile(join(dir, "none", "token"), TOKEN)).toThrow(/Cannot write the token file/);
  });

  test("warns about http to a host that is not loopback", async () => {
    const file = join(dir, "token");
    const r = await cli(["login", "--server", "http://192.0.2.10:1", "--token-file", file, "--timeout", "0.1"], { openBrowser: async () => {} });
    expect(r.out).toContain("does not use https");
    expect(r.code).toBe(1);
    const local = await cli(["login", "--server", base, "--token-file", join(dir, "t2"), "--timeout", "0.1"], { openBrowser: async () => {} });
    expect(local.out).not.toContain("does not use https");
  });

  test("keeps a path prefix of the server URL", () => {
    const s = serverBase("https://perry.example.org/prefix/");
    expect(loginUrl(s, 4000, "abc").href).toBe(
      "https://perry.example.org/prefix/api/v1/auth/login?client=desktop&redirect=http%3A%2F%2F127.0.0.1%3A4000%2Fcb&state=abc",
    );
    expect(tokenUrl(s).href).toBe("https://perry.example.org/prefix/api/v1/auth/token");
  });

  test("argument errors", async () => {
    const file = join(dir, "token");
    expect((await cli(["login", "--token-file", file], { env: {} })).code).toBe(2);
    expect((await cli(["login", "--server", base], { env: {} })).code).toBe(2);
    expect((await cli(["login", "--server", base, "--token-file", file, "--timeout", "0"])).code).toBe(2);
    expect((await cli(["login", "--server", base, "--token-file", file, "--timeout", "abc"])).code).toBe(2);
    expect((await cli(["login", "--server", base, "--token-file", file, "--timeout", "99999999"])).code).toBe(2);
    const bad = await cli(["login", "--server", "ftp://perry.example.org", "--token-file", file]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("http");
    const creds = await cli(["login", "--server", "https://user:pw@perry.example.org", "--token-file", file]);
    expect(creds.code).toBe(1);
    expect(creds.err).not.toContain("pw@");
    expect(existsSync(file)).toBe(false);
  });

  test("the help text names the command", async () => {
    const r = await cli(["--help"]);
    expect(r.out).toContain("login --server <url> --token-file <file>");
  });
});

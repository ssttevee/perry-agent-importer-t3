import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, linkSync, openSync, unlinkSync, writeSync, existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { UploadError, isLoopback } from "./upload.ts";

export const TOKEN_NAME = "perry-agent-importer-t3";
export const DEFAULT_LOGIN_TIMEOUT_SECONDS = 600;
/** The longest timer delay that the runtime supports is 2^31-1 ms. */
export const MAX_LOGIN_TIMEOUT_SECONDS = 2_147_483;

export type OpenBrowser = (url: string) => Promise<void>;

export class LoginError extends UploadError {}

export interface LoginOptions {
  server: string;
  tokenFile: string;
  timeoutMs: number;
  /** Absent for `--no-browser`. */
  openBrowser?: OpenBrowser;
  fetch: typeof fetch;
  /** Called with a line of text for the user. Never called with the code or the token. */
  print: (text: string) => void;
}

/** Open the URL in the system browser. The URL is an argument, never part of a shell string. */
export const systemBrowser: OpenBrowser = async (url) => {
  const cmd =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["rundll32", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url];
  const child = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const code = await child.exited;
  if (code !== 0) throw new Error(`${cmd[0]} exited with code ${code}`);
};

/** The base URL of the server, without a trailing slash. */
export function serverBase(server: string): URL {
  let base: URL;
  try {
    base = new URL(server);
  } catch {
    throw new LoginError(`The server URL "${server}" is not a valid URL. Example: https://perry.example.org`);
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new LoginError("The server URL must start with http:// or https://.");
  }
  if (base.username !== "" || base.password !== "") {
    throw new LoginError("Do not put a user name or a password in the server URL.");
  }
  return base;
}

export function loginUrl(server: URL, port: number, state: string): URL {
  const prefix = server.pathname.replace(/\/+$/, "");
  const url = new URL(`${prefix}/api/v1/auth/login`, server.origin);
  url.searchParams.set("client", "desktop");
  url.searchParams.set("redirect", `http://127.0.0.1:${port}/cb`);
  url.searchParams.set("state", state);
  return url;
}

export function tokenUrl(server: URL): URL {
  const prefix = server.pathname.replace(/\/+$/, "");
  return new URL(`${prefix}/api/v1/auth/token`, server.origin);
}

const PAGE_OK = "<!doctype html><meta charset=utf-8><title>Perry</title><p>You are signed in. You can close this window.";
const PAGE_FAIL = "<!doctype html><meta charset=utf-8><title>Perry</title><p>The sign-in failed. Go back to the terminal.";

function page(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Connection: "close" },
  });
}

/**
 * Write the token to a new file with mode 0600. The tool refuses an existing file. The file
 * appears with its full content in one step (a hard link of a private temporary file), so a
 * reader never sees a part of the token and the tool never replaces another file.
 */
export function writeTokenFile(file: string, token: string): void {
  if (existsSync(file)) {
    throw new LoginError(`The token file ${file} exists already. Delete it, or give another path with --token-file.`);
  }
  const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number;
  try {
    fd = openSync(tmp, "wx", 0o600);
  } catch (error) {
    throw new LoginError(`Cannot write the token file ${file}: ${(error as Error).message}`);
  }
  try {
    try {
      writeSync(fd, token + "\n");
    } finally {
      closeSync(fd);
    }
    if (process.platform !== "win32") chmodSync(tmp, 0o600);
    try {
      linkSync(tmp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new LoginError(`The token file ${file} exists already. Delete it, or give another path with --token-file.`);
      }
      throw new LoginError(`Cannot write the token file ${file}: ${(error as Error).message}`);
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // The temporary file is gone already.
    }
  }
}

/** Run the desktop sign-in and write the token to the file. */
export async function login(opts: LoginOptions): Promise<void> {
  const base = serverBase(opts.server);
  if (existsSync(opts.tokenFile)) {
    throw new LoginError(`The token file ${opts.tokenFile} exists already. Delete it, or give another path with --token-file.`);
  }
  if (base.protocol === "http:" && !isLoopback(base)) {
    opts.print("Warning: the server URL does not use https. The sign-in and the token go over the network without encryption.\n");
  }

  const state = randomBytes(16).toString("hex");
  const abort = new AbortController();
  let settle!: (r: { code: string } | { error: LoginError }) => void;
  const callback = new Promise<{ code: string } | { error: LoginError }>((resolve) => (settle = resolve));

  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/cb" || request.method !== "GET") return page(404, "not found");
      const states = url.searchParams.getAll("state");
      if (states.length !== 1 || states[0] !== state) {
        settle({ error: new LoginError("The callback has a state that does not match. The tool stopped the sign-in.") });
        return page(400, PAGE_FAIL);
      }
      const codes = url.searchParams.getAll("code");
      if (codes.length !== 1 || codes[0] === "") {
        settle({ error: new LoginError("The callback has no code. The tool stopped the sign-in.") });
        return page(400, PAGE_FAIL);
      }
      settle({ code: codes[0]! });
      return page(200, PAGE_OK);
    },
  });
  const timer = setTimeout(() => {
    abort.abort();
    settle({ error: new LoginError(`Timeout: the sign-in did not finish in ${Math.round(opts.timeoutMs / 1000)} seconds.`) });
  }, opts.timeoutMs);

  try {
    const url = loginUrl(base, listener.port!, state);
    opts.print(`Open this URL in your browser to sign in:\n${url.href}\n`);
    if (opts.openBrowser) {
      opts.openBrowser(url.href).catch((error) => {
        opts.print(`The tool could not open the browser (${(error as Error).message}). Open the URL above yourself.\n`);
      });
    }
    opts.print("Waiting for the browser...\n");
    const result = await callback;
    if ("error" in result) throw result.error;

    let response: Response;
    try {
      response = await opts.fetch(tokenUrl(base), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: result.code, name: TOKEN_NAME }),
        redirect: "error",
        signal: abort.signal,
      });
    } catch (error) {
      if (abort.signal.aborted) throw new LoginError(`Timeout: the sign-in did not finish in ${Math.round(opts.timeoutMs / 1000)} seconds.`);
      throw new LoginError(`The token request failed: ${(error as Error).message}`);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      if (abort.signal.aborted) throw new LoginError(`Timeout: the sign-in did not finish in ${Math.round(opts.timeoutMs / 1000)} seconds.`);
      throw new LoginError(`The token request failed: ${(error as Error).message}`);
    }
    let json: any = null;
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    if (response.status !== 200 && response.status !== 201) {
      // The answer text is not printed: a server or a proxy can echo the code.
      const hint =
        response.status === 400 ? " The code is unknown, expired or used already." : response.status >= 500 ? " The server has a fault." : "";
      throw new LoginError(`The server refused the code: HTTP ${response.status}.${hint} Run the login command again.`);
    }
    const token = json?.token;
    if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) {
      throw new LoginError("The server answered with success, but the answer has no valid token.");
    }
    writeTokenFile(opts.tokenFile, token);
    const who = typeof json?.user?.email === "string" ? json.user.email : typeof json?.user?.display_name === "string" ? json.user.display_name : null;
    const expires = typeof json?.expires_at === "string" ? ` The token expires at ${json.expires_at}.` : "";
    opts.print(`Signed in${who ? ` as ${who}` : ""}. The tool wrote the token to ${opts.tokenFile} (mode 0600).${expires}\n`);
  } finally {
    clearTimeout(timer);
    // Not forced: the browser can still read the answer page.
    void listener.stop();
  }
}

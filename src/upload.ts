import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";

export class UploadError extends Error {}

export interface BundleSummary {
  bytes: number;
  threads: number;
  projects: number;
  source: string;
}

/** Read the manifest (the first entry of the tar file) for the warning before an upload. */
export function summarizeBundle(file: string): BundleSummary {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    throw new UploadError(`Cannot read the bundle ${file}: ${(error as Error).message}`);
  }
  try {
    const bytes = statSync(file).size;
    const header = Buffer.alloc(512);
    if (readSync(fd, header, 0, 512, 0) < 512) throw new UploadError(`The file ${file} is not a tar file.`);
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(header.subarray(124, 136).toString("utf8").replace(/\0.*$/s, "").trim() || "0", 8);
    if (name !== "manifest.json" || !Number.isFinite(size) || size <= 0 || size > 1024 * 1024) {
      throw new UploadError(`The file ${file} is not a Perry import bundle. The first file of the tar file must be manifest.json.`);
    }
    const body = Buffer.alloc(size);
    readSync(fd, body, 0, size, 512);
    let manifest: any;
    try {
      manifest = JSON.parse(body.toString("utf8"));
    } catch {
      throw new UploadError(`The manifest of ${file} is not valid JSON.`);
    }
    if (manifest?.format !== "perry-import-v1") {
      throw new UploadError(`The file ${file} has the format "${String(manifest?.format)}". This tool uploads perry-import-v1 only.`);
    }
    const app = typeof manifest.source?.app === "string" ? manifest.source.app : "unknown";
    return {
      bytes,
      threads: Array.isArray(manifest.threads) ? manifest.threads.length : 0,
      projects: Array.isArray(manifest.projects) ? manifest.projects.length : 0,
      source: app,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Get the Perry token from a file or from an environment variable. The token never comes from
 * a command line argument, because other users of the machine can see arguments (for example
 * with `ps`).
 */
export function readToken(opts: {
  tokenFile?: string;
  tokenEnv?: string;
  env: Record<string, string | undefined>;
}): string {
  if (opts.tokenFile !== undefined) {
    let text: string;
    try {
      text = readFileSync(opts.tokenFile, "utf8");
    } catch (error) {
      throw new UploadError(`Cannot read the token file ${opts.tokenFile}: ${(error as Error).message}`);
    }
    const token = text.trim();
    if (token === "") throw new UploadError(`The token file ${opts.tokenFile} is empty.`);
    return checkToken(token);
  }
  const name = opts.tokenEnv ?? "PERRY_TOKEN";
  const token = opts.env[name]?.trim();
  if (!token) {
    throw new UploadError(`No token. Set the environment variable ${name}, or use --token-file <file>.`);
  }
  return checkToken(token);
}

function checkToken(token: string): string {
  // A header value must be one line of visible characters.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new UploadError("The token has a character that is not allowed in a header (a space or a line break).");
  return token;
}

/** The URL of the route. The workspace id is encoded. */
export function importUrl(server: string, workspace: string): URL {
  let base: URL;
  try {
    base = new URL(server);
  } catch {
    throw new UploadError(`The server URL "${server}" is not a valid URL. Example: https://perry.example.org`);
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new UploadError("The server URL must start with http:// or https://.");
  }
  if (base.username !== "" || base.password !== "") {
    throw new UploadError("Do not put a user name or a password in the server URL.");
  }
  const prefix = base.pathname.replace(/\/+$/, "");
  return new URL(`${prefix}/api/v1/workspaces/${encodeURIComponent(workspace)}/imports`, base.origin);
}

export function isLoopback(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
}

export interface ImportAnswer {
  sessions: { key: string; session_id: string }[];
  warnings: string[];
  source: { app: string; version: string; exported_at: string } | null;
}

export type UploadResult =
  | { ok: true; answer: ImportAnswer }
  | { ok: false; status: number | null; code: string | null; message: string; limitBytes?: number };

/** Send the bundle. Return the answer, or the error in a form that the user can read. */
export async function uploadBundle(opts: { file: string; url: URL; token: string }): Promise<UploadResult> {
  let response: Response;
  try {
    response = await fetch(opts.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.token}`, "Content-Type": "application/x-tar" },
      body: Bun.file(opts.file),
      // A redirect to another server must not get the token.
      redirect: "error",
    });
  } catch (error) {
    return { ok: false, status: null, code: null, message: `The request failed: ${(error as Error).message}` };
  }
  const text = await response.text().catch(() => "");
  let json: any = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  if (response.status === 201 || response.status === 200) {
    if (json && Array.isArray(json.sessions)) {
      return {
        ok: true,
        answer: {
          sessions: json.sessions.map((s: any) => ({ key: String(s?.key ?? ""), session_id: String(s?.session_id ?? "") })),
          warnings: Array.isArray(json.warnings) ? json.warnings.map(String) : [],
          source: json.source && typeof json.source === "object" ? json.source : null,
        },
      };
    }
    return { ok: false, status: response.status, code: null, message: "The server answered with success, but the answer is not in the expected form." };
  }
  const code = typeof json?.code === "string" ? json.code : null;
  const message = typeof json?.message === "string" ? json.message : text.slice(0, 300).replace(/\s+/g, " ").trim();
  const failure: Extract<UploadResult, { ok: false }> = { ok: false, status: response.status, code, message };
  if (response.status === 413) {
    const limit = limitFromAnswer(json, message);
    if (limit !== null) failure.limitBytes = limit;
  }
  return failure;
}

/** The limit of the server in bytes, from a numeric field of the answer or from the message "larger than N bytes". */
function limitFromAnswer(json: any, message: string): number | null {
  for (const name of ["limit_bytes", "max_bytes", "limit"]) {
    const v = json?.[name];
    if (Number.isSafeInteger(v) && v > 0) return v;
  }
  const m = /larger than ([0-9]+) bytes/.exec(message);
  if (m) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return null;
}

const HINTS: Record<string, string> = {
  project_not_found:
    "Make a project in the workspace with the same git remote as the project in T3. Then upload again.",
  ambiguous_project: "More than one project of the workspace has this git remote. Archive one of them. Then upload again.",
  already_imported:
    "A thread of this bundle is in the workspace already. The server imported nothing from this bundle. Make a new bundle without that thread.",
  too_large:
    "Select fewer threads and make more than one bundle, or ask an admin to change the server setting api.max_import_bytes (PERRY_API_MAX_IMPORT_BYTES).",
  runner_outdated: "The workspace container is too old. Recreate the workspace container. Then upload again.",
  invalid_bundle: "The server did not accept the bundle. Make the bundle again with the current version of this tool.",
};

/** Words for an error answer. They name the status, the code and the message of the server. */
export function describeFailure(result: Extract<UploadResult, { ok: false }>): string[] {
  const lines: string[] = [];
  const head =
    result.status === null
      ? "The upload failed."
      : `The server refused the upload (HTTP ${result.status}${result.code ? `, ${result.code}` : ""}).`;
  lines.push(head);
  if (result.message) lines.push(result.message);
  if (result.limitBytes !== undefined) lines.push(`The server limit is ${result.limitBytes} bytes.`);
  const status = result.status;
  if (result.code && HINTS[result.code]) lines.push(HINTS[result.code]!);
  else if (status === 400) lines.push("The server did not accept the bundle.");
  else if (status === 401) lines.push("The token is not valid, or it has expired. Make a new token.");
  else if (status === 403) lines.push("The token has no right to make sessions in this workspace.");
  else if (status === 404) lines.push("The server has no such workspace, or the token cannot see it. Check the workspace id.");
  else if (status === 409) lines.push("The request clashes with the state of the workspace. Nothing was imported.");
  else if (status === 413) lines.push(HINTS.too_large!);
  else if (status !== null && status >= 500) lines.push("The server has a fault. Nothing was imported. Try again later.");
  return lines;
}

// An independent checker of a perry-import-v1 bundle, for tests.
// It follows `vendor/perry/import-format.md` and uses the vendored JSON Schema for the manifest.
// It does not replace the validator of Perry. It finds the same classes of faults, and the
// tests run it on the vendored Perry fixtures to prove this.
import Ajv2020 from "ajv/dist/2020.js";
import schema from "../../vendor/perry/import-format.schema.json" with { type: "json" };

export interface Issue {
  code: string;
  location: string;
}

export interface Report {
  errors: Issue[];
  warnings: string[];
}

export interface RawEntry {
  path: string;
  type: string;
  data: Uint8Array;
}

const LIMITS = {
  tarBytes: 256 * 1024 * 1024,
  files: 10_000,
  manifestBytes: 1024 * 1024,
  lineBytes: 8 * 1024 * 1024,
  attachmentBytes: 25 * 1024 * 1024,
  pathBytes: 240,
};

const ajv = new Ajv2020({ allErrors: false, strict: false });
const validateManifestSchema = ajv.compile(schema);

const KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENTRY_ID = /^[0-9a-f]{8}$/;
const ATTACHMENT_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const TIME =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const REF = /<perry-import:\/\/attachments\/([^/<>\s]+)\/([^<>\s]+)>/g;

/** Read the raw entries of a tar file, with the type flag of each. Duplicates stay in the list. */
export function readTar(bytes: Uint8Array): RawEntry[] | "invalid" {
  const entries: RawEntry[] = [];
  const decoder = new TextDecoder();
  let offset = 0;
  const field = (start: number, length: number) => {
    const raw = bytes.subarray(offset + start, offset + start + length);
    const end = raw.indexOf(0);
    return decoder.decode(end === -1 ? raw : raw.subarray(0, end));
  };
  while (offset + 512 <= bytes.length) {
    if (bytes.subarray(offset, offset + 512).every((b) => b === 0)) return entries;
    const name = field(0, 100);
    const prefix = field(345, 155);
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    if (!Number.isFinite(size)) return "invalid";
    const typeByte = bytes[offset + 156] ?? 0;
    const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const start = offset + 512;
    if (start + size > bytes.length) return "invalid";
    entries.push({
      path: prefix ? `${prefix}/${name}` : name,
      type,
      data: bytes.subarray(start, start + size),
    });
    offset = start + Math.ceil(size / 512) * 512;
  }
  return "invalid";
}

function pathIsValid(path: string): boolean {
  if (path.length === 0 || path.startsWith("/")) return false;
  if (/[^\x20-\x7e]/.test(path) || path.includes("\\") || path.includes(":")) return false;
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  return trimmed.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

const isObject = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function usageIsComplete(u: any): boolean {
  const nums = (o: any, keys: string[]) =>
    isObject(o) && keys.every((k) => typeof o[k] === "number" && o[k] >= 0);
  return (
    nums(u, ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) &&
    nums(u.cost, ["input", "output", "cacheRead", "cacheWrite", "total"])
  );
}

export function validateBundle(bytes: Uint8Array, opts: { maxLineBytes?: number } = {}): Report {
  const errors: Issue[] = [];
  const warnings: string[] = [];
  const fail = (code: string, location: string): void => {
    errors.push({ code, location });
  };
  const report = (): Report => ({ errors, warnings });

  if (bytes.length > LIMITS.tarBytes) return fail("bundle_too_large", "tar"), report();
  const raw = readTar(bytes);
  if (raw === "invalid") return fail("invalid_tar", "tar"), report();
  if (raw.length > LIMITS.files) return fail("too_many_files", "tar"), report();

  // The tar structure. The first fault stops the check.
  const seen = new Set<string>();
  const files = new Map<string, Uint8Array>();
  for (const entry of raw) {
    if (entry.type !== "0" && entry.type !== "5") return fail("invalid_entry_type", entry.path), report();
    if (!pathIsValid(entry.path) || new TextEncoder().encode(entry.path).length > LIMITS.pathBytes) {
      return fail("invalid_path", entry.path), report();
    }
    if (seen.has(entry.path)) return fail("duplicate_path", entry.path), report();
    seen.add(entry.path);
    if (entry.type === "0") files.set(entry.path, entry.data);
  }
  const firstFile = raw.find((e) => e.type === "0");
  if (!firstFile || firstFile.path !== "manifest.json") return fail("missing_manifest", "manifest.json"), report();
  if (firstFile.data.length > LIMITS.manifestBytes) return fail("file_too_large", "manifest.json"), report();

  const attachments = new Map<string, Set<string>>();
  const sessionPaths = new Set<string>();
  for (const path of files.keys()) {
    if (path === "manifest.json") continue;
    const parts = path.split("/");
    if (parts.length === 2 && parts[0] === "sessions" && /^[^/]+\.jsonl$/.test(path.slice(9))) {
      sessionPaths.add(path);
    } else if (parts.length === 3 && parts[0] === "attachments") {
      if (!ATTACHMENT_NAME.test(parts[2]!)) return fail("invalid_path", path), report();
      if ((files.get(path)?.length ?? 0) > LIMITS.attachmentBytes) return fail("file_too_large", path), report();
      const set = attachments.get(parts[1]!) ?? new Set<string>();
      set.add(parts[2]!);
      attachments.set(parts[1]!, set);
    } else {
      return fail("unexpected_file", path), report();
    }
  }
  for (const entry of raw) {
    if (entry.type !== "5") continue;
    const dir = entry.path.replace(/\/$/, "");
    const ok = dir === "sessions" || dir === "attachments" || /^attachments\/[^/]+$/.test(dir);
    if (!ok) return fail("unexpected_file", entry.path), report();
  }

  // The manifest.
  let manifest: any;
  try {
    manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(firstFile.data));
  } catch {
    return fail("invalid_manifest_json", "manifest.json"), report();
  }
  if (isObject(manifest)) {
    if (manifest.format !== undefined && manifest.format !== "perry-import-v1") fail("unsupported_format", "format");
    else if (manifest.harness !== undefined && manifest.harness !== "pi") fail("unsupported_harness", "harness");
    else if (manifest.session_format !== undefined && manifest.session_format !== "pi-session-v3") {
      fail("unsupported_session_format", "session_format");
    }
    if (errors.length > 0) return report();
  }
  if (!(validateManifestSchema as (data: unknown) => boolean)(manifest)) {
    const first = validateManifestSchema.errors?.[0];
    return fail("invalid_manifest", first ? `${first.instancePath} ${first.message}` : "manifest.json"), report();
  }

  const projectKeys = new Set<string>();
  const projectOf = new Map<string, string>();
  for (const [i, p] of manifest.projects.entries()) {
    if (projectKeys.has(p.key)) fail("duplicate_key", `projects[${i}].key`);
    projectKeys.add(p.key);
  }
  const threadsByKey = new Map<string, any>();
  for (const [i, t] of manifest.threads.entries()) {
    const at = `threads[${i}]`;
    if (threadsByKey.has(t.key)) fail("duplicate_key", `${at}.key`);
    if (!projectKeys.has(t.project_key)) fail("invalid_reference", `${at}.project_key`);
    if (t.parent_key !== null) {
      const parent = threadsByKey.get(t.parent_key);
      if (!parent) {
        const later = manifest.threads.some((x: any) => x.key === t.parent_key);
        fail(later ? "invalid_order" : "invalid_reference", `${at}.parent_key`);
      } else if (!["root", "fork"].includes(parent.kind) || parent.project_key !== t.project_key) {
        fail("invalid_thread_relation", `${at}.parent_key`);
      }
    }
    if (t.file !== `sessions/${t.key}.jsonl`) fail("invalid_manifest", `${at}.file`);
    if (Date.parse(t.updated_at) < Date.parse(t.created_at)) fail("invalid_timestamp", `${at}.updated_at`);
    threadsByKey.set(t.key, t);
    projectOf.set(t.key, t.project_key);
  }
  const attachmentCount = [...attachments.values()].reduce((n, s) => n + s.size, 0);
  if (manifest.counts.projects !== manifest.projects.length) fail("count_mismatch", "counts.projects");
  if (manifest.counts.threads !== manifest.threads.length) fail("count_mismatch", "counts.threads");
  if (manifest.counts.attachments !== attachmentCount) fail("count_mismatch", "counts.attachments");
  for (const t of manifest.threads) if (!files.has(t.file)) fail("missing_session", t.file);
  for (const path of sessionPaths) {
    if (!manifest.threads.some((t: any) => t.file === path)) fail("unexpected_file", path);
  }
  for (const key of attachments.keys()) if (!threadsByKey.has(key)) fail("unexpected_file", `attachments/${key}`);
  if (errors.length > 0) return report();

  // The session files.
  const maxLine = opts.maxLineBytes ?? LIMITS.lineBytes;
  const headerIds = new Set<string>();
  const lines = new Map<string, string[]>();
  const delegateCalls = new Map<string, Map<string, number>>();
  const refs: { thread: string; row: number; key: string; name: string; where: string }[] = [];
  let currentRow = 0;
  for (const thread of manifest.threads) {
    const text = new TextDecoder().decode(files.get(thread.file)!);
    const rows = text.split("\n");
    if (rows[rows.length - 1] === "") rows.pop();
    lines.set(thread.key, rows);
    const at = (n: number) => `${thread.file}:${n}`;
    const entryIds = new Set<string>();
    const callIds = new Set<string>();
    const open = new Set<string>();
    const delegates = new Map<string, number>();
    delegateCalls.set(thread.key, delegates);
    let previousId: string | null = null;
    let titled = false;
    for (const [index, row] of rows.entries()) {
      const n = index + 1;
      currentRow = index;
      if (new TextEncoder().encode(row).length > maxLine) { fail("line_too_large", at(n)); continue; }
      let value: any;
      try { value = JSON.parse(row); } catch { fail("invalid_session_json", at(n)); continue; }
      if (row === "" || !isObject(value)) { fail("invalid_session_json", at(n)); continue; }
      if (index === 0) {
        const ok =
          value.type === "session" && value.version === 3 && typeof value.id === "string" &&
          value.id.length <= 128 && SESSION_ID.test(value.id) && typeof value.timestamp === "string" &&
          TIME.test(value.timestamp) && typeof value.cwd === "string" &&
          (value.parentSession === undefined || typeof value.parentSession === "string");
        if (!ok) { fail("invalid_session_header", at(n)); continue; }
        if (headerIds.has(value.id)) fail("duplicate_session_id", at(n));
        headerIds.add(value.id);
        continue;
      }
      const kinds = ["message", "session_info", "model_change", "thinking_level_change", "label", "usage", "compaction", "branch_summary", "custom", "custom_message", "context_edit"];
      if (!kinds.includes(value.type) || typeof value.id !== "string" || !ENTRY_ID.test(value.id) ||
          typeof value.timestamp !== "string" || !TIME.test(value.timestamp)) {
        fail("invalid_entry", at(n)); continue;
      }
      if (entryIds.has(value.id)) fail("duplicate_entry_id", at(n));
      if (value.parentId !== previousId) fail("invalid_parent_chain", at(n));
      entryIds.add(value.id);
      previousId = value.id;
      checkEntry(value, at(n));
    }
    if (!titled) fail("invalid_entry", `${thread.file}: no session_info with a name`);

    function checkEntry(e: any, where: string): void {
      const str = (...keys: string[]) => keys.every((k) => typeof e[k] === "string");
      switch (e.type) {
        case "session_info":
          if (typeof e.name !== "string" || e.name === "") fail("invalid_entry", where);
          else titled = true;
          break;
        case "model_change": if (!str("provider", "modelId")) fail("invalid_entry", where); break;
        case "thinking_level_change": if (!str("thinkingLevel")) fail("invalid_entry", where); break;
        case "label": if (!str("targetId") || !(e.label === null || typeof e.label === "string")) fail("invalid_entry", where); break;
        case "usage": if (!str("kind", "provider", "model") || !usageIsComplete(e.usage)) fail("invalid_entry", where); break;
        case "compaction":
          if (!str("summary") || typeof e.tokensBefore !== "number" || typeof e.firstKeptEntryId !== "string" ||
              e.firstKeptEntryId === e.id || !entryIds.has(e.firstKeptEntryId)) fail("invalid_entry", where);
          break;
        case "branch_summary": if (!str("fromId", "summary")) fail("invalid_entry", where); break;
        case "custom": if (!str("customType")) fail("invalid_entry", where); break;
        case "custom_message":
          if (!str("customType") || typeof e.display !== "boolean" ||
              !(typeof e.content === "string" || Array.isArray(e.content))) fail("invalid_entry", where);
          else checkContent(e.content, where, true);
          break;
        case "context_edit":
          if (!str("targetId") || !(e.replacement === null || (isObject(e.replacement) && "content" in e.replacement))) {
            fail("invalid_entry", where);
          }
          break;
        case "message": checkMessage(e.message, where); break;
      }
    }

    function checkContent(content: any, where: string, allowImages: boolean): void {
      if (typeof content === "string") return checkRefs(content, where);
      for (const block of content) {
        if (!isObject(block)) { fail("invalid_message", where); continue; }
        if (block.type === "text") {
          if (typeof block.text !== "string") fail("invalid_message", where);
          else checkRefs(block.text, where);
        } else if (block.type === "image") {
          const okType = ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(block.mimeType);
          if (!allowImages || !okType || typeof block.data !== "string" || block.data === "" || !BASE64.test(block.data)) {
            fail("invalid_image", where);
          }
        } else {
          fail("invalid_message", where);
        }
      }
    }

    function checkRefs(text: string, where: string): void {
      // The key rule depends on the copied part of the file. It is checked after all files are read.
      for (const match of text.matchAll(REF)) refs.push({ thread: thread.key, row: currentRow, key: match[1]!, name: match[2]!, where });
      const marks = text.split("<perry-import://").length - 1;
      const good = [...text.matchAll(REF)].length;
      if (marks !== good) fail("invalid_attachment_ref", where);
    }

    function checkMessage(m: any, where: string): void {
      if (!isObject(m)) return fail("invalid_message", where);
      const role = m.role;
      if (!["user", "assistant", "toolResult", "bashExecution", "system"].includes(role)) return fail("invalid_message", where);
      if (role !== "system" && typeof m.timestamp !== "number") return fail("invalid_message", where);
      if (role === "user") {
        if (typeof m.content === "string") checkRefs(m.content, where);
        else if (Array.isArray(m.content)) checkContent(m.content, where, true);
        else fail("invalid_message", where);
      } else if (role === "assistant") {
        const ok =
          Array.isArray(m.content) && ["api", "provider", "model"].every((k) => typeof m[k] === "string") &&
          usageIsComplete(m.usage) && ["stop", "length", "toolUse", "error", "aborted"].includes(m.stopReason);
        if (!ok) return fail("invalid_message", where);
        for (const block of m.content) {
          if (!isObject(block)) { fail("invalid_message", where); continue; }
          if (block.type === "text" && typeof block.text === "string") continue;
          if (block.type === "thinking" && typeof block.thinking === "string") continue;
          if (block.type === "toolCall") {
            const idOk = typeof block.id === "string" && block.id.length >= 1 && block.id.length <= 256 &&
              !/[\u0000-\u001f\u007f-\u009f]/.test(block.id);
            if (!idOk || typeof block.name !== "string" || !isObject(block.arguments) || callIds.has(block.id)) {
              fail("invalid_tool_call", where); continue;
            }
            callIds.add(block.id);
            open.add(block.id);
            if (block.name === "delegate") delegates.set(block.id, (delegates.get(block.id) ?? 0) + 1);
            continue;
          }
          fail("invalid_message", where);
        }
      } else if (role === "toolResult") {
        const ok = typeof m.toolCallId === "string" && typeof m.toolName === "string" &&
          Array.isArray(m.content) && typeof m.isError === "boolean";
        if (!ok) return fail("invalid_message", where);
        checkContent(m.content, where, true);
        if (open.has(m.toolCallId)) open.delete(m.toolCallId);
        else warnings.push(`unmatched_tool_result ${where}`);
      } else if (role === "bashExecution") {
        const ok = typeof m.command === "string" && typeof m.output === "string" &&
          (m.exitCode === undefined || m.exitCode === null || typeof m.exitCode === "number");
        if (!ok) fail("invalid_message", where);
      }
    }
    for (const id of open) warnings.push(`unmatched_tool_call ${thread.file} ${id}`);
  }

  // Delegates and forks.
  const copiedEnd = new Map<string, number>(); // child key -> index of its last copied row
  for (const [i, thread] of manifest.threads.entries()) {
    if (thread.kind === "delegate") {
      if (delegateCalls.get(thread.parent_key)?.get(thread.parent_tool_call_id) !== 1) {
        fail("invalid_tool_call", `threads[${i}].parent_tool_call_id`);
      }
    }
    if (thread.kind === "side_chat" || thread.kind === "fork") {
      const mine = lines.get(thread.key)!;
      const theirs = lines.get(thread.parent_key)!;
      const find = (rows: string[]) => rows.findIndex((r) => { try { return JSON.parse(r).id === thread.fork_entry_id; } catch { return false; } });
      const a = find(mine);
      const b = find(theirs);
      if (a < 1 || a !== b) { fail("invalid_fork", `threads[${i}].fork_entry_id`); continue; }
      for (let k = 1; k <= a; k++) if (mine[k] !== theirs[k]) fail("invalid_fork", `${thread.file}:${k + 1}`);
      copiedEnd.set(thread.key, a);
    }
  }

  // References to attachments (section 4.8). A line of the copied part of a child is the same line as
  // in the parent, so it is valid when it is valid there. Any other line can name only its own thread.
  const refValid = (threadKey: string, row: number, key: string, name: string): boolean => {
    const end = copiedEnd.get(threadKey);
    if (end !== undefined && row <= end) return refValid(threadsByKey.get(threadKey).parent_key, row, key, name);
    return key === threadKey && attachments.get(key)?.has(name) === true;
  };
  for (const r of refs) if (!refValid(r.thread, r.row, r.key, r.name)) fail("invalid_attachment_ref", r.where);
  return report();
}

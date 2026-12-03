import { readFileSync } from "node:fs";
import type { AttachmentStore } from "../reader/attachments.ts";
import type { T3Item, T3Run, T3Thread } from "../reader/t3.ts";
import { SessionBuilder, ZERO_USAGE, type Entry, type SourceOrdinal } from "./builder.ts";
import { DEFAULT_COMPACTION, planCompaction, type CompactionOptions } from "./compaction.ts";
import { maskValue, type MaskStats } from "./mask.ts";
import {
  byteLength, capText, clip, isoTime, neutralizeRefs, sha, stripControl,
} from "./util.ts";

/** The limits of the conversion. They follow the format and the research. */
export const LIMITS = {
  toolResultBytes: 50 * 1024,
  textBytes: 256 * 1024,
  userImageBytes: 5 * 1024 * 1024,
  toolImageBytes: 1024 * 1024,
  attachmentBytes: 25 * 1024 * 1024,
  lineBytes: 7_500_000,
};

export const DEFAULT_CONTEXT_WINDOW = 200_000;

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const HIDDEN_RUNS = new Set(["rolled_back", "queued", "cancelled"]);
const ACTIVE = new Set(["running", "preparing", "starting", "waiting", "pending"]);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export class ConvertError extends Error {}

const DEFAULT_NOTE =
  "This thread comes from T3 Code. An import tool converted it. " +
  "Paths in old tool calls name files on another machine. Tool calls in the history can name tools that you do not have. " +
  "Thinking blocks and exact tool schemas are not kept.";

export interface AttachmentOut {
  /** The name in `attachments/<key>/<name>`. */
  name: string;
  sourcePath: string;
  size: number;
}

export interface DelegateCall {
  childThreadId: string;
  toolCallId: string;
}

export interface ConvertOptions {
  contextWindow?: number;
  compaction?: Partial<Omit<CompactionOptions, "contextWindow">>;
  /** Mask common secret patterns in the text. The counts go into this object. */
  mask?: MaskStats;
}

/** A thread that the tool attaches to this thread with a `delegate` call that it adds. */
export interface SyntheticDelegate {
  childThreadId: string;
  /** The title of the child, as the call shows it. */
  title: string;
  /** The old parent of the child in T3. */
  oldParentTitle: string;
}

export interface ConvertInput {
  thread: T3Thread;
  /** The key of the thread in the manifest. */
  key: string;
  runs: T3Run[];
  items: T3Item[];
  attachments: AttachmentStore;
  options?: ConvertOptions;
  /** For a fork or a side chat: the lines of the parent file after the header, up to the fork entry. */
  prefixLines?: string[];
  /** A reference to an attachment in an item up to this ordinal becomes a text note. A child copies these lines. */
  refCutoff?: number;
  /** Children that get a `delegate` call that the tool adds at the end of the file. */
  syntheticDelegates?: SyntheticDelegate[];
  /** The text of the first note of the file. */
  note?: string;
}

export interface ConvertResult {
  sessionId: string;
  /** The text of the session file. Each line ends with a line feed. */
  jsonl: string;
  attachments: AttachmentOut[];
  warnings: string[];
  delegateCalls: DelegateCall[];
  /** The calls that the tool added for `syntheticDelegates`. */
  syntheticCalls: DelegateCall[];
  entryCount: number;
  /** The lines of the file after the header. The copied lines come first. */
  lines: string[];
  /** The id of each entry, in the order of `lines`. */
  entryIds: string[];
  /** The place of each entry in the source thread, in the order of `lines`. */
  entryOrdinals: SourceOrdinal[];
}

interface ImageData {
  mimeType: string;
  data: string;
}

interface ToolOutput {
  text: string;
  images: ImageData[];
  /** The output itself says that the tool failed (an `isError` flag, as in MCP results). */
  isError?: boolean;
}

function normalizeMime(mime: unknown): string | null {
  if (typeof mime !== "string") return null;
  const lower = mime.toLowerCase().trim();
  const fixed = lower === "image/jpg" ? "image/jpeg" : lower;
  return IMAGE_TYPES.has(fixed) ? fixed : null;
}

function imageFromBlock(block: any): ImageData | null {
  const data = block?.source?.data ?? block?.data;
  const mime = normalizeMime(block?.source?.media_type ?? block?.mimeType ?? block?.mime_type);
  if (typeof data !== "string" || mime === null) return null;
  return { mimeType: mime, data: data.replace(/\s+/g, "") };
}

/** Get the text and the images from the output of a T3 tool item. */
export function extractOutput(output: unknown): ToolOutput {
  const result: ToolOutput = { text: "", images: [] };
  const texts: string[] = [];
  const addBlocks = (blocks: unknown[]) => {
    for (const block of blocks) {
      if (typeof block === "string") texts.push(block);
      else if (block && typeof block === "object") {
        const b = block as any;
        if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
        else if (b.type === "image") {
          const image = imageFromBlock(b);
          if (image) result.images.push(image);
          else texts.push("[image omitted: unknown image format]");
        } else if (b.type === "tool_reference") texts.push(`[tool reference: ${String(b.tool_name ?? b.name ?? "")}]`);
        else texts.push(JSON.stringify(b));
      }
    }
  };
  const visit = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (typeof value === "string") texts.push(value);
    else if (Array.isArray(value)) addBlocks(value);
    else if (typeof value === "object") {
      const o = value as any;
      if (o.isError === true || o.is_error === true) result.isError = true;
      if (o.content !== undefined && o.content !== null) visit(o.content);
      else if (typeof o.file?.content === "string") texts.push(o.file.content);
      else if (typeof o.text === "string") texts.push(o.text);
      else texts.push(JSON.stringify(o));
    } else texts.push(String(value));
  };
  visit(output);
  result.text = texts.join("\n");
  return result;
}

class Converter {
  readonly builder: SessionBuilder;
  readonly warnings: string[] = [];
  readonly attachments: AttachmentOut[] = [];
  readonly delegateCalls: DelegateCall[] = [];
  readonly syntheticCalls: DelegateCall[] = [];
  private readonly callIds = new Set<string>();
  private readonly runById: Map<string, T3Run>;
  private blocks: any[] = [];
  private bufferTime = "";
  private bufferOrdinal = -1;
  private refNotes = 0;
  private bufferProvider = "";
  private bufferModel = "";
  private cuts = 0;
  private omittedImages = 0;
  private missingFiles = 0;
  private skippedBig = 0;

  constructor(private readonly input: ConvertInput) {
    this.builder = new SessionBuilder(input.thread.id, (input.prefixLines ?? []).map((l) => JSON.parse(l) as Entry));
    this.runById = new Map(input.runs.map((r) => [r.id, r]));
  }

  private get thread(): T3Thread {
    return this.input.thread;
  }

  private time(item: T3Item): string {
    const p = item.payload;
    return isoTime(p.completedAt ?? p.startedAt ?? item.updatedAt, this.thread.createdAt);
  }

  private ms(iso: string): number {
    return Date.parse(iso);
  }

  private text(value: string, maxBytes = LIMITS.textBytes): string {
    const capped = capText(neutralizeRefs(value), maxBytes);
    if (capped.cut) this.cuts++;
    return capped.text;
  }

  /** Cut each long string inside the arguments of a tool call. */
  private capArgs(value: unknown): any {
    if (typeof value === "string") {
      const capped = capText(value, LIMITS.toolResultBytes);
      if (capped.cut) this.cuts++;
      return capped.text;
    }
    if (Array.isArray(value)) return value.map((v) => this.capArgs(v));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.capArgs(v)]));
    }
    return value;
  }

  private included(item: T3Item): boolean {
    if (ACTIVE.has(item.status)) return false;
    if (item.runId === null) return true;
    const run = this.runById.get(item.runId);
    if (!run) return true;
    return !HIDDEN_RUNS.has(run.status) && !ACTIVE.has(run.status);
  }

  private who(item: T3Item): { provider: string; model: string } {
    const run = item.runId ? this.runById.get(item.runId) : undefined;
    const provider = run?.provider ?? this.thread.provider;
    const model = run?.model ?? this.thread.model ?? "unknown";
    return { provider: `t3-${provider}`, model };
  }

  private flush(stop: "stop" | "toolUse"): void {
    if (this.blocks.length === 0) return;
    const time = this.bufferTime;
    const saved = this.builder.ordinal;
    this.builder.ordinal = this.bufferOrdinal;
    this.builder.add("message", {
      message: {
        role: "assistant",
        content: this.blocks,
        api: "t3-import",
        provider: this.bufferProvider,
        model: this.bufferModel,
        usage: structuredClone(ZERO_USAGE),
        stopReason: stop,
        timestamp: this.ms(time),
      },
    }, time);
    this.builder.ordinal = saved;
    this.blocks = [];
  }

  private startBuffer(item: T3Item): void {
    this.bufferOrdinal = item.ordinal;
    if (this.blocks.length > 0) return;
    const w = this.who(item);
    this.bufferTime = this.time(item);
    this.bufferProvider = w.provider;
    this.bufferModel = w.model;
  }

  private callId(item: T3Item): string {
    const native = item.payload.nativeItemRef?.nativeId;
    const usable =
      typeof native === "string" && native.length > 0 && native.length <= 200 &&
      !/[\u0000-\u001f\u007f-\u009f]/.test(native) && !this.callIds.has(native);
    const id = usable ? native : `t3-${sha(item.id).slice(0, 24)}`;
    if (this.callIds.has(id)) throw new ConvertError(`Two tool calls have the same id in one thread (${item.id}).`);
    this.callIds.add(id);
    return id;
  }

  private toolImages(images: ImageData[]): any[] {
    const blocks: any[] = [];
    for (const image of images) {
      const decoded = Math.floor((image.data.length * 3) / 4);
      if (!BASE64.test(image.data) || image.data === "") {
        this.omittedImages++;
        blocks.push({ type: "text", text: "[image omitted: the data is not valid]" });
      } else if (decoded > LIMITS.toolImageBytes) {
        this.omittedImages++;
        blocks.push({ type: "text", text: `[image omitted: ${decoded} bytes, over the limit of the import]` });
      } else {
        blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
      }
    }
    return blocks;
  }

  /** Write a tool call and its result. */
  private tool(item: T3Item, name: string, args: Record<string, unknown>, out: ToolOutput, isError: boolean): string {
    this.startBuffer(item);
    const id = this.callId(item);
    this.blocks.push({ type: "toolCall", id, name, arguments: this.capArgs(args) });
    this.flush("toolUse");
    const capped = capText(neutralizeRefs(out.text), LIMITS.toolResultBytes);
    if (capped.cut) this.cuts++;
    const content: any[] = [];
    if (capped.text !== "") content.push({ type: "text", text: capped.text });
    content.push(...this.toolImages(out.images));
    if (content.length === 0) content.push({ type: "text", text: "(no output)" });
    const time = this.time(item);
    this.builder.add("message", {
      message: {
        role: "toolResult", toolCallId: id, toolName: name, content, isError, timestamp: this.ms(time),
      },
    }, time);
    return id;
  }

  private failed(item: T3Item): boolean {
    return ["failed", "cancelled", "interrupted"].includes(item.status);
  }

  private userMessage(item: T3Item): void {
    this.flush("stop");
    const p = item.payload;
    const content: any[] = [];
    const parts: string[] = [];
    if (typeof p.text === "string" && p.text !== "") parts.push(this.text(p.text));
    const seen = new Set<string>();
    const place = (att: any) => {
      if (!att || typeof att !== "object" || typeof att.id !== "string" || seen.has(att.id)) return;
      seen.add(att.id);
      const label = clip(stripControl(String(att.name ?? att.id)).replace(/[<>]/g, "_"), 120) || "file";
      const found = this.input.attachments.find(att.id);
      const copied = this.input.refCutoff !== undefined && item.ordinal <= this.input.refCutoff;
      if (!found) {
        this.missingFiles++;
        parts.push(`[attachment not available: ${label}]`);
        return;
      }
      const mime = normalizeMime(att.mimeType);
      if (att.type === "image" && mime !== null) {
        if (found.size > LIMITS.userImageBytes) {
          this.skippedBig++;
          parts.push(`[image omitted: ${label}, ${found.size} bytes, over the limit of 5 MiB]`);
          return;
        }
        content.push({ type: "image", data: readFileSync(found.path).toString("base64"), mimeType: mime });
        return;
      }
      if (found.size > LIMITS.attachmentBytes) {
        this.skippedBig++;
        parts.push(`[file omitted: ${label}, ${found.size} bytes, over the limit of 25 MiB]`);
        return;
      }
      if (copied) {
        // A child file copies this line. A reference to an attachment of this thread would be wrong there.
        this.refNotes++;
        parts.push(`[attachment not included, because a child thread copies this message: ${label}]`);
        return;
      }
      const name = this.attachmentName(label);
      this.attachments.push({ name, sourcePath: found.path, size: found.size });
      parts.push(`Attached file: ${label}\n<perry-import://attachments/${this.input.key}/${name}>`);
    };
    for (const att of Array.isArray(p.attachments) ? p.attachments : []) place(att);
    for (const rec of Array.isArray(p.context?.records) ? p.context.records : []) {
      if (!rec || typeof rec !== "object") continue;
      const label = clip(stripControl(String(rec.label ?? rec.name ?? "")), 200);
      if (typeof rec.attachmentId === "string") {
        place({ id: rec.attachmentId, name: rec.name ?? rec.label, mimeType: rec.mimeType, type: "file" });
      } else {
        // Keep the text of the record (for example a review comment), not only its label.
        const body = ["text", "content", "body", "comment", "summary", "message"]
          .map((k) => rec[k])
          .filter((v): v is string => typeof v === "string" && v.trim() !== "")
          .map((v) => this.text(v))
          .join("\n");
        if (label !== "" || body !== "") {
          parts.push(`[context: ${String(rec.kind ?? "note")}${label !== "" ? ` ${label}` : ""}]${body !== "" ? `\n${body}` : ""}`);
        }
      }
    }
    const time = this.time(item);
    const text = parts.join("\n\n");
    let value: any;
    if (content.length === 0) value = text;
    else value = [...(text !== "" ? [{ type: "text", text }] : []), ...content];
    if (value === "" ) value = "(empty message)";
    this.builder.add("message", { message: { role: "user", content: value, timestamp: this.ms(time) } }, time);
  }

  private attachmentName(label: string): string {
    const safe = label.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+/, "");
    const dot = safe.lastIndexOf(".");
    const ext = dot > 0 ? safe.slice(dot).slice(0, 16) : "";
    // The name must fit in the 100 byte name field of a tar header, with the number and the extension.
    const base = (dot > 0 ? safe.slice(0, dot) : safe).slice(0, 70) || "file";
    return `${this.attachments.length + 1}_${base}${ext}`;
  }

  private fileChange(item: T3Item): void {
    const p = item.payload;
    const changes = Array.isArray(p.changes) ? p.changes : [];
    const path = typeof p.fileName === "string" && p.fileName !== "" ? p.fileName : changes[0]?.path;
    const hasNew = typeof p.newStr === "string";
    const hasOld = typeof p.oldStr === "string" && p.oldStr !== "";
    const failed = this.failed(item);
    const result: ToolOutput = { text: failed ? "The change failed." : "ok", images: [] };
    if (typeof path === "string" && hasOld && hasNew) {
      this.tool(item, "edit", { path, oldText: p.oldStr, newText: p.newStr }, result, failed);
    } else if (typeof path === "string" && hasNew) {
      this.tool(item, "write", { path, content: p.newStr }, result, failed);
    } else if (typeof p.diffStr === "string" || changes.length > 0) {
      const files = changes.map((c: any) => c?.path).filter((f: unknown) => typeof f === "string");
      if (files.length === 0 && typeof path === "string") files.push(path);
      this.tool(item, "apply_patch", { files, diff: typeof p.diffStr === "string" ? p.diffStr : "" }, result, failed);
    }
  }

  private dynamicTool(item: T3Item): void {
    const p = item.payload;
    const toolName = typeof p.toolName === "string" && p.toolName !== "" ? p.toolName : "tool";
    const input = p.input && typeof p.input === "object" && !Array.isArray(p.input) ? p.input : { value: p.input ?? null };
    const out = extractOutput(p.output);
    if (toolName.toLowerCase() === "read") {
      const path = input.file_path ?? input.path ?? input.filePath;
      const args: Record<string, unknown> = { path: typeof path === "string" ? path : "" };
      if (typeof input.offset === "number") args.offset = input.offset;
      if (typeof input.limit === "number") args.limit = input.limit;
      this.tool(item, "read", args, out, this.failed(item) || out.isError === true);
    } else {
      this.tool(item, toolName, input, out, this.failed(item) || out.isError === true);
    }
  }

  private searches(item: T3Item): void {
    const p = item.payload;
    const results = Array.isArray(p.results) ? p.results : [];
    if (item.type === "web_search") {
      const text = results.map((r: any) => `${String(r?.url ?? "")} ${String(r?.snippet ?? "")}`.trim()).join("\n");
      this.tool(item, "web_search", { queries: Array.isArray(p.patterns) ? p.patterns : [] }, { text, images: [] }, this.failed(item));
    } else {
      const text = results.map((r: any) => `${String(r?.fileName ?? "")}: ${String(r?.preview ?? "")}`.trim()).join("\n");
      this.tool(item, "file_search", { pattern: String(p.pattern ?? "") }, { text, images: [] }, this.failed(item));
    }
  }

  private userInput(item: T3Item): void {
    const p = item.payload;
    const answers = p.questionAnswer?.answers;
    if (!answers || typeof answers !== "object") return;
    const names = p.questionAnswer?.questionTextById ?? {};
    const lines = Object.entries(answers).map(([id, a]) => {
      const answer = typeof a === "string" ? a : JSON.stringify(a);
      return `${String(names[id] ?? id)}: ${answer}`;
    });
    this.tool(item, "ask_user", { questions: Array.isArray(p.questions) ? p.questions : [] }, { text: lines.join("\n"), images: [] }, false);
  }

  run(): void {
    const { thread } = this.input;
    const created = isoTime(thread.createdAt, thread.createdAt);
    this.builder.add("session_info", { name: clip(stripControl(thread.title), 1024) || "Untitled thread" }, created);
    this.builder.add("custom_message", {
      customType: "t3-import",
      display: true,
      content: this.input.note ?? DEFAULT_NOTE,
    }, created);

    for (const item of this.input.items) {
      if (!this.included(item)) continue;
      this.builder.ordinal = item.ordinal;
      const p = item.payload;
      switch (item.type) {
        case "user_message":
          this.userMessage(item);
          break;
        case "assistant_message":
          if (typeof p.text === "string" && p.text !== "") {
            this.startBuffer(item);
            this.blocks.push({ type: "text", text: this.text(p.text) });
          }
          break;
        case "reasoning":
          if (typeof p.text === "string" && p.text !== "") {
            this.startBuffer(item);
            this.blocks.push({ type: "thinking", thinking: this.text(p.text) });
          }
          break;
        case "command_execution": {
          const exit = typeof p.exitCode === "number" ? p.exitCode : null;
          const isError = this.failed(item) || (exit !== null && exit !== 0);
          this.tool(item, "bash", { command: String(p.input ?? "") }, { text: String(p.output ?? ""), images: [] }, isError);
          break;
        }
        case "file_change":
          this.fileChange(item);
          break;
        case "dynamic_tool":
          this.dynamicTool(item);
          break;
        case "web_search":
        case "file_search":
          this.searches(item);
          break;
        case "subagent": {
          const id = this.tool(
            item,
            "delegate",
            { task: String(p.prompt ?? ""), title: typeof p.title === "string" ? p.title : "" },
            { text: typeof p.result === "string" && p.result !== "" ? p.result : "(the delegate gave no result)", images: [] },
            item.status === "failed",
          );
          if (typeof p.childThreadId === "string") this.delegateCalls.push({ childThreadId: p.childThreadId, toolCallId: id });
          break;
        }
        case "user_input_request":
          this.userInput(item);
          break;
        case "handoff":
          if (typeof p.summary === "string" && p.summary !== "") {
            this.flush("stop");
            const time = this.time(item);
            this.builder.add("custom_message", { customType: "t3-handoff", display: true, content: this.text(p.summary) }, time);
          }
          break;
        default:
          break; // T3 internal items are not model history.
      }
    }
    this.flush("stop");
    this.builder.ordinal = null;
    this.addSyntheticDelegates();
    this.addWarnings();
  }

  /** Add a `delegate` call and its result for each child that has no call in this file. */
  private addSyntheticDelegates(): void {
    for (const child of this.input.syntheticDelegates ?? []) {
      const last = this.builder.entries[this.builder.entries.length - 1]!;
      const time = isoTime(last.timestamp, this.thread.createdAt);
      let id = `t3-link-${sha(child.childThreadId).slice(0, 24)}`;
      for (let n = 2; this.callIds.has(id); n++) id = `t3-link-${sha(child.childThreadId).slice(0, 20)}-${n}`;
      this.callIds.add(id);
      const title = clip(stripControl(child.title), 200);
      this.builder.add("message", {
        message: {
          role: "assistant",
          content: [{
            type: "toolCall", id, name: "delegate",
            arguments: { task: `A thread of T3 Code that was a child of "${clip(stripControl(child.oldParentTitle), 200)}".`, title },
          }],
          api: "t3-import",
          provider: `t3-${this.thread.provider}`,
          model: this.thread.model ?? "unknown",
          usage: structuredClone(ZERO_USAGE),
          stopReason: "toolUse",
          timestamp: this.ms(time),
        },
      }, time);
      this.builder.add("message", {
        message: {
          role: "toolResult", toolCallId: id, toolName: "delegate", isError: false, timestamp: this.ms(time),
          content: [{ type: "text", text: `The import added this link. The thread "${title}" was a child of "${clip(stripControl(child.oldParentTitle), 200)}" in T3. It is a delegate of this thread in Perry.` }],
        },
      }, time);
      this.syntheticCalls.push({ childThreadId: child.childThreadId, toolCallId: id });
    }
  }

  private addWarnings(): void {
    const label = `Thread "${clip(stripControl(this.thread.title), 60)}"`;
    if (this.cuts > 0) this.warnings.push(`${label}: ${this.cuts} long text(s) or tool result(s) were cut.`);
    if (this.omittedImages > 0) this.warnings.push(`${label}: ${this.omittedImages} tool image(s) were replaced by text notes.`);
    if (this.skippedBig > 0) this.warnings.push(`${label}: ${this.skippedBig} file(s) or image(s) were too large and are text notes.`);
    if (this.refNotes > 0) this.warnings.push(`${label}: ${this.refNotes} attachment(s) are text notes, because a fork or a side chat copies the message.`);
    if (this.missingFiles > 0) this.warnings.push(`${label}: ${this.missingFiles} attachment file(s) were not available and are text notes.`);
  }
}

/** Shrink a line that is too long: replace the images with text notes. */
function fitLine(entry: Entry): string {
  let line = JSON.stringify(entry);
  if (byteLength(line) <= LIMITS.lineBytes) return line;
  const content = entry.message?.content ?? entry.content;
  if (Array.isArray(content)) {
    const replaced = content.map((b: any) =>
      b?.type === "image" ? { type: "text", text: "[image omitted: the line was too long]" } : b);
    if (entry.message) entry.message.content = replaced;
    else entry.content = replaced;
    line = JSON.stringify(entry);
  }
  if (byteLength(line) > LIMITS.lineBytes) {
    throw new ConvertError(`An entry of the session is too large (${byteLength(line)} bytes), even after the cut.`);
  }
  return line;
}

/** Convert one root thread of T3 to a pi session file and its attachments. */
export function convertThread(input: ConvertInput): ConvertResult {
  const c = new Converter(input);
  c.run();

  const options = input.options ?? {};
  const plan = planCompaction(c.builder.entries, {
    contextWindow: options.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    ...DEFAULT_COMPACTION,
    ...options.compaction,
  });
  const last = c.builder.entries[c.builder.entries.length - 1]!;
  if (plan) {
    c.builder.ordinal = null;
    c.builder.add("compaction", {
      summary: plan.summary,
      firstKeptEntryId: plan.firstKeptEntryId,
      tokensBefore: plan.tokensBefore,
    }, last.timestamp);
    c.warnings.push(
      `Thread "${clip(stripControl(input.thread.title), 60)}" is long. The tool added a digest, so the model sees only the digest and the last part. The transcript keeps the full history.`,
    );
  }

  const sessionId = `t3-${input.key}`.slice(0, 128);
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: isoTime(input.thread.createdAt, input.thread.createdAt),
    cwd: "/", // Perry replaces it. The path of this machine stays out of the bundle.
  };
  // The copied lines stay as they are, byte for byte. Only the own entries are masked and checked.
  const copied = input.prefixLines ?? [];
  const mask = options.mask;
  const own = c.builder.entries.slice(copied.length).map((entry) => fitLine(mask ? maskValue(entry, mask) : entry));
  const lines = [...copied, ...own];
  return {
    sessionId,
    jsonl: [JSON.stringify(header), ...lines].join("\n") + "\n",
    attachments: c.attachments,
    warnings: c.warnings,
    delegateCalls: c.delegateCalls,
    syntheticCalls: c.syntheticCalls,
    entryCount: c.builder.entries.length,
    lines,
    entryIds: c.builder.entries.map((e) => e.id),
    entryOrdinals: c.builder.ordinals,
  };
}

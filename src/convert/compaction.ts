import type { Entry } from "./builder.ts";
import { clip, estimateTokens } from "./util.ts";

/** A guess of the size of an image in characters (about 1,200 tokens). */
const IMAGE_CHARS = 4800;

function blockChars(block: any): number {
  if (typeof block === "string") return block.length;
  if (!block || typeof block !== "object") return 0;
  switch (block.type) {
    case "text": return String(block.text ?? "").length;
    case "thinking": return String(block.thinking ?? "").length;
    case "image": return IMAGE_CHARS;
    case "toolCall": return String(block.name ?? "").length + JSON.stringify(block.arguments ?? {}).length;
    default: return 0;
  }
}

function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  return Array.isArray(content) ? content.reduce((n: number, b) => n + blockChars(b), 0) : 0;
}

export function entryTokens(entry: Entry): number {
  if (entry.type === "message") {
    const m = entry.message;
    if (m?.role === "bashExecution") return estimateTokens(String(m.command ?? "").length + String(m.output ?? "").length);
    return estimateTokens(contentChars(m?.content));
  }
  if (entry.type === "custom_message") return estimateTokens(contentChars(entry.content));
  return 0;
}

export interface CompactionOptions {
  contextWindow: number;
  /** The share of the window above which the thread gets a digest. */
  threshold: number;
  /** The share of the window that the kept history can use. */
  keep: number;
}

export const DEFAULT_COMPACTION: Omit<CompactionOptions, "contextWindow"> = { threshold: 0.6, keep: 0.25 };

function userText(entry: Entry): string | null {
  const m = entry.type === "message" ? entry.message : null;
  if (m?.role !== "user") return null;
  if (typeof m.content === "string") return m.content;
  return (m.content as any[])
    .filter((b) => b?.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function changedFiles(entries: Entry[]): string[] {
  const files = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
    for (const block of entry.message.content as any[]) {
      if (block?.type !== "toolCall" || !["edit", "write", "apply_patch"].includes(block.name)) continue;
      const a = block.arguments ?? {};
      if (typeof a.path === "string") files.add(a.path);
      if (Array.isArray(a.files)) for (const f of a.files) if (typeof f === "string") files.add(f);
    }
  }
  return [...files];
}

/** The mechanical digest. It is not a model summary. */
export function buildDigest(before: Entry[]): string {
  const texts = before.map(userText).filter((t): t is string => t !== null && t.trim() !== "");
  const lines: string[] = [
    "This is a digest that the import tool made. A model did not write it. The full history is above this entry.",
    "",
  ];
  if (texts.length > 0) {
    lines.push("First user message:", clip(texts[0]!, 1500), "");
    const oneLine = (t: string) => clip(t.replace(/\s+/g, " ").trim(), 200);
    let shown = texts;
    let omitted = 0;
    if (texts.length > 60) {
      shown = [...texts.slice(0, 20), ...texts.slice(-40)];
      omitted = texts.length - 60;
    }
    lines.push(`User messages before the kept history (${texts.length}):`);
    shown.forEach((t, i) => {
      if (omitted > 0 && i === 20) lines.push(`... ${omitted} messages are not listed ...`);
      lines.push(`- ${oneLine(t)}`);
    });
    lines.push("");
  }
  const files = changedFiles(before);
  if (files.length > 0) {
    lines.push(`Files that the agent changed (${files.length}):`);
    for (const f of files.slice(0, 200)) lines.push(`- ${f}`);
    if (files.length > 200) lines.push(`... ${files.length - 200} more files ...`);
  }
  return lines.join("\n").trimEnd();
}

export interface CompactionPlan {
  firstKeptEntryId: string;
  tokensBefore: number;
  summary: string;
}

/**
 * Decide if the thread needs a digest. Return the plan, or `null`.
 * The kept history starts at a user message, so a tool call is never apart from its result.
 */
export function planCompaction(entries: Entry[], options: CompactionOptions): CompactionPlan | null {
  const sizes = entries.map(entryTokens);
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= options.contextWindow * options.threshold) return null;

  // A safe start of the kept history is a user message or an assistant message. An assistant
  // message comes after the results of the calls before it, so no call is apart from its result.
  // This also lets a long single turn (one user message and many tool calls) get a digest.
  const boundaries: number[] = [];
  entries.forEach((e, i) => {
    const role = e.type === "message" ? e.message?.role : null;
    if (role === "user" || role === "assistant") boundaries.push(i);
  });
  if (boundaries.length < 2) return null; // Nothing is before the kept history.

  const budget = options.contextWindow * options.keep;
  const suffix = new Array<number>(entries.length + 1).fill(0);
  for (let i = entries.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1]! + sizes[i]!;
  let start = boundaries[boundaries.length - 1]!;
  for (const b of boundaries) {
    if (suffix[b]! <= budget) {
      start = b;
      break;
    }
  }
  if (start === boundaries[0]) return null;
  return {
    firstKeptEntryId: entries[start]!.id,
    tokensBefore: total,
    summary: buildDigest(entries.slice(0, start)),
  };
}

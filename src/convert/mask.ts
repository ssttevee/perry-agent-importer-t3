/**
 * The mask step. It replaces common patterns of secrets in text with a short mark.
 *
 * Masking is NOT reliable. It finds only the patterns below. A secret that has another form,
 * for example a password in a sentence, stays in the text. Attachment files and images are not
 * masked. Read the bundle before you share it.
 */

export const MASK_WARNING =
  "Masking is not reliable. It finds only common patterns of secrets. Other secrets stay in the bundle. " +
  "Attachment files and images are not masked. Read the bundle before you upload it.";

interface Rule {
  kind: string;
  pattern: RegExp;
  /** Keep the text before the secret (for example a name and a colon). The group 1 is kept. */
  keepPrefix?: boolean;
}

// Order matters: a long, specific pattern goes before a short, general one.
const RULES: Rule[] = [
  {
    kind: "private-key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { kind: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g },
  { kind: "slack-token", pattern: /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "aws-access-key", pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b/g },
  { kind: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "stripe-key", pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { kind: "api-key", pattern: /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{20,}/g },
  { kind: "bearer-token", pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/g, keepPrefix: true },
  { kind: "url-password", pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/gi, keepPrefix: true },
  {
    kind: "assigned-secret",
    // NAME=value or "name": "value", where the name says that the value is a secret.
    pattern:
      /(\b[A-Za-z0-9_.-]*(?:api[_-]?key|secret|token|passwd|password|private[_-]?key|access[_-]?key|auth)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)(?!\[MASKED)[^\s"'`,;&)}\]]{8,}/gi,
    keepPrefix: true,
  },
];

export interface MaskStats {
  /** The number of replaced values for each kind. */
  counts: Map<string, number>;
}

export function newMaskStats(): MaskStats {
  return { counts: new Map() };
}

/** A reference to an attachment. The mask must not change it: a child can copy the line. */
const ATTACHMENT_REF = /<perry-import:\/\/attachments\/[^<>\s]+>/g;

/** Mask one text. References to attachments stay as they are. */
export function maskText(text: string, stats?: MaskStats): string {
  if (!text.includes("<perry-import://")) return maskPlain(text, stats);
  let result = "";
  let last = 0;
  for (const match of text.matchAll(ATTACHMENT_REF)) {
    result += maskPlain(text.slice(last, match.index), stats) + match[0];
    last = match.index + match[0].length;
  }
  return result + maskPlain(text.slice(last), stats);
}

function maskPlain(text: string, stats?: MaskStats): string {
  let result = text;
  for (const rule of RULES) {
    result = result.replace(rule.pattern, (...args) => {
      stats?.counts.set(rule.kind, (stats.counts.get(rule.kind) ?? 0) + 1);
      const mark = `[MASKED:${rule.kind}]`;
      return rule.keepPrefix ? `${args[1] as string}${mark}` : mark;
    });
  }
  return result;
}

/** Keys of an entry or of a message that hold ids, not text. The mask leaves them as they are. */
const STRUCTURAL_KEYS = new Set([
  "id", "parentId", "toolCallId", "firstKeptEntryId", "targetId", "fromId", "type", "role",
  "api", "provider", "model", "modelId", "mimeType", "stopReason", "customType", "toolName", "timestamp",
]);

/**
 * Mask all strings in an entry of a session file. Ids and other structural fields stay. The data
 * of an image stays. The arguments of a tool call and all text are masked. Return a new value.
 */
export function maskValue<T>(value: T, stats?: MaskStats, depth = 0, block = false): T {
  if (typeof value === "string") return maskText(value, stats) as T;
  if (Array.isArray(value)) return value.map((v) => maskValue(v, stats, depth + 1, true)) as T;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    const isImage = o.type === "image";
    // Depth 0 is the entry, depth 1 the message, and a block of a content array.
    const structural = depth <= 1 || block;
    return Object.fromEntries(
      Object.entries(o).map(([k, v]) => {
        if (structural && STRUCTURAL_KEYS.has(k)) return [k, v];
        if (isImage && k === "data") return [k, v];
        return [k, maskValue(v, stats, depth + 1, false)];
      }),
    ) as T;
  }
  return value;
}

export function describeMask(stats: MaskStats): string {
  const total = [...stats.counts.values()].reduce((a, b) => a + b, 0);
  if (total === 0) return "The mask step found no value to replace.";
  const kinds = [...stats.counts.entries()].sort().map(([k, n]) => `${k}: ${n}`).join(", ");
  return `The mask step replaced ${total} value(s) (${kinds}).`;
}

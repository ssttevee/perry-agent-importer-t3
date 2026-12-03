import { createHash } from "node:crypto";

const encoder = new TextEncoder();

export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

export function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Make a key of the manifest (`^[a-z0-9][a-z0-9_-]{0,63}$`) from an id of the source. */
export function makeKey(prefix: string, id: string, taken: Set<string>): string {
  let base = id.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+/, "");
  if (base === "") base = sha(id).slice(0, 12);
  base = base.replace(/[-_]+$/, "") || sha(id).slice(0, 12);
  let key = `${prefix}-${base}`.slice(0, 64).replace(/[-_]+$/, "");
  for (let n = 2; taken.has(key); n++) {
    const suffix = `-${n}`;
    key = `${prefix}-${base}`.slice(0, 64 - suffix.length).replace(/[-_]+$/, "") + suffix;
  }
  taken.add(key);
  return key;
}

/** Cut a text to a number of code points. */
export function clip(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join("");
}

/** Remove control characters, as a title and a name must not have them. */
export function stripControl(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
}

/** A reference to an attachment has an exact form. A text of the source must not look like one. */
export function neutralizeRefs(text: string): string {
  return text.replaceAll("<perry-import://", "<perry-import: //");
}

export interface Capped {
  text: string;
  cut: boolean;
}

/** Cut a text to a number of bytes (UTF-8), and add a note when the text is cut. */
export function capText(text: string, maxBytes: number): Capped {
  if (text.length * 3 <= maxBytes || byteLength(text) <= maxBytes) return { text, cut: false };
  const bytes = encoder.encode(text);
  let end = maxBytes;
  // Do not cut in the middle of a character: move back to the start of a code point.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  const kept = new TextDecoder().decode(bytes.subarray(0, end));
  const removed = bytes.length - end;
  return { text: `${kept}\n[output cut by the import: ${removed} bytes removed]`, cut: true };
}

/** An ISO time with a `Z` zone and milliseconds, or the fallback when the input is not a time. */
export function isoTime(value: unknown, fallback: string): string {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (Number.isFinite(ms)) return new Date(ms).toISOString();
  const fb = Date.parse(fallback);
  return Number.isFinite(fb) ? new Date(fb).toISOString() : new Date(0).toISOString();
}

/** A rough size of a text in tokens: 4 characters for each token. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

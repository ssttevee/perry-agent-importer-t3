import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { splitUstarPath, ustarHeader, writeTarFile } from "../src/bundle/tar.ts";
import { makeTempDir } from "./support/helpers.ts";
import { readTar } from "./support/validate-bundle.ts";

describe("tar writer", () => {
  test("files come back in order, with long paths, binary data and an empty file", () => {
    const temp = makeTempDir();
    try {
      const long = `attachments/${"k".repeat(64)}/${"n".repeat(100)}`;
      const binary = Uint8Array.from({ length: 1000 }, (_, i) => i % 256);
      const out = join(temp.dir, "x.tar");
      writeTarFile(out, [
        { path: "manifest.json", data: new TextEncoder().encode("{}") },
        { path: long, data: binary },
        { path: "sessions/empty.jsonl", data: () => new Uint8Array() },
      ]);
      const bytes = readFileSync(out);
      expect(bytes.length % 512).toBe(0);
      const entries = readTar(bytes);
      expect(entries).not.toBe("invalid");
      const list = entries as Exclude<typeof entries, "invalid">;
      expect(list.map((e) => e.path)).toEqual(["manifest.json", long, "sessions/empty.jsonl"]);
      expect(list.every((e) => e.type === "0")).toBe(true);
      expect(Array.from(list[1]!.data)).toEqual(Array.from(binary));
      expect(list[2]!.data.length).toBe(0);
    } finally {
      temp.cleanup();
    }
  });

  test("the checksum is right (GNU tar and bsdtar can read the file)", () => {
    const temp = makeTempDir();
    try {
      const out = join(temp.dir, "y.tar");
      writeTarFile(out, [{ path: "manifest.json", data: new TextEncoder().encode("hello") }]);
      const result = Bun.spawnSync(["tar", "-tvf", out], { stdout: "pipe", stderr: "pipe" });
      expect(result.stderr.toString()).toBe("");
      expect(result.stdout.toString()).toContain("manifest.json");
    } finally {
      temp.cleanup();
    }
  });

  test("a path up to 240 bytes splits in prefix and name, a longer path fails", () => {
    const path = `${"a".repeat(100)}/${"b".repeat(100)}`;
    const split = splitUstarPath(path);
    expect(`${split.prefix}/${split.name}`).toBe(path);
    expect(() => ustarHeader(`${"d".repeat(120)}/${"e".repeat(120)}`, 1)).toThrow(/too long/);
  });
});

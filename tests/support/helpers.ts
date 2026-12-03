import { readFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle, type BuildOptions } from "../../src/bundle/build.ts";
import { writeBundleFile } from "../../src/bundle/write.ts";
import { takeSnapshot } from "../../src/reader/snapshot.ts";
import { readTar, validateBundle } from "./validate-bundle.ts";

export function makeTempDir(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "perry-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export interface Written {
  bytes: Uint8Array;
  manifest: any;
  warnings: string[];
  files: Map<string, Uint8Array>;
  sessions: Map<string, any[]>;
}

/** Build a bundle from a fixture folder, write it, read it back and run the checker. */
export function bundleFrom(dbPath: string, outDir: string, ids: string[], options: Partial<BuildOptions> = {}): Written & { report: ReturnType<typeof validateBundle> } {
  const snapshot = takeSnapshot(dbPath);
  try {
    const built = buildBundle(snapshot, ids, { appVersion: "0.0.0-test", children: false, ...options });
    const out = join(outDir, `bundle-${Math.random().toString(36).slice(2)}.tar`);
    writeBundleFile(out, built.files, false);
    const bytes = readFileSync(out);
    rmSync(out);
    const entries = readTar(bytes);
    if (entries === "invalid") throw new Error("The tar file is not readable.");
    const files = new Map(entries.map((e) => [e.path, e.data]));
    const manifest = JSON.parse(new TextDecoder().decode(files.get("manifest.json")!));
    const sessions = new Map<string, any[]>();
    for (const t of manifest.threads) {
      const text = new TextDecoder().decode(files.get(t.file)!);
      sessions.set(t.source_id, text.trimEnd().split("\n").map((l) => JSON.parse(l)));
    }
    return { bytes, manifest, warnings: built.warnings, files, sessions, report: validateBundle(bytes) };
  } finally {
    snapshot.close();
  }
}

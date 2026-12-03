import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateBundle } from "./support/validate-bundle.ts";

const dir = join(import.meta.dir, "../vendor/perry/fixtures");

// The code that Perry gives for each bad fixture (see the builder in the Perry tests).
const BAD: Record<string, string> = {
  "bad-absolute-path": "invalid_path",
  "bad-assistant-fields": "invalid_message",
  "bad-attachment-ref": "invalid_attachment_ref",
  "bad-child-before-parent": "invalid_order",
  "bad-compaction-self": "invalid_entry",
  "bad-count": "count_mismatch",
  "bad-delegate-call": "invalid_tool_call",
  "bad-duplicate-directory": "duplicate_path",
  "bad-duplicate-entry-id": "duplicate_entry_id",
  "bad-duplicate-path": "duplicate_path",
  "bad-duplicate-session-id": "duplicate_session_id",
  "bad-fork-entry-missing": "invalid_fork",
  "bad-fork-prefix": "invalid_fork",
  "bad-header-cwd": "invalid_session_header",
  "bad-image": "invalid_image",
  "bad-long-line": "line_too_large",
  "bad-missing-manifest": "missing_manifest",
  "bad-missing-parent": "invalid_reference",
  "bad-missing-session": "missing_session",
  "bad-no-title": "invalid_entry",
  "bad-parent-chain": "invalid_parent_chain",
  "bad-path-traversal": "invalid_path",
  "bad-project-missing": "invalid_reference",
  "bad-session-info-null": "invalid_entry",
  "bad-symlink": "invalid_entry_type",
  "bad-unexpected-file": "unexpected_file",
  "bad-unknown-format": "unsupported_format",
  "bad-unknown-harness": "unsupported_harness",
  "bad-unknown-session-format": "unsupported_session_format",
};

// The number of warnings that Perry gives for each valid fixture.
const VALID: Record<string, number> = {
  "valid-attachments": 0,
  "valid-fork": 0,
  "valid-result-before-call": 2,
  "valid-root": 0,
  "valid-tree": 0,
  "valid-unmatched-call": 1,
};

const names = readdirSync(dir).filter((f) => f.endsWith(".tar")).map((f) => f.slice(0, -4));

describe("the checker agrees with the Perry fixtures", () => {
  test("the tables list every fixture", () => {
    expect(names.sort()).toEqual([...Object.keys(BAD), ...Object.keys(VALID)].sort());
  });

  for (const name of Object.keys(VALID)) {
    test(`${name} is valid`, () => {
      const report = validateBundle(readFileSync(join(dir, `${name}.tar`)));
      expect(report.errors).toEqual([]);
      expect(report.warnings.length).toBe(VALID[name]!);
    });
  }

  for (const [name, code] of Object.entries(BAD)) {
    test(`${name} gives ${code}`, () => {
      const report = validateBundle(readFileSync(join(dir, `${name}.tar`)), {
        maxLineBytes: name === "bad-long-line" ? 1024 : undefined,
      });
      expect(report.errors.map((e) => e.code)).toContain(code);
    });
  }
});

# WI-001: Scaffold, T3 reader and the main thread

- Status: done
- Plan item: I4
- Depends on: Perry WI-128 (the format)
- Branch: ssttevee/main-thread

## Goal

The tool can list the T3 threads and write a valid `perry-import-v1` bundle for root threads (no children yet).

## Scope

1. Scaffold: `package.json`, `tsconfig.json` (strict), `mise.toml` (Bun version), `bun test`, a `typecheck` script, `.gitignore`, a CI workflow (GitHub Actions: test and typecheck on Linux, macOS and Windows).
2. Vendor the format: `vendor/perry/import-format.md`, `vendor/perry/import-format.schema.json`, the Perry fixture bundles that help the tests, and `vendor/perry/SOURCE` (the Perry commit). Add `scripts/sync-perry-format.sh`.
3. T3 reader: find the database (default `~/.t3/userdata/`, option `--db`), make a consistent read-only copy, check the schema version (refuse an unknown one with a clear message), read projects, threads and turn items. See the Perry research doc, section 2.
4. Converter for a root thread: the mapping of research section 4 (session level, items to pi entries, tool names, project and branch, context window, the mechanical pre-compaction for long threads, the start note). Write the pi session file as the format requires.
5. Commands:
   - `list [--project <name>] [--json] [--archived]`: threads grouped by project, with title, time, size and provider.
   - `bundle <thread id>... --out <file.tar>`: one bundle. Projects come from the git remote of the T3 project. A project without a git remote is refused with the reason.
6. Tests: synthetic T3 fixture databases made by a script (not real data). Each written bundle passes the vendored schema. Cover each provider kind that research section 2.5 names, a long thread (pre-compaction), a thread with an image, a missing attachment, and a project without a remote.

## Out of scope

- Children (delegates, side chats, forks), the picker, the mask step, `upload` (WI-002).

## Log

What I did:

- Scaffold: Bun and TypeScript (`strict`), `mise.toml` (Bun 1.3.12), a typecheck script, a CI workflow for Linux, macOS and Windows, and `.gitignore`.
- Vendored the Perry format in `vendor/perry/` (the spec, the schema, all fixture tars and `SOURCE` with the Perry commit). `scripts/sync-perry-format.sh <Perry checkout>` updates the copy.
- T3 reader (`src/reader/`): the database path (`--db`), a consistent copy with `VACUUM INTO` from a read-only connection, a schema gate, the queries, the attachment store and the git lookup (remote without credentials, default branch).
- The schema gate accepts only version 119 (the highest `migration_id`). It also checks the tables and columns that the reader needs. I verified version 119 against a copy of a real database.
- Converter (`src/convert/`): the mapping of research section 4 for root threads. Hidden runs (`rolled_back`, `queued`, `cancelled`) and active runs are skipped. Tool results and arguments are cut to 50 KB. A digest (`compaction` entry) is added for a long thread. A text that looks like an attachment reference is made harmless.
- Bundle (`src/bundle/`): a ustar writer (no dependency), the manifest builder with the format limits, and an atomic output write.
- Commands: `list [--project] [--json] [--archived]` and `bundle <id>... --out <file> [--force]`. Also `--db`, `--attachments` and `--context-window`.
- Tests (109): synthetic T3 fixtures made by `tests/fixtures/generate.ts` (Claude, Codex and opencode threads, a long thread, an image, a missing and a big attachment, a project with no remote, a delegate, a fork, an archived and a deleted thread). A checker of the Perry rules (`tests/support/validate-bundle.ts`) uses the vendored schema with Ajv and reads raw tar entries. It agrees with all 35 Perry fixtures (a table of the expected codes is in `tests/perry-fixtures.test.ts`). Every generated bundle passes the schema and the checker.
- Real data check (output was counts only, nothing was kept): from a copy of the real database, all 111 importable root threads converted with 0 checker errors. 40 of them got a digest with the default window. The largest bundle was 59 MB.
- Plan and review: a codex child made the plan. A second codex child reviewed the branch. I fixed all 7 findings: the manifest limits, the replace of an existing output file, short tar writes, git passwords in non-http URLs, the text of context records, the error flag in tool output, and the digest of a long single turn.

What I did not do:

- Children (delegates, side chats, forks), the picker, the mask step and `upload` (WI-002). The `delegate` call and its result are in the parent file. The converter returns the list of delegate calls (`delegateCalls`), for WI-002.
- I did not run a converted bundle through a real pi (open question of Perry WI-128). It needs `PERRY_PI_BIN` and a mock model. See the follow-ups.
- `bun build --compile` made an executable for the host, but macOS kills it (exit 137). The file is unsigned, and `codesign` says "invalid or unsupported format for signature". A one-line program has the same fault, so the cause is Bun 1.3.12 on this machine, not this code. I did not commit the binary. No release or tag.
- I did not run the CI workflow (no push).
- No lint tool is set up.

What the orchestrator must check:

- Run `bun install --frozen-lockfile`, `bun run typecheck` and `bun test` on a clean checkout. The tests start `git` and `tar`, so both must be in the path (they are on the CI runners).
- The Windows and macOS CI jobs: I could test only on macOS. The tests use `git`, `tar`, temporary folders and `VACUUM INTO`.
- Build the executables for all four targets in a CI job and run each one (`--version`). On macOS, check that the executable runs. If it does not, use another Bun version, or sign the file in the build step.
- Check that the digest (`compaction`) and the context window default (200000 tokens, keep 25%, trigger at 60%) are what you want.
- The Perry commit in `vendor/perry/SOURCE` must still be the current format.
- Privacy: `git log -p main..HEAD` has no real thread text, title, path, name or id. The fixtures are invented. The branch name and the Perry GitHub URL are the only names.

## Follow-ups

- WI-002: children. Use `ConvertResult.delegateCalls` (child thread id and tool call id) to set `parent_tool_call_id`. Flatten deeper trees. For side chats and forks, copy the lines of the parent file.
- Real pi check: add an `#[ignore]`-style test (a Bun test skipped unless `PERRY_PI_BIN` is set) that loads a converted file with a mock model, and run it once before the first release. Check that pi accepts the tool names `read`, `edit`, `write` and `apply_patch`, and the `edit` arguments (`oldText`, `newText`).
- Schema gate: when T3 changes its schema, check the new version and add its number to `SUPPORTED_SCHEMA_VERSIONS`. Think about an option `--allow-unknown-schema` that only warns, when the columns exist.
- A bundle that needs more than 256 MiB, 10,000 files or a 1 MiB manifest is refused with a message. A picker can split the selection in several bundles.
- `list` runs `git` once for each project and `VACUUM INTO` copies the whole database (about 2 GB for a heavy user, some seconds). If this is too slow, read only the needed tables.
- Identity (open question of Perry WI-128): `source_id` is the T3 thread id. Two users that import the same thread get the 409 case. I think this is right, as a thread id is unique only for one T3 install. Add nothing until Perry decides.
- Size hint: the token estimate is 4 characters for each token, and 1,200 tokens for each image. This is rough. Measure it with a real model.
- Message `timestamp` of a tool result uses the completion time of the item. T3 has no finer times.
- The `cwd` in each header is `/`. Perry replaces it.
- Optional: a `perry-import validate <file>` command in Perry (WI-128 follow-up) would let this repository drop its own checker.

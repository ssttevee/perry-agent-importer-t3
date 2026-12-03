# WI-001: Scaffold, T3 reader and the main thread

- Status: in-progress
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

## Follow-ups

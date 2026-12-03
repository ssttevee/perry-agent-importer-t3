# Agent instructions

Read `README.md` and your work item in `docs/work/` before you start.

## What this repository is

A command-line tool in TypeScript on Bun. It reads T3 Code threads and writes Perry import bundles (`perry-import-v1`). The bundle is the only contract with Perry. Perry knows nothing about T3.

- The format: `docs/import-format.md` and `docs/import-format.schema.json` in the Perry repository (https://github.com/ssttevee/perry-agent). A copy is in `vendor/perry/`, with the Perry commit in `vendor/perry/SOURCE`. Update the copy with `scripts/sync-perry-format.sh`.
- The research and the mapping: `docs/research/t3-import.md` in the Perry repository (sections 2, 3, 4 and 9).

## Writing style

Write all prose in ASD-STE100 Simplified Technical English. This applies to docs, comments, commit messages and work item notes. Do not apply it to code or identifiers.

## Rules

- Use Bun and TypeScript with `strict` on. Pin the Bun version in `mise.toml`.
- Keep runtime dependencies few. Use `bun:sqlite` for SQLite.
- Never open the live T3 database for writes. Copy it first (`VACUUM INTO` on a read-only connection, or the files with `-wal` and `-shm`).
- Tests use synthetic T3 fixtures only. **Never commit real T3 data, real thread text, real paths, user names, host names, IP addresses or IDs from a real machine.**
- Tests check each bundle against the vendored JSON Schema and against the Perry fixture rules.
- `bun test`, `bun run typecheck` and `bun run lint` (if set up) must pass before a commit.
- The release is one executable for each OS (`bun build --compile`): Linux x64 and arm64, macOS arm64, Windows x64.

## Commits

- Commit often. Make each commit one logical change.
- Message format: `<scope>: <imperative summary>` in 72 characters or less. Scopes: `reader`, `convert`, `bundle`, `cli`, `upload`, `build`, `docs`, `test`.

## Work items

- Work items live in `docs/work/WI-NNN-<slug>.md`. The index is `docs/work/README.md`.
- When you start an item, set `Status: in-progress` and the `Branch:` field. When you finish, set `Status: done` and write the `## Log` and `## Follow-ups` sections.

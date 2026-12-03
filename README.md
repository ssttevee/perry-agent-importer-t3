# perry-agent-importer-t3

Convert T3 Code threads into session import bundles for [Perry](https://github.com/ssttevee/perry-agent).

The tool reads the local T3 Code database (read-only, from a copy) and writes a `perry-import-v1` bundle. Perry imports the bundle into a workspace. The bundle format is in the Perry repository: `docs/import-format.md` and `docs/import-format.schema.json`. A copy is in `vendor/perry/`.

Status: in development. See `docs/work/README.md`. This version imports root threads. It does not import delegates, side chats and forks yet, and it has no `upload` command.

## Use

```
bun src/main.ts list [--project <name>] [--json] [--archived]
bun src/main.ts bundle <thread id>... --out <file.tar> [--force]
```

- `list` shows the root threads, grouped by project, with the time, the provider, the size and the title. Archived threads are hidden unless you give `--archived`. A project with no git remote is marked, because the tool cannot import it.
- `bundle` writes one bundle for the threads that you name. The tool refuses a thread of a project with no git remote, a deleted thread and a thread that is not a root. It lists all faults and writes no file.
- `--db <path>` names the T3 database file, or the folder that holds `statev2.sqlite`. The default is `~/.t3/userdata`.
- `--attachments <folder>` names the folder of the T3 attachment files. The default is `attachments` in the T3 folder.
- `--context-window <tokens>` sets the context window for the digest of a long thread. The default is 200000.

The tool never writes to the T3 database. It opens the database read-only and makes a copy with `VACUUM INTO` in a private temporary folder. It reads the copy and deletes it at the end.

The tool supports one version of the T3 database schema (see `src/reader/schema.ts`). It refuses a database of another version and tells you the version number.

**A bundle holds full transcripts. It can hold secrets**, for example keys and passwords in tool output. Read the bundle before you share it.

## How the tool converts a thread

- The tool skips the runs that T3 hides (`rolled_back`, `queued`, `cancelled`) and the runs that are still active.
- Each T3 item becomes a pi session entry. Shell commands become `bash` calls. File changes become `edit`, `write` or `apply_patch` calls. The tool `Read` becomes `read`. The other tools keep their names.
- The tool cuts each tool result to 50 KB. It replaces an image that is too large, and a file that is not available, with a text note. Each such change adds a line to `warnings` in the manifest.
- A long thread gets a `compaction` entry with a digest that the tool makes without a model. The full history stays above the entry.
- The tool keeps the original times and the git branch of the thread. It writes the git remote of the project without a password.

## Development

Bun is the runtime. `mise.toml` pins the version.

```
bun install
bun test
bun run typecheck
bun run build      # one executable for the host, in dist/
```

The tests use synthetic T3 data only. `tests/fixtures/generate.ts` makes it. The tests check each bundle with the vendored JSON Schema and with a checker of the Perry rules (`tests/support/validate-bundle.ts`). The checker also runs on the Perry fixture bundles in `vendor/perry/fixtures/`.

To update the copy of the Perry format, run `scripts/sync-perry-format.sh <path to a Perry checkout>`.

## License

MIT or Apache-2.0, at your option.

# perry-agent-importer-t3

Convert T3 Code threads into session import bundles for [Perry](https://github.com/ssttevee/perry-agent).

The tool reads the local T3 Code database (read-only, from a copy) and writes a `perry-import-v1` bundle. Perry imports the bundle into a workspace. The bundle format is in the Perry repository: `docs/import-format.md` and `docs/import-format.schema.json`. A copy is in `vendor/perry/`.

Status: in development. See `docs/work/README.md`. A bundle holds the root threads and their child threads. The tool has a picker, an optional mask step and an `upload` command.

## Use

```
bun src/main.ts list [--project <name>] [--json] [--archived]
bun src/main.ts bundle [<thread id>...] --out <file.tar> [--force] [--archived] [--no-children] [--mask]
bun src/main.ts pick --out <file.tar> [--project <name>] [--archived] [--no-children] [--mask]
bun src/main.ts upload <file.tar> --server <url> --workspace <id> [--token-file <file>] [--token-env <name>] [--yes]
```

- `list` shows the root threads, grouped by project, with the time, the provider, the size and the title. Archived threads are hidden unless you give `--archived`. A project with no git remote is marked, because the tool cannot import it.
- `bundle` writes one bundle for the threads that you name, with their child threads. The tool refuses a thread of a project with no git remote, a deleted thread and a thread that is not a root. It lists all faults and writes no file. Give the id of the root thread. A child thread comes with its root.
- `bundle` with no thread id, in a terminal, opens the picker. `pick` always opens it. The picker groups the root threads by project and hides archived threads (add `--archived` to show them). Type numbers (`3`), ranges (`2-5`), `p1` for a whole project, `all`, `-3` to remove, `list`, `done` or `quit`. It builds one bundle from the selection. In a script, give the thread ids on the command line.
- `--no-children` leaves out the delegates, side chats and forks.
- `--mask` replaces common patterns of secrets in the text (see below).
- `upload` sends a bundle to `POST <server>/api/v1/workspaces/<id>/imports` (see below).
- `--db <path>` names the T3 database file, or the folder that holds `statev2.sqlite`. The default is `~/.t3/userdata`.
- `--attachments <folder>` names the folder of the T3 attachment files. The default is `attachments` in the T3 folder.
- `--context-window <tokens>` sets the context window for the digest of a long thread. The default is 200000.

### Child threads

The bundle follows the rules of the format.

- A delegate has `kind` `delegate`, the key of its parent and the id of the `delegate` call in the file of the parent.
- A fork or a side chat copies the lines of the file of its parent, byte for byte, up to the last message of the T3 run that it starts at. `fork_entry_id` names that entry. A reference to an attachment in the copied part stays as it is. It names the thread whose line it is: the parent or, for a fork of a fork, the thread whose line the parent copied. The bundle holds each attachment file one time, and the parent and the child point to the same file.
- Perry allows only a root or a fork as a parent. A thread that is nested deeper (for example a delegate of a delegate) becomes a delegate of the nearest root or fork. The tool adds a `delegate` call and its result at the end of that file, and the title of the thread names its old parent: `Title (T3 parent: Old parent)`. A deleted child, and a child of another project, is left out with a warning.
- `source_id` is the T3 thread id. Archived children keep `archived: true`.

### Mask step

`--mask` replaces common secret patterns (private keys, API keys, tokens of GitHub, Slack, AWS, Google and Stripe, JWTs, `Bearer` tokens, passwords in URLs, and `NAME=value` where the name says secret) in all text of the sessions, the titles and the warnings with a mark such as `[MASKED:github-token]`.

**Masking is not reliable.** It finds only common patterns. Other secrets stay in the bundle. Attachment files and images are not masked. Read the bundle before you upload it.

### Upload

```
export PERRY_TOKEN=<a Perry token>
bun src/main.ts upload bundle.tar --server https://perry.example.org --workspace <workspace id>
```

- The token comes from the environment variable `PERRY_TOKEN` (or the variable that `--token-env` names), or from a file (`--token-file`). The tool refuses `--token`, because other users of the machine can see arguments. Use a token of the kind `cli` or `desktop`.
- Before the upload the tool says that the bundle holds full transcripts and can hold secrets, and it asks you to type `yes`. Use `--yes` in a script.
- The request is `POST /api/v1/workspaces/<id>/imports` with `Authorization: Bearer <token>` and the tar file as the body. The tool does not follow a redirect.
- The tool shows the sessions and the warnings of the answer. It shows the errors with a hint: `400` (`invalid_bundle`, `project_not_found`), `409` (`already_imported`, `ambiguous_project`), `413` (`too_large`), `401`, `403`, `404` and `501`. The route imports all or nothing, so after an error nothing was imported.
- The workspace must have a project with the same git remote as each T3 project. The route does not make projects.
- Perry versions before WI-130 skip the child threads and add a warning for each.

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

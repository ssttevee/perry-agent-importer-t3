# perry-agent-importer-t3

Convert T3 Code threads into session import bundles for [Perry](https://github.com/ssttevee/perry-agent).

The tool reads the local T3 Code database (read-only, from a copy) and writes a `perry-import-v1` bundle. Perry imports the bundle into a workspace. The bundle format is in the Perry repository: `docs/import-format.md` and `docs/import-format.schema.json`. A copy is in `vendor/perry/`.

Status: in development. See `docs/work/README.md`. A bundle holds the root threads and their child threads. The tool has a picker, an optional mask step, a `login` command and an `upload` command.

## Install

You need Bun. The file `mise.toml` pins the version, and [mise](https://mise.jdx.dev) installs it.

```
git clone https://github.com/ssttevee/perry-agent-importer-t3
cd perry-agent-importer-t3
mise install        # installs the Bun version of mise.toml
bun install
bun src/main.ts --help
```

You can also build one executable for your OS with `bun run build`. It writes the file to `dist/`. Then use `dist/perry-agent-importer-t3` in place of `bun src/main.ts`.

## The steps

1. `list` the threads of T3 Code. Find the ids that you want.
2. Make sure the Perry workspace has a project for each T3 project (see "Projects in the workspace").
3. `bundle` the threads, or use `pick`. Read the bundle.
4. `login` to get a Perry token (one time for each token).
5. `upload` the bundle.
6. Open the sessions in Perry and continue them.

## Use

```
bun src/main.ts list [--project <name>] [--json] [--archived]
bun src/main.ts bundle [<thread id>...] --out <file.tar> [--force] [--archived] [--no-children] [--mask] [--max-bundle-size <size>]
bun src/main.ts pick --out <file.tar> [--project <name>] [--archived] [--no-children] [--mask] [--max-bundle-size <size>]
bun src/main.ts login --server <url> --token-file <file> [--timeout <seconds>] [--no-browser]
bun src/main.ts upload <file.tar> --server <url> --workspace <id> [--token-file <file>] [--token-env <name>] [--yes]
```

- `list` shows the root threads, grouped by project, with the time, the provider, the size and the title. Archived threads are hidden unless you give `--archived`. A project with no git remote is marked, because the tool cannot import it.
- `bundle` writes one bundle for the threads that you name, with their child threads. The tool refuses a thread of a project with no git remote, a deleted thread and a thread that is not a root. It lists all faults and writes no file. Give the id of the root thread. A child thread comes with its root.
- `bundle` with no thread id, in a terminal, opens the picker. `pick` always opens it. The picker groups the root threads by project and hides archived threads (add `--archived` to show them). Type numbers (`3`), ranges (`2-5`), `p1` for a whole project, `all`, `-3` to remove, `list`, `done` or `quit`. It builds one bundle from the selection. In a script, give the thread ids on the command line.
- `--no-children` leaves out the delegates, side chats and forks.
- `--max-bundle-size <size>` sets the largest bundle (see "Limits and losses"). The default is `256MiB`.
- `--mask` replaces common patterns of secrets in the text (see below).
- `login` signs in to a Perry server and writes a token to a file (see below).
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

### Login

```
bun src/main.ts login --server https://perry.example.org --token-file ~/.config/perry/token
```

The command uses the desktop sign-in of Perry.

1. The tool listens on `127.0.0.1` with a random port.
2. The tool opens the sign-in page of the server in your browser and prints the same URL. Use `--no-browser` to print the URL only (for example on a machine with no browser). You can open the URL in a browser on the same machine.
3. You sign in. The server sends the browser back to `http://127.0.0.1:<port>/cb` with a one-time code. The tool accepts only a request with the `state` that it made.
4. The tool exchanges the code at `POST /api/v1/auth/token` and writes the token to the file. The token has the kind `desktop`.

- The tool never prints the token or the code.
- The token file must not exist. The tool does not replace a file. Delete the old file first.
- The file gets mode `0600` on Linux and macOS. On Windows the file gets the default access rights of its folder. Put it in a folder that only you can read.
- The folder of the file must exist.
- The tool stops after 10 minutes. Use `--timeout <seconds>` to change this (up to 2147483).
- The browser must run on the machine of the tool, because the callback goes to `127.0.0.1`. On a remote shell, forward the port, or run the command on your own machine.
- The token has an expiry time. The server sets it. When the token expires, delete the file and run `login` again.
- With `http://` and a host that is not loopback (for example `http://192.0.2.10:8080`), the tool warns that the sign-in has no encryption. Use `https://`.

Then use the file for the upload: `upload ... --token-file ~/.config/perry/token`.

### Projects in the workspace

Each T3 project in a bundle needs a project in the Perry workspace with **the same git remote**. The import route does not make projects. If one project is missing, the server refuses the **whole** request (`400 project_not_found`) and imports nothing.

- `list` marks a T3 project that has no git remote. The tool cannot import it.
- The tool compares the git remote of the T3 project (the URL of the remote `origin`, or of the only remote, without a password) with the git URL of the Perry project. A different URL form of the same repository (for example `ssh` and `https`) can fail to match. Use the same URL form in Perry.
- To add the project, make it in the Perry workspace with the git URL of the repository. With the REST route, give a short `slug`, a `name` and the `git_url`:

```
curl -X POST https://perry.example.org/api/v1/workspaces/<workspace id>/projects \
  -H "Authorization: Bearer $(cat ~/.config/perry/token)" \
  -H "Content-Type: application/json" \
  -d '{"slug": "my-repo", "name": "my-repo", "git_url": "https://git.example.org/team/my-repo.git"}'
```

- If two projects of the workspace have the same git remote, the server answers `409 ambiguous_project`. Archive one of them.

### Upload

```
export PERRY_TOKEN=<a Perry token>
bun src/main.ts upload bundle.tar --server https://perry.example.org --workspace <workspace id>
```

- The token comes from the environment variable `PERRY_TOKEN` (or the variable that `--token-env` names), or from a file (`--token-file`, for example the file that `login` wrote). The tool refuses `--token`, because other users of the machine can see arguments. Use a token of the kind `cli` or `desktop`.
- Before the upload the tool says that the bundle holds full transcripts and can hold secrets, and it asks you to type `yes`. Use `--yes` in a script.
- The request is `POST /api/v1/workspaces/<id>/imports` with `Authorization: Bearer <token>` and the tar file as the body. The tool does not follow a redirect.
- The tool shows the sessions and the warnings of the answer. It shows the errors with a hint: `400` (`invalid_bundle`, `project_not_found`), `409` (`already_imported`, `ambiguous_project`), `413` (`too_large`), `401`, `403`, `404` and `501`. The route imports all or nothing, so after an error nothing was imported.
- The workspace must have a project with the same git remote as each T3 project. The route does not make projects.
- Perry versions before WI-130 skip the child threads and add a warning for each.

The tool never writes to the T3 database. It opens the database read-only and makes a copy with `VACUUM INTO` in a private temporary folder. It reads the copy and deletes it at the end.

The tool supports one version of the T3 database schema (see `src/reader/schema.ts`). It refuses a database of another version and tells you the version number.

**A bundle holds full transcripts. It can hold secrets**, for example keys and passwords in tool output. Read the bundle before you share it.

## Limits and losses

Limits:

- One bundle can have 256 MiB (268,435,456 bytes) at most, unless you raise the limit (see below). The server refuses a larger bundle with `413`. Select fewer threads and make more than one bundle.
- The option `--max-bundle-size <size>` of `bundle` and `pick` sets the largest bundle. Give whole bytes (`300000000`), or a whole number with `MiB` or `GiB` (`512MiB`, `1GiB`). The tool ignores the case of the unit. The tool refuses 0, a fraction, a sign and any other text. The limit of one session file follows the same value. The other limits stay fixed.
- The tool measures the size of the tar file, with the headers and the padding. When the bundle is larger than the limit, the tool writes no file. The message names the size, the limit, the option and the server setting `api.max_import_bytes` (environment variable `PERRY_API_MAX_IMPORT_BYTES`).
- A bundle over 256 MiB gets a warning. It works only with a server whose import size limit is at least as large. The admin of the server changes that limit with the server setting `api.max_import_bytes` (environment variable `PERRY_API_MAX_IMPORT_BYTES`) (see the Perry documentation). Raise the option only to the value of the server.
- When the server answers `413`, `upload` shows the limit of the server (if the answer names it) and tells you to select fewer threads, or to ask an admin to change the setting.
- The tool cuts each tool result to 50 KB.
- A long thread gets a digest (`compaction` entry), so that the model keeps working in its context window. The tool makes the digest without a model, so it holds facts and not a summary of the reasoning. It lists the first user message, a line for each earlier user message, and the files that the agent changed. The last part of the thread stays in full. Set the size of the window with `--context-window`.

What the import loses or changes:

- The runs that T3 hides (`rolled_back`, `queued`, `cancelled`) and the runs that are still active.
- Parts of a result that are cut, an image that is too large, and a file that is not available. Each case becomes a text note and a warning.
- Anything that T3 keeps outside the database and the attachment folder, for example the state of files on your disk. A session only resumes the conversation. It does not restore the files.
- The tools of the other agents keep their names (see "How the tool converts a thread"). The session shows the old calls, but the tools do not exist in pi.
- A thread that is nested deeper than a fork becomes a delegate of its nearest root or fork (see "Child threads").
- Perry versions before WI-130 skip the child threads.
- The secrets that the mask step does not find, and all attachment files, stay as they are.

## Errors and hints

| Message | Cause | What to do |
| --- | --- | --- |
| `400 project_not_found` | The workspace has no project with the git remote of a T3 project. | Add the project (see "Projects in the workspace"). Upload again. Nothing was imported. |
| `400 invalid_bundle` | The server did not accept the bundle. | Make the bundle again with the current version of this tool. |
| `409 already_imported` | A thread of the bundle is in the workspace already. | Make a new bundle without that thread. Nothing was imported. |
| `409 ambiguous_project` | More than one project has the git remote. | Archive one of the projects. |
| `413 too_large` | The bundle is larger than the limit of the server (256 MiB by default). | Select fewer threads, or ask an admin to raise the server setting `api.max_import_bytes` (environment variable `PERRY_API_MAX_IMPORT_BYTES`). |
| `401` | The token is not valid or it has expired. | Delete the token file. Run `login` again. |
| `403` | The token has no right to make sessions in the workspace. | Use a token of a user who is a member of the workspace with this right. |
| `404` | The server has no such workspace, or the token cannot see it. | Check the workspace id. |
| `501 runner_outdated` | The workspace container is too old. | Recreate the workspace container. Upload again. |
| `The token file ... exists already` | `login` does not replace a file. | Delete the file, or use another path. |
| `Timeout: the sign-in did not finish` | You did not sign in in time. | Run `login` again. Use `--timeout` for more time. |
| `The callback has a state that does not match` | Another program, or an old browser tab, called the callback. | Run `login` again. Use only the new URL. |
| `The server refused the code` | The code is unknown, expired or used already, or the server has a fault. | Run `login` again. |
| `The token request failed` | The tool cannot reach the server, or the server redirected the request. | Check the server URL. The tool does not follow redirects. |

After an error of `upload`, nothing was imported. The route imports all or nothing.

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

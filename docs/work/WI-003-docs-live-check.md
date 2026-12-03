# WI-003: Docs, a login command and a live check

- Status: in-progress
- Plan item: I6
- Depends on: WI-002
- Branch: ssttevee/login-docs

## Goal

User docs (install, list, bundle, login, upload, limits, what is lost). A `login` command that gets a Perry token. One live import into a Perry server, with a check that pi resumes the imported session.

## Scope

1. `login --server <url> --token-file <file>`: the desktop sign-in of Perry (Perry `docs/design.md` section 6.2, `crates/perry-client-core/src/auth.rs`).
   - Listen on `127.0.0.1` with a random port. Open `<server>/api/v1/auth/login?client=desktop&redirect=http://127.0.0.1:<port>/cb&state=<random>` in the browser, and print the URL too.
   - Accept only `/cb` with the same `state` and a `code`. Answer the browser with a short text page.
   - Exchange the code: `POST <server>/api/v1/auth/token` with JSON `{"code": ..., "name": "perry-agent-importer-t3"}`. The answer has `token`, `expires_at` and `user`.
   - Write the token to the file with mode 0600 (on Windows, the default ACL). Never print the token. Stop after a timeout (default 10 minutes).
   - `upload` then uses `--token-file`.
   - Tests with a fake server. No network access to real hosts.
2. Docs in `README.md` for a user: install (mise, Bun), `list`, `bundle` and `pick`, `login`, `upload`, the limits (256 MiB for each bundle, the digest of a long thread), what the import loses, and the errors with hints. Say that the Perry workspace must have a project with the same git remote (the route refuses the whole request otherwise), and how to add one.
3. The live check (the orchestrator does it, not the child): one import into a Perry server, and a prompt that resumes the session.

## Log

- Scope item 1 (done): the command `login --server <url> --token-file <file> [--timeout <seconds>] [--no-browser]` is in `src/login.ts` and `src/cli.ts`. It follows the desktop sign-in of Perry. The tool listens on `127.0.0.1` with a random port and prints the sign-in URL. It opens the browser too, unless `--no-browser` is set. It accepts only `GET /cb` with one matching `state` and one `code`. It exchanges the code with `POST /api/v1/auth/token` and does not follow redirects. It writes the token with mode 0600. The default timeout is 600 seconds and it covers the exchange.
- The tool never prints the code, the token or the text of an error answer. The token file must not exist. The tool writes a private temporary file and links it to the final name, so it never replaces a file. On Windows the file gets the default ACL.
- Tests: `tests/login.test.ts` has 22 tests with a fake server on `127.0.0.1` and an injected browser. No real network. The full suite passes (197 tests) and `bun run typecheck` passes.
- Scope item 2 (done): `README.md` now has Install, The steps, Login, Projects in the workspace, Limits and losses, and Errors and hints. It says that the workspace needs a project with the same git remote, and how to add one with the REST route.
- Codex plan (gpt-6.1-terra, high): used. It gave the interfaces, the no-clobber write and the test list.
- Codex review (gpt-6.1-terra, high) found 3 items. All three are fixed. (1) The tool printed the `code` and `message` of an error answer, which could echo the sign-in code: it now prints the status and a fixed hint. (2) A timeout while the tool read the answer body gave a wrong error: it now says timeout. (3) A very large `--timeout` could make the timer fire at once: the tool now refuses values above 2147483 seconds. The reviewer could not run the tests in its sandbox (local listeners were refused). I ran them.
- Not done: scope item 3 (the live check). It is open for the orchestrator. The `login` command has not run against a real Perry server. The README did not name the project form of the Perry app, because I did not check its labels.

Live check (orchestrator, 2026-12-03):

- Server: Perry `0.0.2-dev.5` (Perry WI-134 and WI-135), one container, `PERRY_API_MAX_IMPORT_BYTES` set to 512 MiB. The workspace needed a project with the same git remote first (added with the REST call of the README).
- First run: the main thread of one large T3 thread, without children (56 MB). The upload worked in 2 s. The session did not start, because Perry stored it as `idle` (fixed in Perry WI-134).
- Second run: the same thread with all children, `--max-bundle-size 512MiB`: 471 threads (1 root, 464 delegates, 5 side chats, 1 fork), 368 MiB. The upload worked in 25 s, with 471 sessions and 425 children listed under the root. A delegate starts and shows its history.
- The history of the root (a 59 MB session file) does not load: 504 `runner_timeout`. Perry WI-136 works on it.
- Not checked yet: a prompt that resumes the root, and the `login` command against the real server (a token from the same sign-in flow was used).

## Follow-ups

- Scope item 3: the live import and the check that pi resumes the session (orchestrator). During it, run `login` against the real server once and check the real answer fields (`user`, `expires_at`).
- Name the project form of the Perry app in the README after a check of the labels.
- A token that has expired has no refresh. If this is a problem, add a check of `GET /me` to a later command.
- Set the file mode of the token file on Windows with an explicit ACL (now: default ACL).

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

## Follow-ups

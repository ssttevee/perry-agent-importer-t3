# WI-002: Children, picker, mask step and upload

- Status: done
- Plan item: I5
- Depends on: WI-001, Perry WI-130
- Branch: ssttevee/children-upload

## Goal

The bundle holds the child threads (delegates, side chats, forks; deeper trees flattened to depth 1). An interactive picker selects threads by project. An optional mask step replaces common secret patterns. `upload` sends a bundle to the Perry route with a Perry token, after a warning that the bundle holds full transcripts.

## Log

What I did:

- Synced the vendored Perry format (`vendor/perry/`) first, in its own commit. The spec had new sections 6 and 7 (the route and the refusals).
- Reader: `T3Thread` has `parentId`, `relationship`, `sideChat`, `forkRunId` and `forkThreadId`. A fork that has only `forkedFrom` is read as a fork of that thread.
- Children (`src/bundle/tree.ts`, `src/bundle/build.ts`, `src/convert/`): a bundle holds each selected root with all its descendants, parents first. `bundle` has `--no-children`.
  - A delegate gets `parent_tool_call_id` from `delegateCalls` of its parent. If the parent has no such call, the tool adds one (with a warning).
  - A fork or a side chat copies the lines of its parent, byte for byte, up to the last entry of the T3 run that it starts at (`forkedFrom.runId`). `fork_entry_id` names that entry. With no usable run, the fork starts after the last entry of the parent, with a warning. The digest entry, and the links that the tool adds, are never a fork point.
  - A reference to an attachment in the copied part becomes a text note, because Perry accepts a reference only to an attachment of the own thread. Later messages of the parent keep their attachments.
  - Flattening: a thread whose T3 parent is a delegate, a side chat or a thread that is not in the bundle becomes a delegate of the nearest root or fork. The tool adds a `delegate` call and result at the end of that file (call id `t3-link-...`). The title is `Title (T3 parent: Old parent)`. A fork or a side chat of a delegate loses its copied history in this case (it holds only its own items). A warning says so.
  - A deleted child and a child of another project are left out with a warning. Their living children are flattened. An archived child has `archived: true`.
- Picker (`src/picker.ts`): numbered list grouped by project, archived hidden unless `--archived`, children counted. `bundle` with no thread id in a terminal, and `pick`, open it. Without a terminal and without ids the command refuses. The prompt is injected (`Io.ask`), so the tests drive it. `run()` is now async.
- Mask (`src/convert/mask.ts`, `--mask`): private keys, JWT, tokens of GitHub, Slack, AWS, Google and Stripe, `sk-` keys, `Bearer` tokens, passwords in URLs and `NAME=value` secrets. It covers all text in the sessions, the titles and the warnings. It leaves ids and image data. Copied fork lines stay byte-identical, because the parent is masked first. The help and the output say that masking is not reliable.
- Upload (`src/upload.ts`): `POST <server>/api/v1/workspaces/<id>/imports`, `Authorization: Bearer <token>`, `Content-Type: application/x-tar`, the tar file as the body (checked in `imports.rs` and `auth/middleware.rs`; a bearer token of kind `cli` or `desktop`). The token comes from `PERRY_TOKEN` (or `--token-env`) or `--token-file`. `--token` is refused. The tool reads the manifest, warns about full transcripts, and asks for `yes` (or `--yes`). It does not follow a redirect. It shows the sessions and warnings, and the errors 400, 401, 403, 404, 409 (`already_imported`, `ambiguous_project`), 413, 501, 5xx, non-JSON bodies and network faults, with hints.
- Tests: 171 (62 new). Synthetic data only. `tests/children.test.ts` covers each child kind, flattening, fork prefixes, attachments, determinism and masking in a bundle. `tests/picker.test.ts` covers the selection parser, the picker, the commands and the mask rules. `tests/upload.test.ts` uses a local `Bun.serve` fake. Every bundle passes the vendored schema and the Perry rules checker. The whole suite takes about 5 s on this Mac.
- Real data check (counts only, on a temporary copy that I deleted): 110 of 129 root threads converted, with 543 delegates, 8 forks and 71 flattened threads, and 0 checker errors. 18 roots were refused (project with no git remote). 1 root was refused because it needs more than 256 MiB with its children.
- Plan and review: a codex child made the plan. A second codex child reviewed the branch. Two findings: manifest titles and warnings were not masked, and a fork with only `forkedFrom` was lost. I fixed both.

What I did not do:

- I did not run the bundles through Perry WI-130 (it is built at the same time) or through a real server. I did not upload anything. The current route skips children and adds a warning for each.
- Interactive `bun src/main.ts pick` was tested with an injected prompt, not by hand in a terminal. The `readline` code in `src/main.ts` is not covered by a test.
- I did not run the tests on Linux or Windows.
- Side chats: the real data has no importable side chat (only the fixture has). The fork point rules for side chats are the same as for forks.
- No push, no tag, no merge.

What the orchestrator must check:

- Run `bun install --frozen-lockfile`, `bun run typecheck` and `bun test` on a clean checkout, and on Windows (see WI-004). New tests use `Bun.serve` on `127.0.0.1` and a refused connection to port 1.
- Perry WI-130 must read the children as this tool writes them. Check these points: (1) a flattened delegate has a call at the end of the file of its parent that no T3 item made; (2) a fork file copies a prefix of its parent, and the parent can be a fork; (3) a side chat or fork of a delegate becomes a plain delegate, without copied history; (4) `source_id` of a child is its T3 thread id.
- Run a live check with Perry (WI-003): `upload` with a real token, a workspace with the right projects, and then open an imported fork.
- Privacy: `git log -p main..HEAD` has no real thread text, title, path, name or id. The fixtures are invented. The fake token is made at run time.

What the user must test:

- Run `bun src/main.ts pick --out test.tar` in a terminal on the real T3 data. Check the list (project groups, archived hidden, child counts) and that the selection works as you expect. Open the tar file and check a child thread.
- Run `--mask` on a thread that you know has a secret, and check the output. Do not trust it.
- After Perry WI-130 is merged, upload to a test workspace and check the tree (delegates, forks, flattened threads).

## Follow-ups

- A root with children can need more than 256 MiB (one case in the real data). Split a selection in several bundles, or drop the largest children with a warning. A fork copies its parent file, so forks make bundles larger. This could be a lot smaller if Perry let a fork name its parent entry without a copy.
- A fork or a side chat of a delegate loses its copied history. Perry could allow a delegate as a parent, or the tool could copy the history into a fork of the root with a flatter title. Ask the user.
- A test of the `readline` prompt in `src/main.ts` (a pseudo terminal) is missing.
- The mask step has few patterns. Add patterns when a real leak shows up, and think about masking the text of attachment files.
- `upload` could read a token from the Perry desktop client config, and could show a progress bar for a big bundle.
- The picker shows no preview of a thread. A search by title would help a user with many threads.

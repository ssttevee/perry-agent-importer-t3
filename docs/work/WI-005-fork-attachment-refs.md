# WI-005: Keep attachment references in the copied part of a fork

- Status: done
- Plan item: –
- Depends on: WI-002, Perry WI-133
- Branch: `ssttevee/fork-attachment-refs`

## Goal

Perry now allows a reference to an attachment of the parent in the copied part of a side chat or a fork (Perry `docs/import-format.md`, section 4.8). Before, the converter wrote the note "attachment not included, because a child thread copies this message" in the parent and in the child (`src/convert/session.ts`, `refCutoff`). Write the reference instead, so the parent keeps its attachment.

## Scope

1. Sync `vendor/perry/` with the Perry format (`docs/import-format.md` and the schema).
2. In the parent, write the reference for a line that a child copies. Remove the note and the `refNotes` count, or keep the count only if it still has a use.
3. The child copies the line byte for byte, so it holds the reference to the parent thread. For a fork of a fork, the reference names the thread whose line the parent copied. The bundle holds the file one time.
4. Update the local checker of the bundle (if it checks references) to the new rule.
5. Tests: a fork and a side chat with an attachment in the copied part; a fork of a fork; a reference after the copied part still names only the own thread.
6. Docs: update the README text about attachments in forks.

## Acceptance criteria

- `bun test` passes on macOS, and the Windows CI run passes.
- A bundle with an attachment in the copied part passes the Perry validator (the vendored rules).

## Log

- Synced `vendor/perry/` with Perry commit 9939cadd (`build: sync the Perry import format`).
- Removed `refCutoff`, `refNotes`, the text note and its warning from `src/convert/session.ts` and `src/bundle/build.ts`. The parent now writes a normal reference with its own thread key for each line that a child copies. The child copies the line byte for byte, so a fork of a fork keeps the key of the thread whose line it is. The bundle holds each file one time.
- Changed the test checker (`tests/support/validate-bundle.ts`) to the rule of section 4.8. A reference in the copied part is valid when it is valid in the parent line (checked through each ancestor). A reference in the own part can name only the own thread.
- Tests: a fork, a side chat and a fork with no lineage that copy an attachment; a fork of a fork; a reference after the copied part; a negative test for a foreign key in an own line. The fixture has two new attachments in the fork.
- README text about forks is updated.
- Code review by Codex (`gpt-6.1-terra`, high) found one real problem: with `--mask`, a file name that looks like a secret changed the reference, and the child copied the broken reference. Fixed in `maskText`: references to attachments are not masked. A test covers it. This problem was also possible before for a reference in a root, but a copy made it worse.
- Checks on macOS: `bun test` (175 pass) and `bun run typecheck` pass. The repo has no lint script. The review sandbox of Codex could not start the local server of the upload test; the test passes here.
- Not done: the Windows CI run (acceptance criterion). It needs the branch on the remote, and this item does not push.

## Follow-ups

- Run the Windows CI after the branch is pushed.
- The test checker is a copy of the Perry rules. Check a bundle with a copied attachment against the real Perry validator when a Perry build is at hand.

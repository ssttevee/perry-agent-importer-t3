# WI-005: Keep attachment references in the copied part of a fork

- Status: in-progress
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

## Follow-ups

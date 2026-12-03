# WI-006: An option for the size limit of a bundle

- Status: in-progress
- Plan item: –
- Depends on: WI-002, Perry WI-135
- Branch: `ssttevee/bundle-size-option`

## Goal

The first live import (2026-12-03) had a thread with its children of 384 MB. The converter refuses a bundle over 256 MiB (`LIMITS.tarBytes` in `src/bundle/build.ts`). Perry WI-135 makes the limit of the server a setting that the admin can change. The user decided that the limit must be overridable by hand. Add an option to the converter.

## Scope

1. `bundle` and `pick`: an option for the largest bundle (for example `--max-bundle-size <size>`, with `MiB` and `GiB` units or bytes). The default stays 256 MiB. Refuse 0 and values that are not numbers. The limit of one session file follows the same value. The other limits stay fixed.
2. When a bundle is too large, the message names the size, the limit, the option and the server setting (see Perry `docs/import-format.md` section 2 and Perry WI-135 for its name; if WI-135 is not merged, write "the import size setting of the server").
3. `upload`: when the server answers 413 `too_large`, show the limit from the answer (if the answer has it) and a hint about the server setting.
4. A bundle over 256 MiB gets a warning line: it works only with a server whose limit is larger.
5. Tests: the option parse, a bundle over the default with a larger option (use a small fake limit in tests, not a real 256 MiB file), the messages.
6. README: the option, in the section "Limits and losses".

## Acceptance criteria

- `bun test` and `bun run typecheck` pass.

## Log

## Follow-ups

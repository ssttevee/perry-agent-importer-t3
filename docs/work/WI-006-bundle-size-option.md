# WI-006: An option for the size limit of a bundle

- Status: done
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

What I did:

- Added `--max-bundle-size <size>` to `bundle` and `pick`. The size is whole bytes, or a whole number with `MiB` or `GiB` (any case). The default is 256 MiB. The tool refuses 0, signs, fractions, spaces, other units and values above `Number.MAX_SAFE_INTEGER` (exit code 2). The parser is `parseBundleSize` in `src/cli.ts`.
- The tool now measures the real size of the tar file (`tarSize` in `src/bundle/tar.ts`: headers, padded bodies, two end blocks). It checks this size, and each session file, against the limit. I removed the old check with a reserve of 1 MiB.
- The too-large message names the size, the limit, the option and "the import size setting of the server".
- A bundle over 256 MiB gets a warning. The warning goes to the output of the command. It is not in the manifest.
- `upload`: on 413 the tool shows "The server limit is N bytes." and a hint to select fewer threads or to ask an admin to change the setting. The limit comes from a numeric field (`limit_bytes`, `max_bytes` or `limit`), or from the message "larger than N bytes" that the Perry route sends today.
- Tests use small injected limits (`maxBundleBytes`, `warnAboveBytes`). No test writes a large file. README: the option, the limits and the 413 row.
- Codex (`gpt-6.1-terra`, high) made the plan and reviewed the diff.

What I did not do:

- The tool does not name the server setting. Perry WI-135 is not merged, and its name is not known. The vendored format document names only `api.max_import_bytes`, the internal field. The text says "the import size setting of the server". Change it when WI-135 is merged.
- The tool does not read the limit of the server before the upload.

- Orchestrator (2026-12-03): Perry WI-135 is merged. The messages and the README now name `api.max_import_bytes` and `PERRY_API_MAX_IMPORT_BYTES`.

## Follow-ups

- When Perry WI-135 is merged: put the name of the setting in the messages, in the README and in the hint of `upload`. Sync the vendored format (`scripts/sync-perry-format.sh`). Check the field that the 413 answer uses for the limit.
- An attachment that grows between the check of the size and the write of the tar can make a bundle over the limit. T3 attachment files do not change, so this is rare. A check at write time can close it.

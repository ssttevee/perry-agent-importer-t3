# WI-004: Five tests fail on Windows

- Status: done
- Plan item: none (found in the first CI run)
- Depends on: WI-001
- Branch: ssttevee/windows-tests

## Goal

The first CI run passed on Linux and macOS. On `windows-latest`, 5 of 87 tests failed:

- `tests/bundle.test.ts` and `tests/cli.test.ts`: a `beforeEach`/`afterEach` hook timed out (about 6 s).
- `long threads > the digest stays small for a thread with many messages`: timed out (5000 ms limit, ran 21 s).
- `review fixes > too many threads for the manifest limit are refused with the limit named`: the error was "the project folder is not a git repository, or it does not exist" instead of the manifest limit (and it ran 25 s).
- `the snapshot > a file that is not a database gives a clear error`: the read did not throw on Windows.

## Scope

1. Find the cause of each failure. Likely causes: slow process starts on Windows (`git`, `tar`) in the fixture setup, Windows paths in the project check, and `bun:sqlite` that opens a bad file without an error until the first query.
2. Fix real bugs in the code (for example the project check with Windows paths, and a clear error for a file that is not a database on all OSes). Make the test setup fast on Windows (for example, make the git fixture once per file, not once per test). Raise a timeout only when the log shows that time is the only problem.
3. The tests must pass on Windows and stay green on Linux and macOS.

## Log

Causes:

- `a file that is not a database gives a clear error`: the test used `Bun.write` and did not wait for it. On Windows the file was still empty when the test read it. An empty file is a valid empty database, so nothing threw. The code in `src` is correct: a probe on macOS and Windows showed that `bun:sqlite` gives "file is not a database" on both. Fix: the test uses `writeFileSync`.
- The other four failures (two hook time-outs, the 21 s digest test, the 25 s manifest test) were time problems. The fixture started `git init` and more git processes for each project, and each SQLite insert did a sync to disk. The "not a git repository" error in the manifest test came after Bun killed the timed-out test, so it was a side effect.
- The project check with Windows paths is not at fault. The test run on a Windows PC passes with the unchanged `src/reader/git.ts`.

What I did:

- `tests/fixtures/generate.ts`: the fixture writes the `.git` files directly and starts no git process. `lookupGit` still starts the real git. The fixture sets `PRAGMA synchronous = OFF`.
- `tests/reader.test.ts`: write the bad file in sync.
- No timeout was raised. No file in `src` changed.

Results: `bun test` (109 pass) and `bun run typecheck` pass on macOS. On a Windows PC the old code failed 1 test (the snapshot test). The new code passed 109 tests in two full runs (about 7.5 s each). A codex review found no problems.

What I did not do: I did not run the CI on GitHub. I did not push.

The orchestrator must check: the `windows-latest` CI run after the merge, because the CI runner is slower than the PC (the PC did not fail the four time tests even before the fix). Also check that the hand-made `.git` folders work with the git version of the macOS and Linux runners.

## Follow-ups

- Consider a file with no content as an error in `takeSnapshot` (now an empty file gives a later schema error).

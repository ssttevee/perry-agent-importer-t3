# WI-004: Five tests fail on Windows

- Status: in-progress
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

## Follow-ups

export interface GitInfo {
  remote: string;
  defaultBranch: string | null;
}

export type GitLookup = { ok: true; info: GitInfo } | { ok: false; reason: string };

function git(cwd: string, args: string[]): { code: number; out: string } {
  try {
    const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { code: result.exitCode, out: result.stdout.toString().trim() };
  } catch {
    return { code: 127, out: "" };
  }
}

/**
 * Remove credentials from a remote URL, so the bundle never holds a password or a token.
 * An http(s) URL loses all user information. Other URLs (ssh, git) lose the password and keep the user name.
 */
export function stripCredentials(remote: string): string {
  const web = remote.replace(/^(https?:\/\/)[^/@]*@/i, "$1");
  if (web !== remote) return web;
  return remote.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@:]*):[^/@]*@/i, "$1$2@");
}

/** Find the git remote and the default branch of the repository in a T3 project folder. */
export function lookupGit(workspaceRoot: string): GitLookup {
  const probe = git(workspaceRoot, ["rev-parse", "--git-dir"]);
  if (probe.code === 127) return { ok: false, reason: "git is not available on this machine" };
  if (probe.code !== 0) return { ok: false, reason: "the project folder is not a git repository, or it does not exist" };

  let remote = git(workspaceRoot, ["remote", "get-url", "origin"]);
  if (remote.code !== 0 || remote.out === "") {
    const names = git(workspaceRoot, ["remote"]).out.split(/\r?\n/).filter(Boolean);
    if (names.length === 1) remote = git(workspaceRoot, ["remote", "get-url", names[0]!]);
    else if (names.length > 1) return { ok: false, reason: "the repository has more than one remote and none is named origin" };
  }
  if (remote.code !== 0 || remote.out === "") return { ok: false, reason: "the repository has no git remote" };

  const head = git(workspaceRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const defaultBranch = head.code === 0 && head.out.startsWith("origin/") ? head.out.slice(7) : null;
  return { ok: true, info: { remote: stripCredentials(remote.out), defaultBranch } };
}

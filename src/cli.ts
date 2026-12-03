import { parseArgs } from "node:util";
import { BundleError, buildBundle, DEFAULT_MAX_BUNDLE_BYTES } from "./bundle/build.ts";
import { writeBundleFile } from "./bundle/write.ts";
import { DEFAULT_CONTEXT_WINDOW, ConvertError } from "./convert/session.ts";
import { MASK_WARNING, describeMask, newMaskStats } from "./convert/mask.ts";
import { stripControl } from "./convert/util.ts";
import { pickThreads, type PickGroup } from "./picker.ts";
import {
  UploadError, describeFailure, importUrl, isLoopback, readToken, summarizeBundle, uploadBundle,
} from "./upload.ts";
import { DEFAULT_LOGIN_TIMEOUT_SECONDS, MAX_LOGIN_TIMEOUT_SECONDS, login, systemBrowser, type OpenBrowser } from "./login.ts";
import { lookupGit } from "./reader/git.ts";
import { checkSchema } from "./reader/schema.ts";
import { ReaderError, resolveDatabasePath, takeSnapshot } from "./reader/snapshot.ts";
import { readProjects, readThreads, type T3Thread } from "./reader/t3.ts";
import type { Snapshot } from "./reader/snapshot.ts";
import pkg from "../package.json" with { type: "json" };

export interface Io {
  out(text: string): void;
  err(text: string): void;
  /** Ask the user a question. Return `null` at the end of the input. Absent when there is no input. */
  ask?(prompt: string): Promise<string | null>;
  /** `true` when a person reads the output and types the answers (a terminal). */
  interactive?: boolean;
  /** The environment variables. The default is `process.env`. */
  env?: Record<string, string | undefined>;
  /** Open a URL in the browser (login). The default opens the system browser. */
  openBrowser?: OpenBrowser;
  /** Tests only: a small warning threshold for the size of a bundle. */
  warnAboveBytes?: number;
  /** The HTTP client (login). The default is the global `fetch`. */
  fetch?: typeof fetch;
}

const USAGE = `Usage: perry-agent-importer-t3 <command> [options]

Commands:
  list [--project <name>] [--json] [--archived]
      Show the root threads of T3 Code, grouped by project.
  bundle [<thread id>...] --out <file.tar> [--force] [--archived] [--no-children] [--mask] [--max-bundle-size <size>]
      Write a Perry import bundle (perry-import-v1). The bundle holds each thread with its
      child threads (delegates, side chats and forks). With no thread id, in a terminal, the
      picker opens. It groups the threads by project and hides archived threads.
  pick --out <file.tar> [--project <name>] [--archived] [--no-children] [--mask] [--max-bundle-size <size>]
      Always open the picker. The same as "bundle" with no thread id.
  login --server <url> --token-file <file> [--timeout <seconds>] [--no-browser]
      Sign in to a Perry server in the browser and write a token to a new file (mode 0600).
      The tool never prints the token. Default timeout: ${DEFAULT_LOGIN_TIMEOUT_SECONDS} seconds.
  upload <file.tar> --server <url> --workspace <id> [--token-file <file>] [--token-env <name>] [--yes]
      Send a bundle to a Perry server. The token comes from a file or from an environment
      variable (default PERRY_TOKEN). It never comes from an argument. The tool warns that the
      bundle holds full transcripts and asks you to confirm. --yes confirms in a script.

Options for all commands:
  --db <path>               The T3 database file, or the folder that holds statev2.sqlite.
                            Default: ~/.t3/userdata
Options for bundle and pick:
  --attachments <folder>    The folder of the T3 attachment files. Default: <T3 folder>/attachments
  --context-window <tokens> The context window that the digest of a long thread plans for.
                            Default: ${DEFAULT_CONTEXT_WINDOW}
  --max-bundle-size <size>  The largest bundle, in bytes, or with MiB or GiB (for example 512MiB).
                            Default: 256MiB. A larger bundle works only with a server whose
                            import size setting is at least as large.
  --no-children             Leave out the child threads.
  --mask                    Replace common patterns of secrets (API keys, tokens, private keys)
                            in the text. MASKING IS NOT RELIABLE: it finds only common patterns.
                            Attachment files and images are not masked. Read the bundle before
                            you upload it.
Environment for upload: PERRY_SERVER, PERRY_WORKSPACE (instead of --server and --workspace).
  --version, --help
`;

/** Parse a size: whole bytes, or a whole number with MiB or GiB (any case). Return null when it is not valid. */
export function parseBundleSize(value: string): number | null {
  const m = /^([0-9]+)(MiB|GiB)?$/i.exec(value);
  if (!m) return null;
  const unit = m[2]?.toLowerCase();
  const bytes = BigInt(m[1]!) * (unit === "gib" ? 1024n ** 3n : unit === "mib" ? 1024n ** 2n : 1n);
  if (bytes < 1n || bytes > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(bytes);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function list(args: string[], io: Io): number {
  const { values } = parseArgs({
    args,
    options: {
      db: { type: "string" },
      project: { type: "string" },
      json: { type: "boolean", default: false },
      archived: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  const snapshot = takeSnapshot(resolveDatabasePath(values.db));
  try {
    checkSchema(snapshot.db);
    const projects = new Map(readProjects(snapshot.db).map((p) => [p.id, p]));
    const wanted = values.project?.toLowerCase();
    const threads = readThreads(snapshot.db).filter((t) => {
      if (t.deleted || !t.isRoot) return false;
      if (t.archived && !values.archived) return false;
      const project = projects.get(t.projectId);
      if (!project || project.deleted) return false;
      return wanted === undefined || project.title.toLowerCase() === wanted || project.id === values.project;
    });

    const remote = new Map<string, string | null>(); // project id -> reason when no remote
    for (const t of threads) {
      if (remote.has(t.projectId)) continue;
      const found = lookupGit(projects.get(t.projectId)!.workspaceRoot);
      remote.set(t.projectId, found.ok ? null : found.reason);
    }

    if (values.json) {
      io.out(
        JSON.stringify(
          threads.map((t) => ({
            id: t.id,
            title: t.title,
            project: { id: t.projectId, title: projects.get(t.projectId)!.title },
            provider: t.provider,
            model: t.model,
            branch: t.branch,
            createdAt: t.createdAt,
            updatedAt: t.updatedAt,
            archived: t.archived,
            itemCount: t.itemCount,
            sizeBytes: t.sizeBytes,
            importable: remote.get(t.projectId) === null,
            notImportableReason: remote.get(t.projectId) ?? null,
          })),
          null,
          2,
        ) + "\n",
      );
      return 0;
    }

    const byProject = new Map<string, typeof threads>();
    for (const t of threads) byProject.set(t.projectId, [...(byProject.get(t.projectId) ?? []), t]);
    const order = [...byProject.keys()].sort((a, b) =>
      projects.get(a)!.title.localeCompare(projects.get(b)!.title));
    if (order.length === 0) io.out("No threads found.\n");
    for (const id of order) {
      const reason = remote.get(id);
      const title = stripControl(projects.get(id)!.title);
      io.out(`${title} (${byProject.get(id)!.length} threads)${reason ? ` [cannot import: ${reason}]` : ""}\n`);
      for (const t of byProject.get(id)!.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
        const flag = t.archived ? " [archived]" : "";
        io.out(`  ${t.id}  ${t.updatedAt.slice(0, 16).replace("T", " ")}  ${t.provider}  ${formatSize(t.sizeBytes)}  ${stripControl(t.title)}${flag}\n`);
      }
    }
    return 0;
  } finally {
    snapshot.close();
  }
}

/** The root threads that the picker shows, grouped by project. */
function pickGroups(snapshot: Snapshot, opts: { archived: boolean; project?: string }): PickGroup[] {
  checkSchema(snapshot.db);
  const projects = new Map(readProjects(snapshot.db).map((p) => [p.id, p]));
  const all = readThreads(snapshot.db);
  const wanted = opts.project?.toLowerCase();
  const childCount = new Map<string, number>();
  const parentOf = new Map<string, T3Thread>(all.map((t) => [t.id, t]));
  for (const t of all) {
    if (t.isRoot || t.deleted) continue;
    // Count the child for its root.
    let cur: T3Thread | undefined = t;
    const seen = new Set<string>();
    while (cur && cur.parentId !== null && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = parentOf.get(cur.parentId);
    }
    if (cur && cur.parentId === null) childCount.set(cur.id, (childCount.get(cur.id) ?? 0) + 1);
  }
  const byProject = new Map<string, PickGroup>();
  for (const t of all) {
    if (t.deleted || !t.isRoot) continue;
    if (t.archived && !opts.archived) continue;
    const project = projects.get(t.projectId);
    if (!project || project.deleted) continue;
    if (wanted !== undefined && project.title.toLowerCase() !== wanted && project.id !== opts.project) continue;
    let group = byProject.get(t.projectId);
    if (!group) {
      const found = lookupGit(project.workspaceRoot);
      group = { projectId: project.id, title: project.title, blockedReason: found.ok ? null : found.reason, threads: [] };
      byProject.set(t.projectId, group);
    }
    group.threads.push({
      id: t.id,
      title: t.title,
      updatedAt: t.updatedAt,
      provider: t.provider,
      sizeBytes: t.sizeBytes,
      archived: t.archived,
      childCount: childCount.get(t.id) ?? 0,
    });
  }
  const groups = [...byProject.values()].sort((a, b) => a.title.localeCompare(b.title));
  for (const g of groups) g.threads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return groups;
}

async function bundle(args: string[], io: Io, forcePicker: boolean): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      db: { type: "string" },
      out: { type: "string" },
      force: { type: "boolean", default: false },
      attachments: { type: "string" },
      "context-window": { type: "string" },
      "max-bundle-size": { type: "string" },
      archived: { type: "boolean", default: false },
      project: { type: "string" },
      "no-children": { type: "boolean", default: false },
      mask: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  if (!values.out) {
    io.err("Give the output file with --out <file.tar>.\n");
    return 2;
  }
  if (forcePicker && positionals.length > 0) {
    io.err("The command pick takes no thread id. Use bundle <thread id>... for ids.\n");
    return 2;
  }
  let contextWindow: number | undefined;
  if (values["context-window"] !== undefined) {
    contextWindow = Number(values["context-window"]);
    if (!Number.isInteger(contextWindow) || contextWindow < 1000) {
      io.err("--context-window must be a whole number of tokens, 1000 or more.\n");
      return 2;
    }
  }
  let maxBundleBytes = DEFAULT_MAX_BUNDLE_BYTES;
  if (values["max-bundle-size"] !== undefined) {
    const parsed = parseBundleSize(values["max-bundle-size"]);
    if (parsed === null) {
      io.err("--max-bundle-size must be a positive whole number of bytes, MiB or GiB (for example 512MiB).\n");
      return 2;
    }
    maxBundleBytes = parsed;
  }
  const usePicker = positionals.length === 0;
  if (usePicker && !(io.interactive && io.ask)) {
    io.err("Give at least one thread id, or run the command in a terminal to use the picker.\n");
    return 2;
  }
  const snapshot = takeSnapshot(resolveDatabasePath(values.db));
  try {
    let ids = positionals;
    if (usePicker) {
      const picked = await pickThreads(pickGroups(snapshot, { archived: values.archived ?? false, project: values.project }), {
        out: (t) => io.out(t),
        ask: io.ask!,
      });
      if (picked === null || picked.length === 0) {
        io.out("Nothing selected. The tool wrote no bundle.\n");
        return 1;
      }
      ids = picked;
    }
    const mask = values.mask ? newMaskStats() : undefined;
    const built = buildBundle(snapshot, ids, {
      attachmentsDir: values.attachments,
      contextWindow,
      maxBundleBytes,
      warnAboveBytes: io.warnAboveBytes,
      appVersion: pkg.version,
      children: !values["no-children"],
      mask,
    });
    writeBundleFile(values.out, built.files, values.force ?? false);
    io.out(`Wrote ${values.out}: ${built.threads.length} thread(s), ${built.files.length} file(s).\n`);
    for (const w of built.warnings) io.out(`Warning: ${w}\n`);
    if (mask) io.out(`${describeMask(mask)}\nWarning: ${MASK_WARNING}\n`);
    io.out(
      "Notice: the bundle holds full transcripts. It can hold secrets, such as keys and passwords in tool output. Read it before you share it.\n",
    );
    return 0;
  } finally {
    snapshot.close();
  }
}

function formatBytes(bytes: number): string {
  return formatSize(bytes);
}

async function upload(args: string[], io: Io): Promise<number> {
  if (args.some((a) => a === "--token" || a.startsWith("--token="))) {
    io.err(
      "Do not give the token as an argument. Other users can see arguments (for example with ps).\n" +
        "Set the environment variable PERRY_TOKEN, or use --token-file <file>.\n",
    );
    return 2;
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      server: { type: "string" },
      workspace: { type: "string" },
      "token-file": { type: "string" },
      "token-env": { type: "string" },
      yes: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const env = io.env ?? process.env;
  if (positionals.length !== 1) {
    io.err("Give one bundle file: upload <file.tar> --server <url> --workspace <id>.\n");
    return 2;
  }
  const file = positionals[0]!;
  const server = values.server ?? env.PERRY_SERVER;
  const workspace = values.workspace ?? env.PERRY_WORKSPACE;
  if (!server || !workspace) {
    io.err("Give --server <url> and --workspace <id> (or set PERRY_SERVER and PERRY_WORKSPACE).\n");
    return 2;
  }
  const url = importUrl(server, workspace);
  const token = readToken({ tokenFile: values["token-file"], tokenEnv: values["token-env"], env });
  const summary = summarizeBundle(file);

  io.out(
    `The bundle ${file} (${formatBytes(summary.bytes)}) holds the full transcripts of ${summary.threads} thread(s) in ${summary.projects} project(s).\n` +
      "A transcript can hold secrets, such as keys and passwords in tool output, and private code.\n" +
      `The upload goes to ${url.origin}, workspace ${workspace}.\n`,
  );
  if (url.protocol === "http:" && !isLoopback(url)) {
    io.out("Warning: the server URL does not use https. The token and the transcripts go over the network without encryption.\n");
  }
  if (!values.yes) {
    if (!(io.interactive && io.ask)) {
      io.err("Not confirmed. Add --yes to upload from a script.\n");
      return 1;
    }
    const answer = (await io.ask("Upload this bundle? Type yes to continue: "))?.trim().toLowerCase();
    if (answer !== "yes" && answer !== "y") {
      io.out("Cancelled. Nothing was sent.\n");
      return 1;
    }
  }

  const result = await uploadBundle({ file, url, token });
  if (!result.ok) {
    io.err(describeFailure(result).join("\n") + "\n");
    return 1;
  }
  const { answer } = result;
  io.out(`Imported ${answer.sessions.length} session(s)`);
  io.out(answer.source ? ` (written by ${answer.source.app} ${answer.source.version}):\n` : ":\n");
  for (const s of answer.sessions) io.out(`  ${s.key} -> session ${s.session_id}\n`);
  for (const w of answer.warnings) io.out(`Warning: ${w}\n`);
  return 0;
}

async function loginCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      server: { type: "string" },
      "token-file": { type: "string" },
      timeout: { type: "string" },
      "no-browser": { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const env = io.env ?? process.env;
  const server = values.server ?? env.PERRY_SERVER;
  const tokenFile = values["token-file"];
  if (positionals.length > 0 || !server || !tokenFile) {
    io.err("Give --server <url> (or set PERRY_SERVER) and --token-file <file>.\n");
    return 2;
  }
  let seconds = DEFAULT_LOGIN_TIMEOUT_SECONDS;
  if (values.timeout !== undefined) {
    seconds = Number(values.timeout);
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_LOGIN_TIMEOUT_SECONDS) {
      io.err(`--timeout must be a number of seconds, more than 0 and at most ${MAX_LOGIN_TIMEOUT_SECONDS}.\n`);
      return 2;
    }
  }
  await login({
    server,
    tokenFile,
    timeoutMs: seconds * 1000,
    openBrowser: values["no-browser"] ? undefined : (io.openBrowser ?? systemBrowser),
    fetch: io.fetch ?? fetch,
    print: (t) => io.out(t),
  });
  return 0;
}

/** Run a command. Return the exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "list":
        return list(rest, io);
      case "bundle":
        return await bundle(rest, io, false);
      case "pick":
        return await bundle(rest, io, true);
      case "login":
        return await loginCommand(rest, io);
      case "upload":
        return await upload(rest, io);
      case "--version":
      case "-v":
        io.out(`${pkg.version}\n`);
        return 0;
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.out(USAGE);
        return command === undefined ? 2 : 0;
      default:
        io.err(`Unknown command: ${command}\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof BundleError) {
      io.err(`The tool wrote no bundle:\n${error.problems.map((p) => `- ${p}`).join("\n")}\n`);
      return 1;
    }
    if (error instanceof ReaderError || error instanceof ConvertError || error instanceof UploadError) {
      io.err(`Error: ${error.message}\n`);
      return 1;
    }
    if (error instanceof TypeError && "code" in error && String((error as any).code).startsWith("ERR_PARSE_ARGS")) {
      io.err(`Error: ${error.message}\n`);
      return 2;
    }
    io.err(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

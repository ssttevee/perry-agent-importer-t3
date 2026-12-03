import { parseArgs } from "node:util";
import { BundleError, buildBundle } from "./bundle/build.ts";
import { writeBundleFile } from "./bundle/write.ts";
import { DEFAULT_CONTEXT_WINDOW, ConvertError } from "./convert/session.ts";
import { stripControl } from "./convert/util.ts";
import { lookupGit } from "./reader/git.ts";
import { checkSchema } from "./reader/schema.ts";
import { ReaderError, resolveDatabasePath, takeSnapshot } from "./reader/snapshot.ts";
import { readProjects, readThreads } from "./reader/t3.ts";
import pkg from "../package.json" with { type: "json" };

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

const USAGE = `Usage: perry-agent-importer-t3 <command> [options]

Commands:
  list [--project <name>] [--json] [--archived]
      Show the root threads of T3 Code, grouped by project.
  bundle <thread id>... --out <file.tar> [--force]
      Write a Perry import bundle (perry-import-v1) for the threads.

Options for all commands:
  --db <path>               The T3 database file, or the folder that holds statev2.sqlite.
                            Default: ~/.t3/userdata
Options for bundle:
  --attachments <folder>    The folder of the T3 attachment files. Default: <T3 folder>/attachments
  --context-window <tokens> The context window that the digest of a long thread plans for.
                            Default: ${DEFAULT_CONTEXT_WINDOW}
  --version, --help
`;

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

function bundle(args: string[], io: Io): number {
  const { values, positionals } = parseArgs({
    args,
    options: {
      db: { type: "string" },
      out: { type: "string" },
      force: { type: "boolean", default: false },
      attachments: { type: "string" },
      "context-window": { type: "string" },
    },
    allowPositionals: true,
  });
  if (!values.out) {
    io.err("Give the output file with --out <file.tar>.\n");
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
  const snapshot = takeSnapshot(resolveDatabasePath(values.db));
  try {
    const built = buildBundle(snapshot, positionals, {
      attachmentsDir: values.attachments,
      contextWindow,
      appVersion: pkg.version,
    });
    writeBundleFile(values.out, built.files, values.force ?? false);
    io.out(`Wrote ${values.out}: ${built.threads.length} thread(s), ${built.files.length} file(s).\n`);
    for (const w of built.warnings) io.out(`Warning: ${w}\n`);
    io.out(
      "Notice: the bundle holds full transcripts. It can hold secrets, such as keys and passwords in tool output. Read it before you share it.\n",
    );
    return 0;
  } finally {
    snapshot.close();
  }
}

/** Run a command. Return the exit code. */
export function run(argv: string[], io: Io): number {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "list":
        return list(rest, io);
      case "bundle":
        return bundle(rest, io);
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
    if (error instanceof ReaderError || error instanceof ConvertError) {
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

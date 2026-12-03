#!/usr/bin/env bun
import { createInterface } from "node:readline/promises";
import { run } from "./cli.ts";

const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
const closed = rl ? new Promise<null>((resolve) => rl.once("close", () => resolve(null))) : undefined;

/** Read one line from the terminal. Return `null` at the end of the input. */
const ask = rl
  ? (prompt: string): Promise<string | null> => Promise.race([rl.question(prompt).catch(() => null), closed!])
  : undefined;

const code = await run(process.argv.slice(2), {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
  ask,
  interactive,
});
rl?.close();
process.exitCode = code;

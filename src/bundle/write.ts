import { existsSync, renameSync, rmSync } from "node:fs";
import { writeTarFile, type TarFile } from "./tar.ts";

/** Write the tar file to a temporary name first. Rename it only when all data is written. */
export function writeBundleFile(outPath: string, files: TarFile[], overwrite: boolean): void {
  if (existsSync(outPath) && !overwrite) {
    throw new Error(`The file ${outPath} exists. Use --force to replace it.`);
  }
  const temp = `${outPath}.partial-${process.pid}`;
  try {
    writeTarFile(temp, files);
    // rename replaces an existing file in one step on Linux, macOS and Windows. The old file stays until then.
    renameSync(temp, outPath);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

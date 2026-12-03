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
    if (overwrite) rmSync(outPath, { force: true });
    renameSync(temp, outPath);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

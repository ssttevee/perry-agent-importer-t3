import { closeSync, openSync, writeSync } from "node:fs";

/** One regular file of a tar file. `data` can be a function, so a big file is read late. */
export interface TarFile {
  path: string;
  data: Uint8Array | (() => Uint8Array);
}

const BLOCK = 512;
const encoder = new TextEncoder();

function putString(header: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = encoder.encode(value);
  if (bytes.length > length) throw new Error(`The tar field is too long: ${value}`);
  header.set(bytes, offset);
}

function putOctal(header: Uint8Array, offset: number, length: number, value: number): void {
  // The field holds the number in octal, with zeros in front and a final NUL.
  const text = value.toString(8).padStart(length - 1, "0");
  if (text.length > length - 1) throw new Error("The number does not fit in the tar field.");
  putString(header, offset, length, text);
}

/** Split a path in the ustar `prefix` and `name` fields. */
export function splitUstarPath(path: string): { prefix: string; name: string } {
  const length = encoder.encode(path).length;
  if (length <= 100) return { prefix: "", name: path };
  for (let i = path.length - 1; i > 0; i--) {
    if (path[i] !== "/") continue;
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (encoder.encode(prefix).length <= 155 && encoder.encode(name).length <= 100 && name.length > 0) {
      return { prefix, name };
    }
  }
  throw new Error(`The path is too long for a tar file: ${path}`);
}

/** Make the 512 byte header of a regular file (POSIX ustar). */
export function ustarHeader(path: string, size: number): Uint8Array {
  const header = new Uint8Array(BLOCK);
  const { prefix, name } = splitUstarPath(path);
  putString(header, 0, 100, name);
  putOctal(header, 100, 8, 0o644);
  putOctal(header, 108, 8, 0);
  putOctal(header, 116, 8, 0);
  putOctal(header, 124, 12, size);
  putOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156); // The checksum counts these 8 bytes as spaces.
  header[156] = "0".charCodeAt(0);
  putString(header, 257, 6, "ustar\0");
  putString(header, 263, 2, "00");
  putString(header, 345, 155, prefix);
  let sum = 0;
  for (const byte of header) sum += byte;
  putString(header, 148, 7, sum.toString(8).padStart(6, "0") + "\0");
  header[155] = 0x20;
  return header;
}

/** The size of a tar file with regular files of these sizes: the headers, the padded bodies and the two end blocks. */
export function tarSize(sizes: Iterable<number>): number {
  let total = BLOCK * 2;
  for (const size of sizes) total += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  return total;
}

/** Write all bytes. `writeSync` can write fewer bytes than we give, so loop until all are written. */
function writeAll(fd: number, data: Uint8Array): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) throw new Error("The write to the tar file made no progress.");
    offset += written;
  }
}

/** Write a tar file with the files in the given order. The function writes to `outPath` directly. */
export function writeTarFile(outPath: string, files: Iterable<TarFile>): void {
  const fd = openSync(outPath, "w");
  try {
    for (const file of files) {
      const data = typeof file.data === "function" ? file.data() : file.data;
      writeAll(fd, ustarHeader(file.path, data.length));
      writeAll(fd, data);
      const padding = (BLOCK - (data.length % BLOCK)) % BLOCK;
      if (padding > 0) writeAll(fd, new Uint8Array(padding));
    }
    writeAll(fd, new Uint8Array(BLOCK * 2));
  } finally {
    closeSync(fd);
  }
}

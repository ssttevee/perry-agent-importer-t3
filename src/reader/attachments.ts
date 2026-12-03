import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface FoundAttachment {
  path: string;
  size: number;
}

/**
 * The attachment files of T3. The file name is the attachment id and an extension.
 * The id comes from the database and is never joined to a path: the store looks it up
 * in a list of the real file names.
 */
export class AttachmentStore {
  private index: Map<string, string> | null = null;

  constructor(private readonly dir: string) {}

  private load(): Map<string, string> {
    if (this.index) return this.index;
    const index = new Map<string, string>();
    if (existsSync(this.dir)) {
      for (const name of readdirSync(this.dir)) {
        const dot = name.lastIndexOf(".");
        index.set(dot > 0 ? name.slice(0, dot) : name, name);
        index.set(name, name);
      }
    }
    this.index = index;
    return index;
  }

  find(id: string): FoundAttachment | null {
    const name = this.load().get(id);
    if (!name) return null;
    const path = join(this.dir, name);
    try {
      const stat = statSync(path);
      return stat.isFile() ? { path, size: stat.size } : null;
    } catch {
      return null;
    }
  }
}

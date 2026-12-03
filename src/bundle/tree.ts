import type { T3Thread } from "../reader/t3.ts";
import { clip, stripControl } from "../convert/util.ts";

export type ThreadKind = "root" | "delegate" | "side_chat" | "fork";

/** One thread of the bundle, with the place that it gets in the Perry tree. */
export interface PlannedThread {
  thread: T3Thread;
  kind: ThreadKind;
  /** The parent in the bundle, or `null` for a root. */
  parent: PlannedThread | null;
  /**
   * `true` when the parent in the bundle is not the parent in T3. The thread is a delegate of the
   * nearest root or fork, and its title names the old parent.
   */
  flattened: boolean;
  /** The title that the bundle shows. */
  title: string;
  /** The title of the parent in T3, for a flattened thread. */
  oldParentTitle: string | null;
}

export interface TreePlan {
  /** Parents come before their children. */
  threads: PlannedThread[];
  warnings: string[];
}

function label(thread: T3Thread): string {
  return `"${clip(stripControl(thread.title), 60)}"`;
}

/** The title of a flattened thread holds the title of its old parent (research decision 3). */
export function flattenedTitle(title: string, oldParentTitle: string): string {
  const parent = clip(stripControl(oldParentTitle), 150) || "parent";
  const own = stripControl(title) || "Untitled thread";
  const suffix = ` (T3 parent: ${parent})`;
  return clip(clip(own, 1024 - Array.from(suffix).length) + suffix, 1024);
}

/**
 * Plan the threads of a bundle for some root threads of T3. A child gets its own parent when
 * the format allows it. The format needs a parent that is a root or a fork, so a deeper thread
 * becomes a delegate of the nearest root or fork. A deleted child, and a child of another
 * project, is left out with a warning.
 */
export function planTree(roots: T3Thread[], all: T3Thread[], includeChildren: boolean): TreePlan {
  const warnings: string[] = [];
  const planned: PlannedThread[] = [];
  const children = new Map<string, T3Thread[]>();
  for (const t of all) {
    if (t.parentId === null || t.relationship === null) continue;
    children.set(t.parentId, [...(children.get(t.parentId) ?? []), t]);
  }
  for (const list of children.values()) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  const seen = new Set<string>();

  /**
   * `node` is a thread of T3 whose children we visit. `placed` is its place in the bundle, or
   * `null` when the tool left it out. `anchor` is the nearest root or fork in the bundle.
   */
  const visit = (node: T3Thread, placed: PlannedThread | null, anchor: PlannedThread, root: T3Thread): void => {
    for (const child of children.get(node.id) ?? []) {
      if (seen.has(child.id)) continue; // A cycle or a repeated child in the data.
      seen.add(child.id);
      if (child.deleted) {
        warnings.push(`The thread ${label(child)} is deleted in T3. It is not in the bundle.`);
        visit(child, null, anchor, root);
        continue;
      }
      if (child.projectId !== root.projectId) {
        warnings.push(`The thread ${label(child)} belongs to another project than its root. It is not in the bundle.`);
        visit(child, null, anchor, root);
        continue;
      }
      const natural = placed !== null && (placed.kind === "root" || placed.kind === "fork");
      let item: PlannedThread;
      if (natural) {
        const kind: ThreadKind = child.relationship === "subagent" ? "delegate" : child.sideChat ? "side_chat" : "fork";
        item = { thread: child, kind, parent: placed, flattened: false, title: child.title, oldParentTitle: null };
      } else {
        item = {
          thread: child,
          kind: "delegate",
          parent: anchor,
          flattened: true,
          title: flattenedTitle(child.title, node.title),
          oldParentTitle: node.title,
        };
        warnings.push(
          `The thread ${label(child)} was nested in T3. In the bundle it is a delegate of ${label(anchor.thread)}, and its title names its old parent.`,
        );
      }
      planned.push(item);
      visit(child, item, item.kind === "fork" ? item : anchor, root);
    }
  };

  for (const root of roots) {
    seen.add(root.id);
    const item: PlannedThread = { thread: root, kind: "root", parent: null, flattened: false, title: root.title, oldParentTitle: null };
    planned.push(item);
    if (includeChildren) visit(root, item, item, root);
  }
  return { threads: planned, warnings };
}

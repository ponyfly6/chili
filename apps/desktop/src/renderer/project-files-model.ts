import type { DesktopDirectoryListing } from "../shared/contracts.js";
import type { DiffFile } from "./diff-model.js";

export type DirectoryState =
  | { status: "loading" }
  | { status: "ready"; entries: DesktopDirectoryListing["entries"]; truncated: boolean }
  | { status: "error"; message: string };

export interface TreeRow {
  path: string;
  name: string;
  kind: "directory" | "file";
  depth: number;
  expanded: boolean;
  /** The directory is expanded but its entries are still loading or failed. */
  state?: "loading" | "error";
}

export type ChangeMark = "M" | "A" | "D" | "R";

export function childPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

/** `a/b/c.ts` → `["a", "a/b"]`: the directories to expand to reveal a file. */
export function ancestorDirectories(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}

/**
 * The rows the tree draws, depth first. A filter matches file and directory names among
 * the directories loaded so far; it keeps the matches' ancestors and opens them.
 */
export function visibleRows(directories: ReadonlyMap<string, DirectoryState>, expanded: ReadonlySet<string>, filter = ""): TreeRow[] {
  const query = filter.trim().toLowerCase();
  const rows: TreeRow[] = [];
  const matches = new Map<string, boolean>();
  const matching = (path: string, name: string, kind: TreeRow["kind"]): boolean => {
    const known = matches.get(path);
    if (known !== undefined) return known;
    let result = name.toLowerCase().includes(query);
    if (!result && kind === "directory") {
      const state = directories.get(path);
      result = state?.status === "ready" && state.entries.some((entry) => matching(childPath(path, entry.name), entry.name, entry.kind));
    }
    matches.set(path, result);
    return result;
  };
  const walk = (directory: string, depth: number) => {
    const state = directories.get(directory);
    if (state?.status !== "ready") return;
    for (const entry of state.entries) {
      const path = childPath(directory, entry.name);
      if (query && !matching(path, entry.name, entry.kind)) continue;
      const open = entry.kind === "directory" && (expanded.has(path) || (Boolean(query) && hasMatchingChild(path)));
      const child = directories.get(path);
      const pending = open && child?.status !== "ready" ? child?.status === "error" ? "error" as const : "loading" as const : undefined;
      rows.push({ path, name: entry.name, kind: entry.kind, depth, expanded: open, ...(pending ? { state: pending } : {}) });
      if (open) walk(path, depth + 1);
    }
  };
  const hasMatchingChild = (path: string): boolean => {
    const state = directories.get(path);
    return state?.status === "ready" && state.entries.some((entry) => matching(childPath(path, entry.name), entry.name, entry.kind));
  };
  walk("", 0);
  return rows;
}

/** Uncommitted changes by path, as git reports them for the working tree. */
export function changeMarks(files: readonly DiffFile[]): Map<string, ChangeMark> {
  const marks = new Map<string, ChangeMark>();
  for (const file of files) {
    const mark = file.kind === "added" ? "A" : file.kind === "deleted" ? "D" : file.kind === "renamed" ? "R" : file.kind === "metadata" ? undefined : "M";
    if (mark) marks.set(file.path, mark);
  }
  return marks;
}

/** Directories that contain a change, so a collapsed folder still shows there is something inside. */
export function changedDirectories(marks: ReadonlyMap<string, ChangeMark>): Set<string> {
  const directories = new Set<string>();
  for (const path of marks.keys()) for (const directory of ancestorDirectories(path)) directories.add(directory);
  return directories;
}

/** Tabs keep their order; a newly opened file goes after the active one, and the list stays bounded. */
export function openTab(tabs: readonly string[], active: string | undefined, path: string, limit = 8): string[] {
  if (tabs.includes(path)) return [...tabs];
  const at = active ? tabs.indexOf(active) + 1 : tabs.length;
  const next = [...tabs.slice(0, at), path, ...tabs.slice(at)];
  while (next.length > limit) {
    const drop = next.findIndex((candidate) => candidate !== path && candidate !== active);
    next.splice(drop === -1 ? 0 : drop, 1);
  }
  return next;
}

/** The tab to show after closing one: its right neighbour, else its left. */
export function closeTab(tabs: readonly string[], active: string | undefined, path: string): { tabs: string[]; active: string | undefined } {
  const index = tabs.indexOf(path);
  if (index === -1) return { tabs: [...tabs], active };
  const next = tabs.filter((candidate) => candidate !== path);
  if (active !== path) return { tabs: next, active };
  return { tabs: next, active: next[index] ?? next[index - 1] };
}

export function fileLanguage(path: string): string | undefined {
  const name = path.split("/").at(-1)?.toLowerCase() ?? "";
  if (name === "dockerfile") return "dockerfile";
  if (name === "makefile") return "makefile";
  const extension = name.includes(".") ? name.split(".").at(-1)! : "";
  return extension || undefined;
}

export function lineCount(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) lines += 1;
  return text.endsWith("\n") ? lines - 1 : lines;
}

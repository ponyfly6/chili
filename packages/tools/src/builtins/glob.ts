import { assertReadableFileResources, isToolOutputPath, readableFileResources } from "../file-resource-access.js";
import { opendir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { ChiliToolDefinition, ValidationResult } from "../types.js";
import { displayToolPath, resolveReadablePath, toPosixRelative } from "../workspace-path.js";

/** Directory entries a single glob may inspect; whole-disk roots stop here instead of running unbounded. */
const MAX_GLOB_SCAN_ENTRIES = 250_000;

export interface GlobInput {
  pattern: string;
  path?: string;
  limit?: number;
}

export function createGlobTool(): ChiliToolDefinition<GlobInput> {
  return {
    name: "glob",
    codeMode: true,
    outputSchema: {
      type: "object",
      required: ["paths", "truncated"],
      properties: {
        paths: { type: "array", items: { type: "string" }, description: "Matching file paths: workspace-relative inside the workspace, absolute outside it; each item is a complete path." },
        truncated: { type: "boolean", description: "The match or scan limit stopped the scan; additional matches may exist." },
      },
    },
    aliases: ["file_glob"],
    searchHint: "Find workspace files by glob pattern such as **/*.ts or packages/*/package.json.",
    description: "Find files using a glob pattern under the workspace or an absolute directory path. Supports *, **, and ?; use separate calls instead of brace expansion.",
    risk: "read",
    resourcePolicy: "filesystem",
    isReadOnly: true,
    isConcurrencySafe: true,
    maxResultOutputBytes: 20_000,
    inputSchema: {
      type: "object",
      required: ["pattern"],
      properties: {
        pattern: {
          type: "string",
          description: "Glob pattern using *, **, or ?. Brace expansion such as *.{ts,tsx} is not supported; use separate glob calls. Literal braces remain supported.",
        },
        path: { type: "string" },
        limit: { type: "number" },
      },
    },
    validate(input): ValidationResult<GlobInput> {
      if (!isRecord(input)) return { ok: false, message: "expected an object" };
      const pattern = input.pattern;
      const path = input.path;
      const limit = input.limit;

      if (typeof pattern !== "string" || pattern.trim().length === 0) {
        return { ok: false, message: "pattern must be a non-empty string" };
      }
      if (hasBraceExpansionSyntax(pattern)) {
        return {
          ok: false,
          message: "glob brace expansion is not supported; use separate glob calls instead",
        };
      }
      if (path !== undefined && (typeof path !== "string" || path.trim().length === 0)) {
        return { ok: false, message: "path must be a non-empty string" };
      }
      if (limit !== undefined && !isPositiveInteger(limit)) {
        return { ok: false, message: "limit must be a positive integer" };
      }

      const value: GlobInput = { pattern };
      if (path !== undefined) value.path = path;
      if (limit !== undefined) value.limit = limit;
      return { ok: true, value };
    },
    resources(input) {
      return {
        permission: "glob",
        patterns: [input.path ? `${input.path}/${input.pattern}` : input.pattern],
        metadata: {
          pattern: input.pattern,
          path: input.path,
        },
      };
    },
    async execute(input, context) {
      const workspace = resolve(context.cwd);
      const root = input.path
        ? await resolveReadablePath(workspace, input.path, { allowWorkspaceRoot: true })
        : { absolutePath: workspace, displayPath: ".", outsideWorkspace: false };
      const info = await stat(root.absolutePath);
      if (!info.isDirectory()) {
        throw new Error(`glob path must be a directory: ${root.displayPath}`);
      }

      const matcher = globMatcher(input.pattern);
      const limit = input.limit ?? 100;
      const matches: string[] = [];
      const resources: string[] = [];
      let truncated = false;
      let candidates: string[] = [];
      const flushCandidates = async () => {
        for (const resource of await readableFileResources(context, candidates)) {
          resources.push(resource);
          matches.push(displayToolPath(workspace, resource));
          if (matches.length >= limit) {
            truncated = true;
            break;
          }
        }
        candidates = [];
      };

      const scan = { remaining: MAX_GLOB_SCAN_ENTRIES, exhausted: false };
      for await (const file of walkFiles(root.absolutePath, workspace, scan)) {
        context.signal.throwIfAborted();
        const relativeToRoot = toPosixRelative(root.absolutePath, file);
        if (!matcher(relativeToRoot)) continue;
        candidates.push(file);
        if (candidates.length < Math.min(128, limit - matches.length)) continue;
        await flushCandidates();
        if (truncated) break;
      }
      if (candidates.length > 0) await flushCandidates();
      if (scan.exhausted) truncated = true;

      await assertReadableFileResources(context, resources);
      matches.sort((left, right) => left.localeCompare(right));
      const output = matches.length ? matches.join("\n") : "(no matches)";
      return {
        title: `glob ${input.pattern}`,
        output: !truncated ? output : scan.exhausted && matches.length < limit
          ? `${output}\n[scan stopped after ${MAX_GLOB_SCAN_ENTRIES} entries; narrow the path]`
          : `${output}\n[truncated after ${limit} matches]`,
        structuredData: { paths: matches, truncated },
        metadata: {
          pattern: input.pattern,
          path: input.path,
          count: matches.length,
          truncated,
          outsideWorkspace: root.outsideWorkspace,
        },
      };
    },
  };
}

async function* walkFiles(root: string, workspace: string, scan: { remaining: number; exhausted: boolean }): AsyncGenerator<string> {
  if (isToolOutputPath(toPosixRelative(workspace, root))) return;
  let dir;
  try {
    dir = await opendir(root);
  } catch (error) {
    // Whole-disk scans skip directories the current user cannot list.
    if (isPermissionError(error)) return;
    throw error;
  }
  for await (const entry of dir) {
    if (scan.remaining <= 0) {
      scan.exhausted = true;
      return;
    }
    scan.remaining -= 1;
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const absolutePath = resolve(root, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(absolutePath, workspace, scan);
      if (scan.exhausted) return;
    } else if (entry.isFile()) {
      yield absolutePath;
    }
  }
}

function isPermissionError(error: unknown): boolean {
  return isRecord(error) && (error.code === "EACCES" || error.code === "EPERM");
}

function globMatcher(pattern: string): (path: string) => boolean {
  const normalized = pattern.split(/[\\/]/).join("/");
  const regex = new RegExp(`^${globToRegex(normalized)}$`);
  return (path) => regex.test(path);
}

function globToRegex(pattern: string): string {
  let regex = "";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index] ?? "";
    const next = pattern[index + 1];
    const afterNext = pattern[index + 2];
    if (char === "*" && next === "*" && afterNext === "/") {
      regex += "(?:.*/)?";
      index += 2;
    } else if (char === "*" && next === "*") {
      regex += ".*";
      index++;
    } else if (char === "*") {
      regex += "[^/]*";
    } else if (char === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegex(char);
    }
  }
  return regex;
}

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function hasBraceExpansionSyntax(pattern: string): boolean {
  for (let start = 0; start < pattern.length; start++) {
    if (pattern[start] !== "{") continue;
    let depth = 1;
    for (let end = start + 1; end < pattern.length; end++) {
      const char = pattern[end];
      if (char === "{") {
        depth++;
        continue;
      }
      if (char !== "}") continue;
      depth--;
      if (depth !== 0) continue;

      const body = pattern.slice(start + 1, end);
      if (hasTopLevelBraceAlternatives(body) || isBraceSequence(body) || hasBraceExpansionSyntax(body)) {
        return true;
      }
      start = end;
      break;
    }
  }
  return false;
}

function hasTopLevelBraceAlternatives(body: string): boolean {
  let depth = 0;
  for (const char of body) {
    if (char === "{") depth++;
    else if (char === "}") depth--;
    else if (char === "," && depth === 0) return true;
  }
  return false;
}

function isBraceSequence(body: string): boolean {
  return /^(?:(?:[+-]?\d+)\.\.(?:[+-]?\d+)|[A-Za-z]\.\.[A-Za-z])(?:\.\.[+-]?\d+)?$/u.test(body);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

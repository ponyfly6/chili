import { canonicalResourcePattern } from "../resource-policy.js";
import {
  planDirectWrites,
  recheckDirectWrite,
  type ClassifiedDirectWrite,
  type DirectWriteRequest,
} from "../direct-write-targets.js";
import { assertFileTextUnchanged, writeFileTextIfUnchanged } from "../file-mutation.js";
import { recordOwnedFileVersion, withFileOperationLocks } from "../file-operation-lock.js";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ChiliToolDefinition, ChiliToolExecutionContext, ValidationResult } from "../types.js";

export interface ApplyPatchInput {
  patchText?: string;
  operations: ApplyPatchOperation[];
}

export type ApplyPatchOperation = CreateFileOperation | ReplaceTextOperation | DeleteFileOperation | RawPatchUpdateOperation;

export interface CreateFileOperation {
  type: "create";
  path: string;
  content: string;
  overwrite?: boolean;
}

export interface ReplaceTextOperation {
  type: "replace";
  path: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export interface DeleteFileOperation {
  type: "delete";
  path: string;
}

export interface RawPatchUpdateOperation {
  type: "raw_update";
  path: string;
  movePath?: string;
  chunks: RawPatchChunk[];
}

export interface RawPatchChunk {
  oldLines: string[];
  newLines: string[];
}

/** One resolved path of an operation and the check to repeat right before mutating it. */
interface PatchTarget {
  path: string;
  logicalPath: string;
  display: string;
  recheck: () => Promise<void>;
}

interface AppliedOperation {
  type: ApplyPatchOperation["type"];
  path: string;
  changed: boolean;
  detail: string;
}

export function createApplyPatchTool(): ChiliToolDefinition<ApplyPatchInput> {
  return {
    name: "apply_patch",
    codeMode: true,
    outputSchema: {
      type: "object",
      required: ["operations", "changedCount"],
      properties: {
        operations: {
          type: "array",
          items: { type: "object", required: ["type", "path", "changed", "detail"], properties: {
            type: { type: "string", enum: ["create", "replace", "delete", "raw_update"] },
            path: { type: "string" }, changed: { type: "boolean" }, detail: { type: "string" },
          } },
        },
        changedCount: { type: "integer" },
      },
    },
    searchHint: "Apply structured create, replace, delete, or raw patch operations to workspace files.",
    description: "Apply structured patch text to files inside the workspace. Paths outside it or to protected metadata need an approved write; the whole patch is checked before any change.",
    risk: "write",
    resourcePolicy: "filesystem",
    isReadOnly: false,
    isConcurrencySafe: false,
    isDestructive: (input) => input.operations.some((operation) => operation.type === "delete"),
    maxResultOutputBytes: 100_000,
    inputSchema: {
      type: "object",
      properties: {
        patchText: { type: "string" },
        operations: {
          type: "array",
          items: {
            type: "object",
          },
        },
      },
    },
    validate(input): ValidationResult<ApplyPatchInput> {
      if (!isRecord(input)) return { ok: false, message: "expected an object" };

      if (typeof input.patchText === "string") {
        const parsed = parsePatchText(input.patchText);
        if (!parsed.ok) return parsed;
        return {
          ok: true,
          value: {
            patchText: input.patchText,
            operations: parsed.value,
          },
        };
      }

      if (!Array.isArray(input.operations) || input.operations.length === 0) {
        return { ok: false, message: "patchText or operations must be provided" };
      }

      const operations: ApplyPatchOperation[] = [];
      for (const [index, raw] of input.operations.entries()) {
        const parsed = parseOperation(raw, index);
        if (!parsed.ok) return parsed;
        operations.push(parsed.value);
      }

      return { ok: true, value: { operations } };
    },
    async prepareInput(input, context) {
      const canonical = (path: string) => canonicalResourcePattern(context.cwd, path, true, { allowOutsideWorkspace: true, allowMultiLink: true });
      const operations = await Promise.all(input.operations.map(async (operation) => ({
        ...operation,
        path: await canonical(operation.path),
        ...(operation.type === "raw_update" && operation.movePath ? { movePath: await canonical(operation.movePath) } : {}),
      })));
      return { ...input, operations };
    },
    resources(input) {
      return {
        permission: "edit",
        patterns: input.operations.flatMap((operation) => operation.type === "raw_update" && operation.movePath ? [operation.path, operation.movePath] : [operation.path]),
        metadata: {
          operationCount: input.operations.length,
          source: input.patchText ? "patchText" : "operations",
          operations: input.operations.map((operation) => ({
            type: operation.type,
            path: operation.path,
            ...(operation.type === "raw_update" && operation.movePath ? { movePath: operation.movePath } : {}),
          })),
          writeTargets: input.operations.flatMap(patchWriteRequests),
        },
      };
    },
    async execute(input, context) {
      const workspace = context.cwd;
      const requests = input.operations.map(patchWriteRequests);
      // The whole patch is classified and authorized before any lock or change.
      const plan = await planDirectWrites(context, requests.flat());
      const grouped: ClassifiedDirectWrite[][] = [];
      let offset = 0;
      for (const operationRequests of requests) {
        grouped.push(plan.targets.slice(offset, offset + operationRequests.length));
        offset += operationRequests.length;
      }
      return withFileOperationLocks(plan.targets.map((target) => target.logicalPath), context.signal, async () => {
        const applied: AppliedOperation[] = [];
        const touched = new Set<string>();

        for (const [index, operation] of input.operations.entries()) {
          await context.assertCurrentAuthorization?.();
          const targets = grouped[index]!.map((classified): PatchTarget => ({
            path: classified.canonicalPath,
            logicalPath: classified.logicalPath,
            display: classified.displayPath,
            recheck: async () => { await recheckDirectWrite(context, classified, { compareIdentity: !touched.has(classified.canonicalPath) }); },
          }));
          // Each operation re-verifies its own targets after the locks are held;
          // identity is compared again right before each mutation.
          for (const classified of grouped[index]!) await recheckDirectWrite(context, classified, { compareIdentity: false });
          const [target, destination] = targets as [PatchTarget, PatchTarget | undefined];
          await assertPatchReadState(workspace, target, destination, operation, context.fileReads);
          if (operation.type === "create") {
            applied.push(await createFile(target, operation, context.assertCurrentAuthorization));
          } else if (operation.type === "replace") {
            applied.push(await replaceText(target, operation, context.assertCurrentAuthorization));
          } else if (operation.type === "delete") {
            applied.push(await deleteFile(target, operation, context.assertCurrentAuthorization));
          } else {
            applied.push(await applyRawUpdate(target, destination, operation, context.assertCurrentAuthorization));
          }
          for (const each of grouped[index]!) touched.add(each.canonicalPath);
          await updatePatchReadState(workspace, target, destination, operation, context.fileReads);
        }

        const changed = applied.filter((operation) => operation.changed);
        const output = [
          `Applied ${changed.length}/${applied.length} operation(s).`,
          "",
          ...applied.map((operation) => `- ${operation.type} ${operation.path}: ${operation.detail}`),
        ].join("\n");

        return {
          title: `patched ${changed.length} file operation(s)`,
          output,
          structuredData: { operations: applied, changedCount: changed.length },
          metadata: {
            files: [...new Set(applied.map((operation) => operation.path))],
            operationCount: applied.length,
            changedCount: changed.length,
          },
        };
      }, { sessionId: context.sessionId, authorize: () => context.assertCurrentAuthorization?.() ?? Promise.resolve() });
    },
  };
}

/** Every path an operation touches, with its role (source, target, move destination). */
function patchWriteRequests(operation: ApplyPatchOperation): DirectWriteRequest[] {
  if (operation.type === "create") return [{ path: operation.path, role: operation.overwrite ? "overwrite" : "create" }];
  if (operation.type === "delete") return [{ path: operation.path, role: "delete" }];
  if (operation.type === "replace") return [{ path: operation.path, role: "update" }];
  return operation.movePath
    ? [{ path: operation.path, role: "move-source" }, { path: operation.movePath, role: "move-destination" }]
    : [{ path: operation.path, role: "update" }];
}

function parseOperation(raw: unknown, index: number): ValidationResult<ApplyPatchOperation> {
  if (!isRecord(raw)) return { ok: false, message: `operation ${index} must be an object` };
  if (raw.type !== "create" && raw.type !== "replace" && raw.type !== "delete") {
    return { ok: false, message: `operation ${index} type must be "create", "replace", or "delete"` };
  }
  if (typeof raw.path !== "string" || raw.path.trim().length === 0 || raw.path.includes("\0")) {
    return { ok: false, message: `operation ${index} path must be a non-empty string` };
  }

  if (raw.type === "create") {
    if (typeof raw.content !== "string") {
      return { ok: false, message: `operation ${index} content must be a string` };
    }
    if (raw.overwrite !== undefined && typeof raw.overwrite !== "boolean") {
      return { ok: false, message: `operation ${index} overwrite must be boolean` };
    }
    const operation: CreateFileOperation = {
      type: "create",
      path: raw.path,
      content: raw.content,
    };
    if (raw.overwrite !== undefined) operation.overwrite = raw.overwrite;
    return { ok: true, value: operation };
  }

  if (raw.type === "delete") {
    return { ok: true, value: { type: "delete", path: raw.path } };
  }

  if (typeof raw.oldText !== "string" || raw.oldText.length === 0) {
    return { ok: false, message: `operation ${index} oldText must be a non-empty string` };
  }
  if (typeof raw.newText !== "string") {
    return { ok: false, message: `operation ${index} newText must be a string` };
  }
  if (raw.replaceAll !== undefined && typeof raw.replaceAll !== "boolean") {
    return { ok: false, message: `operation ${index} replaceAll must be boolean` };
  }
  const operation: ReplaceTextOperation = {
    type: "replace",
    path: raw.path,
    oldText: raw.oldText,
    newText: raw.newText,
  };
  if (raw.replaceAll !== undefined) operation.replaceAll = raw.replaceAll;
  return { ok: true, value: operation };
}

function parsePatchText(patchText: string): ValidationResult<ApplyPatchOperation[]> {
  const lines = normalizeLineEndings(patchText).split("\n");
  if (lines[0] !== "*** Begin Patch") {
    return { ok: false, message: "patchText must start with *** Begin Patch" };
  }

  const operations: ApplyPatchOperation[] = [];
  let index = 1;
  while (index < lines.length) {
    const line = lines[index];
    if (line === "*** End Patch") break;

    if (line?.startsWith("*** Add File: ")) {
      const path = line.slice("*** Add File: ".length).trim();
      if (!isPatchPath(path)) return { ok: false, message: `add path must be a non-empty path: ${path}` };
      index++;
      const contents: string[] = [];
      while (index < lines.length && !isPatchBoundary(lines[index])) {
        const next = lines[index] ?? "";
        if (!next.startsWith("+")) return { ok: false, message: `add file line must start with +: ${path}` };
        contents.push(next.slice(1));
        index++;
      }
      operations.push({ type: "create", path, content: contents.join("\n"), overwrite: false });
      continue;
    }

    if (line?.startsWith("*** Delete File: ")) {
      const path = line.slice("*** Delete File: ".length).trim();
      if (!isPatchPath(path)) return { ok: false, message: `delete path must be a non-empty path: ${path}` };
      operations.push({ type: "delete", path });
      index++;
      continue;
    }

    if (line?.startsWith("*** Update File: ")) {
      const path = line.slice("*** Update File: ".length).trim();
      if (!isPatchPath(path)) return { ok: false, message: `update path must be a non-empty path: ${path}` };
      index++;

      let movePath: string | undefined;
      const moveLine = lines[index];
      if (moveLine?.startsWith("*** Move to: ")) {
        movePath = moveLine.slice("*** Move to: ".length).trim();
        if (!isPatchPath(movePath)) return { ok: false, message: `move path must be a non-empty path: ${movePath}` };
        index++;
      }

      const chunks: RawPatchChunk[] = [];
      let current: RawPatchChunk = { oldLines: [], newLines: [] };
      let hasChange = false;

      while (index < lines.length && !isPatchBoundary(lines[index])) {
        const next = lines[index] ?? "";
        if (next === "*** End of File" || next === "\\ No newline at end of file") {
          index++;
          continue;
        }
        if (next.startsWith("@@")) {
          pushChunk(chunks, current, hasChange);
          current = { oldLines: [], newLines: [] };
          hasChange = false;
          index++;
          continue;
        }

        const prefix = next[0];
        if (prefix !== " " && prefix !== "+" && prefix !== "-") {
          return { ok: false, message: `update line must start with space, +, -, or @@: ${path}` };
        }

        const text = next.slice(1);
        if (prefix !== "+") current.oldLines.push(text);
        if (prefix !== "-") current.newLines.push(text);
        if (prefix === "+" || prefix === "-") hasChange = true;
        index++;
      }

      pushChunk(chunks, current, hasChange);
      if (chunks.length === 0) return { ok: false, message: `update patch has no changed chunks: ${path}` };
      const operation: RawPatchUpdateOperation = { type: "raw_update", path, chunks };
      if (movePath) operation.movePath = movePath;
      operations.push(operation);
      continue;
    }

    return { ok: false, message: `unknown patch hunk: ${line ?? ""}` };
  }

  if (operations.length === 0) return { ok: false, message: "patchText contains no operations" };
  return { ok: true, value: operations };
}

/** Location is classified (workspace, outside, protected) at execution, not by syntax. */
function isPatchPath(path: string): boolean {
  return path.length > 0 && !path.includes("\0");
}

function pushChunk(chunks: RawPatchChunk[], chunk: RawPatchChunk, hasChange: boolean): void {
  if (!hasChange) return;
  chunks.push(chunk);
}

function isPatchBoundary(line: string | undefined): boolean {
  return (
    line === undefined ||
    line === "*** End Patch" ||
    line.startsWith("*** Add File: ") ||
    line.startsWith("*** Delete File: ") ||
    line.startsWith("*** Update File: ")
  );
}

async function createFile(
  target: PatchTarget,
  operation: CreateFileOperation,
  authorize?: () => Promise<void>,
): Promise<AppliedOperation> {
  const existing = await readTextIfExists(target.path);
  if (existing !== undefined && !operation.overwrite) {
    throw new Error(`Refusing to overwrite existing file: ${target.display}`);
  }

  await target.recheck();
  await authorize?.();
  await mkdir(dirname(target.path), { recursive: true });
  await writeFileTextIfUnchanged(target.path, operation.content, existing, authorize);

  return {
    type: operation.type,
    path: target.display,
    changed: existing !== operation.content,
    detail: existing === undefined ? "created" : "overwritten",
  };
}

async function assertPatchReadState(
  workspace: string,
  target: PatchTarget,
  destination: PatchTarget | undefined,
  operation: ApplyPatchOperation,
  fileReads: ChiliToolExecutionContext["fileReads"],
): Promise<void> {
  if (!fileReads) return;

  if (operation.type === "create") {
    const existing = await readTextIfExists(target.path);
    if (existing !== undefined) await fileReads.assertFresh(workspace, target.logicalPath);
    return;
  }

  if (operation.type === "replace") {
    await fileReads.assertObservedText(workspace, target.logicalPath, operation.oldText);
    return;
  }

  if (operation.type === "delete") {
    await fileReads.assertFresh(workspace, target.logicalPath);
    return;
  }

  for (const chunk of operation.chunks) {
    await fileReads.assertObservedText(workspace, target.logicalPath, chunk.oldLines.join("\n"));
  }
  if (destination && destination.path !== target.path) {
    const existingOutput = await readTextIfExists(destination.path);
    if (existingOutput !== undefined) await fileReads.assertFresh(workspace, destination.logicalPath);
  }
}

async function updatePatchReadState(
  workspace: string,
  target: PatchTarget,
  destination: PatchTarget | undefined,
  operation: ApplyPatchOperation,
  fileReads: ChiliToolExecutionContext["fileReads"],
): Promise<void> {
  if (!fileReads) return;

  if (operation.type === "delete") {
    await fileReads.forget(workspace, target.logicalPath);
    return;
  }

  const output = destination ?? target;
  const content = await readTextIfExists(output.path);
  if (content !== undefined) await fileReads.recordTextRead(workspace, output.logicalPath, content);
  if (destination && destination.path !== target.path) await fileReads.forget(workspace, target.logicalPath);
}

async function deleteFile(
  target: PatchTarget,
  operation: DeleteFileOperation,
  authorize?: () => Promise<void>,
): Promise<AppliedOperation> {
  await assertRegularFile(target);
  await target.recheck();
  await authorize?.();
  // Unlinking removes only this directory entry; other hard links keep their content.
  await rm(target.path);
  await recordOwnedFileVersion(target.path, null);
  return {
    type: operation.type,
    path: target.display,
    changed: true,
    detail: "deleted",
  };
}

async function replaceText(
  target: PatchTarget,
  operation: ReplaceTextOperation,
  authorize?: () => Promise<void>,
): Promise<AppliedOperation> {
  const current = await readFile(target.path, "utf8");
  const occurrences = countOccurrences(current, operation.oldText);
  if (occurrences === 0) {
    throw new Error(`Text to replace was not found in ${target.display}`);
  }
  if (!operation.replaceAll && occurrences !== 1) {
    throw new Error(`Text to replace occurs ${occurrences} times in ${target.display}; set replaceAll to replace every occurrence`);
  }

  const next = operation.replaceAll
    ? current.split(operation.oldText).join(operation.newText)
    : current.replace(operation.oldText, operation.newText);

  await target.recheck();
  await writeFileTextIfUnchanged(target.path, next, current, authorize);

  return {
    type: operation.type,
    path: target.display,
    changed: next !== current,
    detail: `replaced ${operation.replaceAll ? occurrences : 1} occurrence(s)`,
  };
}

async function applyRawUpdate(
  target: PatchTarget,
  destination: PatchTarget | undefined,
  operation: RawPatchUpdateOperation,
  authorize?: () => Promise<void>,
): Promise<AppliedOperation> {
  const source = await readFile(target.path, "utf8");
  const lineEnding = detectLineEnding(source);
  let next = normalizeLineEndings(source);

  for (const chunk of operation.chunks) {
    next = applyRawChunk(next, chunk, target.display);
  }

  const output = destination ?? target;
  await target.recheck();
  if (destination) await destination.recheck();
  await authorize?.();
  await mkdir(dirname(output.path), { recursive: true });
  const outputBefore = output.path === target.path ? source : await readTextIfExists(output.path);
  await assertFileTextUnchanged(target.path, source);
  await writeFileTextIfUnchanged(output.path, convertToLineEnding(next, lineEnding), outputBefore, authorize);
  if (destination && destination.path !== target.path) {
    await authorize?.();
    await rm(target.path);
    await recordOwnedFileVersion(target.path, null);
  }

  return {
    type: operation.type,
    path: output.display,
    changed: normalizeLineEndings(source) !== next || Boolean(destination),
    detail: `applied ${operation.chunks.length} chunk(s)`,
  };
}

async function assertRegularFile(target: PatchTarget): Promise<void> {
  const info = await lstat(target.path);
  if (!info.isFile()) throw new Error(`apply_patch only deletes regular files: ${target.display}`);
}

function applyRawChunk(content: string, chunk: RawPatchChunk, path: string): string {
  const oldText = chunk.oldLines.join("\n");
  const newText = chunk.newLines.join("\n");
  const candidates: Array<[string, string]> = oldText.length > 0 ? [[oldText, newText], [`${oldText}\n`, `${newText}\n`]] : [];

  for (const [find, replace] of candidates) {
    const occurrences = countOccurrences(content, find);
    if (occurrences === 1) {
      return content.replace(find, replace);
    }
    if (occurrences > 1) {
      throw new Error(`Patch chunk matches ${occurrences} locations in ${path}`);
    }
  }

  throw new Error(`Patch chunk did not match ${path}`);
}

async function readTextIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

function countOccurrences(text: string, search: string): number {
  return text.split(search).length - 1;
}

function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function detectLineEnding(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function convertToLineEnding(text: string, ending: "\n" | "\r\n"): string {
  if (ending === "\n") return text;
  return text.replaceAll("\n", "\r\n");
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

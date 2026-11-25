import { canonicalResourcePattern } from "../resource-policy.js";
import { planDirectWrites, recheckDirectWrite } from "../direct-write-targets.js";
import { writeFileTextIfUnchanged } from "../file-mutation.js";
import { withFileOperationLocks } from "../file-operation-lock.js";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ChiliToolDefinition, ValidationResult } from "../types.js";

export interface EditInput {
  filePath: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
  instruction?: string;
}

export function createEditTool(): ChiliToolDefinition<EditInput> {
  return {
    name: "edit",
    codeMode: true,
    outputSchema: {
      type: "object",
      required: ["path", "created", "occurrences"],
      properties: { path: { type: "string" }, created: { type: "boolean" }, occurrences: { type: "integer" } },
    },
    aliases: ["replace"],
    searchHint: "Replace exact literal text in a workspace file after reading it.",
    description: "Replace exact literal text in a workspace file. Paths outside the workspace or to protected metadata need an approved write.",
    risk: "write",
    resourcePolicy: "filesystem",
    isReadOnly: false,
    isConcurrencySafe: false,
    isDestructive: false,
    maxResultOutputBytes: 100_000,
    inputSchema: {
      type: "object",
      required: ["filePath", "oldString", "newString"],
      properties: {
        filePath: { type: "string" },
        oldString: { type: "string" },
        newString: { type: "string" },
        replaceAll: { type: "boolean" },
        instruction: { type: "string" },
      },
    },
    validate(input): ValidationResult<EditInput> {
      if (!isRecord(input)) return { ok: false, message: "expected an object" };

      const filePath = pickString(input, "filePath", "file_path", "path");
      const oldString = pickString(input, "oldString", "old_string", "oldText");
      const newString = pickString(input, "newString", "new_string", "newText");
      const replaceAll = pickBoolean(input, "replaceAll", "allow_multiple", "replace_all");
      const instruction = input.instruction;

      if (typeof filePath !== "string" || filePath.trim().length === 0) {
        return { ok: false, message: "filePath must be a non-empty string" };
      }
      if (typeof oldString !== "string") {
        return { ok: false, message: "oldString must be a string" };
      }
      if (typeof newString !== "string") {
        return { ok: false, message: "newString must be a string" };
      }
      if (oldString === newString) {
        return { ok: false, message: "oldString and newString must be different" };
      }
      if (replaceAll.invalid) {
        return { ok: false, message: "replaceAll must be a boolean" };
      }
      if (instruction !== undefined && typeof instruction !== "string") {
        return { ok: false, message: "instruction must be a string" };
      }

      const value: EditInput = {
        filePath,
        oldString,
        newString,
      };
      if (replaceAll.value !== undefined) value.replaceAll = replaceAll.value;
      if (instruction !== undefined) value.instruction = instruction;
      return { ok: true, value };
    },
    async prepareInput(input, context) {
      return { ...input, filePath: await canonicalResourcePattern(context.cwd, input.filePath, true, { allowOutsideWorkspace: true, allowMultiLink: true }) };
    },
    resources(input) {
      return {
        permission: "edit",
        patterns: [input.filePath],
        metadata: {
          filePath: input.filePath,
          replaceAll: input.replaceAll ?? false,
          instruction: input.instruction,
          oldPreview: preview(input.oldString),
          newPreview: preview(input.newString),
          writeTargets: [{ path: input.filePath, role: input.oldString === "" ? "overwrite" : "update" }],
        },
      };
    },
    async execute(input, context) {
      const workspace = context.cwd;
      const role = input.oldString === "" ? "overwrite" : "update";
      // Classify before waiting for locks; refused targets never acquire one.
      const [planned] = (await planDirectWrites(context, [{ path: input.filePath, role }])).targets;
      const target = planned!;
      return withFileOperationLocks([target.logicalPath], context.signal, async () => {
        // Read-state checks below explain content changes; identity is compared right before mutation.
        await recheckDirectWrite(context, target, { compareIdentity: false });
        const existing = await readTextIfExists(target.canonicalPath);

        if (input.oldString === "") {
          if (existing !== undefined) {
            await context.fileReads?.assertFresh(workspace, target.logicalPath);
          }
          await recheckDirectWrite(context, target);
          await context.assertCurrentAuthorization?.();
          await mkdir(dirname(target.canonicalPath), { recursive: true });
          await writeFileTextIfUnchanged(target.canonicalPath, input.newString, existing, context.assertCurrentAuthorization);
          await context.fileReads?.recordTextRead(workspace, target.logicalPath, input.newString);
          return {
            title: target.displayPath,
            output: existing === undefined ? "Created file successfully." : "Replaced file contents successfully.",
            structuredData: { path: target.displayPath, created: existing === undefined, occurrences: 1 },
            metadata: {
              filePath: target.displayPath,
              created: existing === undefined,
              occurrences: 1,
              classification: target.classification,
            },
          };
        }

        if (existing === undefined) {
          throw new Error(`File not found: ${target.displayPath}`);
        }
        await context.fileReads?.assertObservedText(workspace, target.logicalPath, input.oldString);

        const lineEnding = detectLineEnding(existing);
        const oldString = convertToLineEnding(normalizeLineEndings(input.oldString), lineEnding);
        const newString = convertToLineEnding(normalizeLineEndings(input.newString), lineEnding);
        const occurrences = countOccurrences(existing, oldString);

        if (occurrences === 0) {
          throw new Error(`Text to replace was not found in ${target.displayPath}`);
        }
        if (!input.replaceAll && occurrences !== 1) {
          throw new Error(`Text to replace occurs ${occurrences} times in ${target.displayPath}; set replaceAll to true`);
        }

        const next = input.replaceAll ? existing.split(oldString).join(newString) : existing.replace(oldString, newString);
        await recheckDirectWrite(context, target);
        await writeFileTextIfUnchanged(target.canonicalPath, next, existing, context.assertCurrentAuthorization);
        await context.fileReads?.recordTextRead(workspace, target.logicalPath, next);

        return {
          title: target.displayPath,
          output: `Edit applied successfully. Replaced ${input.replaceAll ? occurrences : 1} occurrence(s).`,
          structuredData: { path: target.displayPath, created: false, occurrences: input.replaceAll ? occurrences : 1 },
          metadata: {
            filePath: target.displayPath,
            occurrences: input.replaceAll ? occurrences : 1,
            classification: target.classification,
          },
        };
      }, { sessionId: context.sessionId, authorize: () => context.assertCurrentAuthorization?.() ?? Promise.resolve() });
    },
  };
}

async function readTextIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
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

function countOccurrences(text: string, search: string): number {
  return text.split(search).length - 1;
}

function pickString(record: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined) return value;
  }
  return undefined;
}

function pickBoolean(record: Record<string, unknown>, ...keys: string[]): { value?: boolean; invalid?: boolean } {
  for (const key of keys) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") return { invalid: true };
    return { value };
  }
  return {};
}

function preview(value: string): string {
  const normalized = normalizeLineEndings(value);
  if (normalized.length <= 300) return normalized;
  return `${normalized.slice(0, 300)}...`;
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

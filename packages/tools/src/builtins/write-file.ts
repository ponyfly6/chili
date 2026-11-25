import { canonicalResourcePattern } from "../resource-policy.js";
import { planDirectWrites, recheckDirectWrite } from "../direct-write-targets.js";
import { writeFileTextIfUnchanged } from "../file-mutation.js";
import { withFileOperationLocks } from "../file-operation-lock.js";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ChiliToolDefinition, ValidationResult } from "../types.js";

export interface WriteFileInput {
  filePath: string;
  content: string;
  instruction?: string;
}

export function createWriteFileTool(): ChiliToolDefinition<WriteFileInput> {
  return {
    name: "write",
    codeMode: true,
    outputSchema: {
      type: "object",
      required: ["path", "created", "bytes"],
      properties: { path: { type: "string" }, created: { type: "boolean" }, bytes: { type: "integer" } },
    },
    aliases: ["write_file"],
    searchHint: "Write full UTF-8 file contents; existing files must be read first.",
    description: "Write full UTF-8 text content to a workspace file. Paths outside the workspace or to protected metadata need an approved write.",
    risk: "write",
    resourcePolicy: "filesystem",
    isReadOnly: false,
    isConcurrencySafe: false,
    isDestructive: true,
    maxResultOutputBytes: 100_000,
    inputSchema: {
      type: "object",
      required: ["filePath", "content"],
      properties: {
        filePath: { type: "string" },
        content: { type: "string" },
        instruction: { type: "string" },
      },
    },
    validate(input): ValidationResult<WriteFileInput> {
      if (!isRecord(input)) return { ok: false, message: "expected an object" };
      const filePath = pickString(input, "filePath", "file_path", "path");
      const content = input.content;
      const instruction = input.instruction;

      if (typeof filePath !== "string" || filePath.trim().length === 0) {
        return { ok: false, message: "filePath must be a non-empty string" };
      }
      if (typeof content !== "string") {
        return { ok: false, message: "content must be a string" };
      }
      if (instruction !== undefined && typeof instruction !== "string") {
        return { ok: false, message: "instruction must be a string" };
      }

      const value: WriteFileInput = { filePath, content };
      if (instruction !== undefined) value.instruction = instruction;
      return { ok: true, value };
    },
    async prepareInput(input, context) {
      return { ...input, filePath: await canonicalResourcePattern(context.cwd, input.filePath, true, { allowOutsideWorkspace: true, allowMultiLink: true }) };
    },
    resources(input) {
      return {
        permission: "write",
        patterns: [input.filePath],
        metadata: {
          filePath: input.filePath,
          bytes: Buffer.byteLength(input.content, "utf8"),
          instruction: input.instruction,
          writeTargets: [{ path: input.filePath, role: "overwrite" }],
        },
      };
    },
    async execute(input, context) {
      const workspace = context.cwd;
      // Classify before waiting for locks; refused targets never acquire one.
      const [planned] = (await planDirectWrites(context, [{ path: input.filePath, role: "overwrite" }])).targets;
      const target = planned!;
      return withFileOperationLocks([target.logicalPath], context.signal, async () => {
        // Read-state checks below explain content changes; identity is compared right before mutation.
        await recheckDirectWrite(context, target, { compareIdentity: false });
        const existing = await readTextIfExists(target.canonicalPath);
        if (existing !== undefined) {
          await context.fileReads?.assertFresh(workspace, target.logicalPath);
        }

        // Re-resolve protection, identity and approval after reads, immediately before mutation.
        await recheckDirectWrite(context, target);
        await context.assertCurrentAuthorization?.();
        await mkdir(dirname(target.canonicalPath), { recursive: true });
        await writeFileTextIfUnchanged(target.canonicalPath, input.content, existing, context.assertCurrentAuthorization);
        await context.fileReads?.recordTextRead(workspace, target.logicalPath, input.content);

        return {
          title: target.displayPath,
          output: existing === undefined ? "Created file successfully." : "Wrote file successfully.",
          structuredData: { path: target.displayPath, created: existing === undefined, bytes: Buffer.byteLength(input.content, "utf8") },
          metadata: {
            filePath: target.displayPath,
            created: existing === undefined,
            bytes: Buffer.byteLength(input.content, "utf8"),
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

function pickString(record: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined) return value;
  }
  return undefined;
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

import { assertReadableFileResources } from "../file-resource-access.js";
import { withFileOperationLocks } from "../file-operation-lock.js";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { ChiliToolDefinition, ValidationResult } from "../types.js";
import { canonicalResourcePattern, isOutsideWorkspaceResource } from "../resource-policy.js";
import { resolveReadablePath } from "../workspace-path.js";

export interface ReadImageInput {
  filePath: string;
  maxBytes?: number;
}

const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MIME_BY_EXTENSION: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export function createReadImageTool(): ChiliToolDefinition<ReadImageInput> {
  return {
    name: "read_image",
    codeMode: false,
    outputSchema: {
      type: "object",
      description: "Image metadata. Image pixels are attached separately to the tool result, not embedded in this JSON value.",
      required: ["path", "bytes", "mimeType"],
      properties: { path: { type: "string" }, bytes: { type: "integer" }, mimeType: { type: "string" } },
    },
    aliases: ["view_image", "image_read"],
    searchHint: "Read an image file (workspace-relative, or an absolute path outside the workspace) and send it to vision-capable models. For text-only pasted-image prompts, prefer an OCR or image-understanding MCP tool that returns text.",
    description: "Read a PNG, JPEG, GIF, or WebP image (workspace-relative, or an absolute path the current user can read) and return it as an image block for vision-capable models.",
    risk: "read",
    resourcePolicy: "filesystem",
    isReadOnly: true,
    isConcurrencySafe: true,
    inputSchema: {
      type: "object",
      required: ["filePath"],
      properties: {
        filePath: { type: "string" },
        maxBytes: { type: "number" },
      },
    },
    validate(input): ValidationResult<ReadImageInput> {
      if (!isRecord(input)) return { ok: false, message: "expected an object" };
      const filePath = pickString(input, "filePath", "path", "file_path");
      const maxBytes = input.maxBytes;
      if (typeof filePath !== "string" || filePath.trim().length === 0) {
        return { ok: false, message: "filePath must be a non-empty string" };
      }
      if (maxBytes !== undefined && !isPositiveInteger(maxBytes)) {
        return { ok: false, message: "maxBytes must be a positive integer" };
      }
      const value: ReadImageInput = { filePath };
      if (maxBytes !== undefined) value.maxBytes = maxBytes;
      return { ok: true, value };
    },
    async prepareInput(input, context) {
      return { ...input, filePath: await canonicalResourcePattern(context.cwd, input.filePath, true, { allowOutsideWorkspace: true, allowMultiLink: true }) };
    },
    resources(input) {
      return {
        permission: "read",
        patterns: [input.filePath],
        metadata: { filePath: input.filePath, media: "image", outsideWorkspace: isOutsideWorkspaceResource(input.filePath) },
      };
    },
    async execute(input, context) {
      const workspace = context.cwd;
      const lockPath = (await resolveReadablePath(workspace, input.filePath)).absolutePath;
      return withFileOperationLocks([lockPath], context.signal, async () => {
        const target = await resolveReadablePath(workspace, input.filePath);

        const mimeType = mimeTypeForPath(target.absolutePath);
        if (!mimeType) {
          throw new Error(`read_image supports PNG, JPEG, GIF, and WebP images: ${input.filePath}`);
        }

        const info = await stat(target.absolutePath);
        if (!info.isFile()) throw new Error(`read_image only supports files: ${input.filePath}`);
        const maxBytes = input.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
        if (info.size > maxBytes) {
          throw new Error(`image is ${info.size} bytes, above the ${maxBytes} byte limit`);
        }

        await assertReadableFileResources(context, [target.absolutePath]);
        const buffer = await readFile(target.absolutePath);
        await assertReadableFileResources(context, [target.absolutePath]);
        const data = buffer.toString("base64");
        return {
          title: target.displayPath,
          output: [
            `Image read: ${target.displayPath}`,
            `MIME type: ${mimeType}`,
            `Bytes: ${buffer.byteLength}`,
            "The visual image content is attached to this tool result as an image block. Inspect that image block directly; do not treat this as metadata-only output.",
          ].join("\n"),
          content: [{ type: "image", data, mimeType }],
          structuredData: { path: target.displayPath, bytes: buffer.byteLength, mimeType },
          metadata: {
            path: target.displayPath,
            bytes: buffer.byteLength,
            mimeType,
            outsideWorkspace: target.outsideWorkspace,
          },
        };
      });
    },
  };
}

function mimeTypeForPath(path: string): string | undefined {
  return MIME_BY_EXTENSION[extname(path).toLowerCase()];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function pickString(record: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined) return value;
  }
  return undefined;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

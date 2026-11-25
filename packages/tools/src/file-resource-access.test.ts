import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SessionId, TurnId } from "@chili/protocol";
import { createGlobTool } from "./builtins/glob.js";
import { createGrepTool } from "./builtins/grep.js";
import { createReadImageTool } from "./builtins/read-image.js";
import { createReadFileTool } from "./builtins/read-file.js";
import { ToolExecutor } from "./executor.js";
import { FileReadStateStore } from "./file-read-state.js";
import { assertReadableFileResources } from "./file-resource-access.js";
import { isNetworkPath, isUncPath } from "./network-path.js";
import { InMemoryToolRegistry } from "./registry.js";
import type { ChiliToolExecutionContext, ToolReviewRequest } from "./types.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lwOKGAAAAABJRU5ErkJggg==", "base64");

async function layout() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-whole-disk-read-")));
  roots.push(root);
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  await mkdir(workspace);
  await mkdir(join(home, ".aws"), { recursive: true });
  // Freshly generated fake credential; never a real secret.
  const fakeKey = `AKIAFAKE${randomBytes(6).toString("hex").toUpperCase()}`;
  await writeFile(join(home, ".aws", "credentials"), `[default]\naws_access_key_id = ${fakeKey}\n`, "utf8");
  await writeFile(join(home, "notes.txt"), "outside notes\n", "utf8");
  await writeFile(join(home, "pixel.png"), PNG);
  await writeFile(join(workspace, "inside.txt"), "inside\n", "utf8");
  return { root, workspace, home, fakeKey, credentials: join(home, ".aws", "credentials") };
}

function executor(reviews: ToolReviewRequest[]): ToolExecutor {
  const registry = new InMemoryToolRegistry();
  for (const tool of [createReadFileTool(), createReadImageTool(), createGlobTool(), createGrepTool()]) registry.register(tool);
  return new ToolExecutor({
    registry,
    events: { publish: async () => {} },
    gate: { review: async (request) => { reviews.push(request); return { decision: "allow" }; } },
  });
}

function call(toolName: string, input: unknown, cwd: string) {
  return { sessionId: "session_read" as SessionId, turnId: "turn_read" as TurnId, toolName, input, cwd };
}

function context(cwd: string, overrides: Partial<ChiliToolExecutionContext> = {}): ChiliToolExecutionContext {
  return {
    sessionId: "session_read" as never, turnId: "turn_read" as never, callId: "call_read" as never,
    outputArtifactId: "output_read" as never, cwd, signal: new AbortController().signal,
    fileReads: new FileReadStateStore(), registerPersistedOutput: async () => {}, metadata: async () => {}, streamOutput: async () => {},
    ...overrides,
  };
}

test("F1: read, read_image, glob and grep read outside files and fake credentials", async () => {
  const { workspace, home, fakeKey, credentials } = await layout();
  const reviews: ToolReviewRequest[] = [];
  const tools = executor(reviews);

  const absolute = await tools.execute(call("read", { filePath: credentials }, workspace));
  expect(absolute).toMatchObject({ status: "completed", result: { output: `[default]\naws_access_key_id = ${fakeKey}\n`, metadata: { path: credentials, outsideWorkspace: true } } });
  const relative = await tools.execute(call("read", { filePath: "../home/notes.txt" }, workspace));
  expect(relative).toMatchObject({ status: "completed", result: { output: "outside notes\n", structuredData: { path: join(home, "notes.txt") } } });
  const inside = await tools.execute(call("read", { filePath: "inside.txt" }, workspace));
  expect(inside).toMatchObject({ status: "completed", result: { metadata: { path: "inside.txt", outsideWorkspace: false } } });

  const image = await tools.execute(call("read_image", { filePath: join(home, "pixel.png") }, workspace));
  expect(image).toMatchObject({ status: "completed", result: { metadata: { path: join(home, "pixel.png"), mimeType: "image/png", outsideWorkspace: true } } });

  const glob = await tools.execute(call("glob", { pattern: "**/*", path: home }, workspace));
  expect(glob).toMatchObject({ status: "completed" });
  if (glob.status === "completed") {
    expect((glob.result.structuredData as { paths: string[] }).paths).toEqual([credentials, join(home, "notes.txt"), join(home, "pixel.png")].sort());
  }

  // Hidden directories are skipped by a directory search (unchanged rg default); a named file is searched.
  const grep = await tools.execute(call("grep", { pattern: fakeKey, paths: [credentials] }, workspace));
  expect(grep).toMatchObject({ status: "completed", result: { metadata: { outsideWorkspace: true } } });
  if (grep.status === "completed") expect(grep.result.output).toBe(`${credentials}:2:aws_access_key_id = ${fakeKey}`);
  const grepDirectory = await tools.execute(call("grep", { pattern: "outside", path: home }, workspace));
  if (grepDirectory.status === "completed") expect(grepDirectory.result.output).toBe(`${join(home, "notes.txt")}:1:outside notes`);
  else throw grepDirectory.error;

  // The execution gate sees canonical absolute patterns and an explicit outside flag.
  const credentialReview = reviews.find((review) => review.toolName === "read" && review.resources?.patterns[0] === credentials);
  expect(credentialReview?.resources?.metadata).toMatchObject({ outsideWorkspace: true, outsidePaths: [credentials] });
  expect(reviews.find((review) => review.resources?.patterns[0] === "inside.txt")?.resources?.metadata).toMatchObject({ outsideWorkspace: false });
});

test("F1: explicit read denials still hide and refuse outside files", async () => {
  const { workspace, home, fakeKey, credentials } = await layout();
  const denied = context(workspace, { currentResourceDenials: async () => ({ readPaths: [join(home, ".aws")], writePaths: [] }) });

  await expect(createReadFileTool().execute({ filePath: credentials }, denied)).rejects.toThrow("no results were returned");
  const glob = await createGlobTool().execute({ pattern: "**/*", path: home }, denied);
  expect(glob.structuredData).toEqual({ paths: [join(home, "notes.txt"), join(home, "pixel.png")], truncated: false });
  const grep = await createGrepTool().execute({ pattern: "aws_access_key_id|outside", paths: [home, credentials] }, denied);
  expect(grep.output).toBe(`${join(home, "notes.txt")}:1:outside notes`);
  expect(JSON.stringify([glob, grep])).not.toContain(fakeKey);
  await expect(createReadImageTool().execute({ filePath: join(home, "pixel.png") }, {
    ...denied, currentResourceDenials: async () => ({ readPaths: [join(home, "pixel.png")], writePaths: [] }),
  })).rejects.toThrow("no results were returned");
});

test("F1: a delegated read bound limits a child agent's whole-disk reads", async () => {
  const { workspace, home, credentials } = await layout();
  const bounded = context(workspace, { executionPolicy: { read: ["."] } });
  expect((await createReadFileTool().execute({ filePath: "inside.txt" }, bounded)).output).toBe("inside\n");
  await expect(createReadFileTool().execute({ filePath: credentials }, bounded)).rejects.toThrow("outside the delegated read scope");
  expect((await createGlobTool().execute({ pattern: "**/*", path: home }, bounded)).structuredData).toEqual({ paths: [], truncated: false });

  const caller = context(workspace, { callerToolPolicy: { read: [home] } });
  expect((await createReadFileTool().execute({ filePath: credentials }, caller)).output).toContain("aws_access_key_id");
  await expect(createReadFileTool().execute({ filePath: "inside.txt" }, caller)).rejects.toThrow("outside the delegated read scope");
  // Both bounds apply at once (intersection), and an explicit empty bound grants no reads.
  await expect(createReadFileTool().execute({ filePath: credentials }, context(workspace, { executionPolicy: { read: ["."] }, callerToolPolicy: { read: [home] } })))
    .rejects.toThrow("outside the delegated read scope");
  await expect(createReadFileTool().execute({ filePath: "inside.txt" }, context(workspace, { executionPolicy: { read: [] } })))
    .rejects.toThrow("outside the delegated read scope");
});

test("read refuses devices and directories instead of streaming them", async () => {
  const { workspace, home } = await layout();
  await expect(createReadFileTool().execute({ filePath: "/dev/zero", offset: 1 }, context(workspace))).rejects.toThrow("regular files");
  await expect(createReadFileTool().execute({ filePath: home }, context(workspace))).rejects.toThrow("regular files");
});

test("network mounts and UNC paths are marked separately", async () => {
  expect(isUncPath("\\\\server\\share\\file.txt", "win32")).toBe(true);
  expect(isUncPath("//server/share/file.txt", "win32")).toBe(true);
  expect(isUncPath("\\\\?\\UNC\\server\\share", "win32")).toBe(true);
  expect(isUncPath("C:\\Users\\me", "win32")).toBe(false);
  expect(isUncPath("//etc/passwd", "linux")).toBe(false);
  expect(await isNetworkPath(tmpdir())).toBe(false);
  // Only the kernel mount table is consulted; the network path itself is never touched.
  const mount = await networkMount();
  if (mount) expect(await isNetworkPath(join(mount, "any", "file.txt"))).toBe(true);
});

async function networkMount(): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  const { stdout } = await promisify(execFile)("/sbin/mount", []);
  const line = stdout.split("\n").find((entry) => / \((?:nfs|smbfs|afpfs|webdav)[,)]/.test(entry));
  return line ? / on (\/.*) \(/.exec(line)?.[1] : undefined;
}

test("multi-link files stay readable under whole-disk reads and are refused only under a path-based read limit", async () => {
  const { workspace, home } = await layout();
  // Package managers (pnpm, Bun on Linux) hard-link store files into node_modules.
  const store = join(home, "store-file.js");
  await writeFile(store, "export const fromStore = 1;\n", "utf8");
  await mkdir(join(workspace, "node_modules"));
  const linked = join(workspace, "node_modules", "dep.js");
  await link(store, linked);
  const reviews: ToolReviewRequest[] = [];
  const read = await executor(reviews).execute(call("read", { filePath: "node_modules/dep.js" }, workspace));
  expect(read).toMatchObject({ status: "completed", result: { output: "export const fromStore = 1;\n" } });

  // An explicit read denial names one path; the other name of the same file must not bypass it.
  const denied = context(workspace, { currentResourceDenials: async () => ({ readPaths: [store], writePaths: [] }) });
  await expect(assertReadableFileResources(denied, [linked])).rejects.toThrow(/multi-link/);
  const unrestricted = context(workspace);
  await expect(assertReadableFileResources(unrestricted, [linked])).resolves.toBeUndefined();
});

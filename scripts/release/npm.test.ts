import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
interface Asset { url: string; sha256: string; binarySha256: string; helperSha256?: string }
const { selectAsset, unpack, installArchive } = require("../../npm/usechili/runtime.cjs") as {
  selectAsset: (manifest: { assets: Record<string, { url: string }> }, platform: string, arch: string) => { url: string };
  unpack: (archive: Buffer, checksum: string, entry?: string) => Buffer;
  installArchive: (directory: string, manifest: { version: string }, asset: Asset, archive: Buffer, platform: string) => Promise<string>;
};
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** A gzip'd tar with several regular files, like a real release archive. */
function multiArchive(files: Record<string, string>) {
  const blocks: Buffer[] = [];
  for (const [name, data] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    header.write(name);
    header.write("0000755", 100);
    header.write(Buffer.byteLength(data).toString(8).padStart(11, "0"), 124);
    header.write("0", 156);
    const body = Buffer.alloc(Math.ceil(Buffer.byteLength(data) / 512) * 512);
    body.write(data);
    blocks.push(header, body);
  }
  const compressed = gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
  return { compressed, checksum: sha256(compressed) };
}

const fakeCli = '#!/bin/sh\necho "chili 0.1.0"\n';
const fakeHelper = '#!/bin/sh\necho "chili-linux-sandbox 0.1.0"\n';
function archive(name: string, type = "0", data = "binary") {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write(data.length.toString(8).padStart(11, "0"), 124);
  header.write(type, 156);
  const compressed = gzipSync(Buffer.concat([header, Buffer.from(data), Buffer.alloc(1024)]));
  return { compressed, checksum: createHash("sha256").update(compressed).digest("hex") };
}

test("npm installer selects only explicitly supported platforms", () => {
  const manifest = { assets: { "darwin-arm64": { url: "https://example.com/chili" } } };
  expect(selectAsset(manifest, "darwin", "arm64").url).toBe("https://example.com/chili");
  expect(() => selectAsset(manifest, "win32", "x64")).toThrow("No Chili binary");
  expect(() => selectAsset(manifest, "darwin", "x64")).toThrow("No Chili binary");
});

test("npm installer rejects corrupt downloads, traversal paths, and symlinks", () => {
  const valid = archive("chili");
  expect(unpack(valid.compressed, valid.checksum).toString()).toBe("binary");
  expect(() => unpack(valid.compressed, "0".repeat(64))).toThrow("checksum");
  const traversal = archive("../../chili");
  expect(() => unpack(traversal.compressed, traversal.checksum)).toThrow("missing");
  const symlink = archive("chili", "2");
  expect(() => unpack(symlink.compressed, symlink.checksum)).toThrow("regular executable");
});

test("npm installer places the verified Linux sandbox helper beside the CLI", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chili-npm-install-"));
  try {
    const release = multiArchive({ chili: fakeCli, "chili-linux-sandbox": fakeHelper, LICENSE: "Apache-2.0" });
    const asset = { url: "https://example.com/x.tar.gz", sha256: release.checksum, binarySha256: sha256(fakeCli), helperSha256: sha256(fakeHelper) };
    expect(unpack(release.compressed, release.checksum, "chili-linux-sandbox").toString()).toBe(fakeHelper);
    const cli = await installArchive(directory, { version: "0.1.0" }, asset, release.compressed, "linux");
    expect(cli).toBe(join(directory, "bin/chili-native"));
    // The CLI resolves the helper next to its own executable.
    const helper = join(directory, "bin/chili-linux-sandbox");
    expect(await readFile(helper, "utf8")).toBe(fakeHelper);
    expect((await stat(helper)).mode & 0o777).toBe(0o755);
    expect((await stat(cli)).mode & 0o777).toBe(0o755);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("npm installer refuses a Linux release without, or with a tampered, sandbox helper", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chili-npm-install-"));
  try {
    const withoutHelper = multiArchive({ chili: fakeCli });
    const base = { url: "https://example.com/x.tar.gz", sha256: withoutHelper.checksum, binarySha256: sha256(fakeCli) };
    await expect(installArchive(directory, { version: "0.1.0" }, base, withoutHelper.compressed, "linux")).rejects.toThrow("no Linux sandbox helper");
    await expect(installArchive(directory, { version: "0.1.0" }, { ...base, helperSha256: "a".repeat(64) }, withoutHelper.compressed, "linux")).rejects.toThrow("missing chili-linux-sandbox");
    const tampered = multiArchive({ chili: fakeCli, "chili-linux-sandbox": "#!/bin/sh\necho evil\n" });
    await expect(installArchive(directory, { version: "0.1.0" }, { ...base, sha256: tampered.checksum, helperSha256: sha256(fakeHelper) }, tampered.compressed, "linux"))
      .rejects.toThrow("helper checksum mismatch");
    await expect(stat(join(directory, "bin/chili-native"))).rejects.toThrow();
    // macOS installs only the CLI.
    await installArchive(directory, { version: "0.1.0" }, base, withoutHelper.compressed, "darwin");
    expect((await stat(join(directory, "bin/chili-native"))).isFile()).toBe(true);
    await expect(stat(join(directory, "bin/chili-linux-sandbox"))).rejects.toThrow();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("npm publish verification requires the helper checksum for Linux targets", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chili-npm-verify-"));
  try {
    const source = resolve(import.meta.dirname, "../../npm/usechili");
    await copyFile(join(source, "verify.cjs"), join(directory, "verify.cjs"));
    await writeFile(join(directory, "package.json"), JSON.stringify({ version: "0.1.0" }));
    const hex = "b".repeat(64);
    const assets = Object.fromEntries(["darwin-arm64", "linux-arm64", "linux-x64"].map((target) => [target, {
      url: `https://github.com/ponyfly6/chili/releases/download/v0.1.0/chili-0.1.0-${target}.tar.gz`, sha256: hex, binarySha256: hex,
      ...(target.startsWith("linux-") ? { helperSha256: hex } : {}),
    }]));
    const verify = async (manifest: unknown) => {
      await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
      // The current runtime runs the CommonJS file too, so the test does not need Node installed.
      const child = Bun.spawn([process.execPath, join(directory, "verify.cjs")], { stdout: "ignore", stderr: "pipe" });
      return { code: await child.exited, error: await new Response(child.stderr).text() };
    };
    expect((await verify({ version: "0.1.0", assets })).code).toBe(0);
    const { helperSha256: _dropped, ...linuxWithoutHelper } = assets["linux-x64"]!;
    const missing = await verify({ version: "0.1.0", assets: { ...assets, "linux-x64": linuxWithoutHelper } });
    expect(missing.code).not.toBe(0);
    expect(missing.error).toContain("lacks the Linux sandbox helper checksum");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

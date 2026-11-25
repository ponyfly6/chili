"use strict";
const { createHash } = require("node:crypto");
const { mkdir, writeFile, rename, rm, readFile } = require("node:fs/promises");
const { gunzipSync } = require("node:zlib");
const { resolve } = require("node:path");
const { execFileSync } = require("node:child_process");

function selectAsset(manifest, platform = process.platform, arch = process.arch) {
  const target = `${platform}-${arch}`;
  const asset = manifest.assets[target];
  if (!asset) throw new Error(`No Chili binary for ${target}. Supported: ${Object.keys(manifest.assets).join(", ")}.`);
  return asset;
}

// Linux releases carry the static sandbox helper beside the CLI; the CLI looks
// for it next to its own executable (bin/chili-native -> bin/chili-linux-sandbox).
const LINUX_HELPER = "chili-linux-sandbox";

function unpack(buffer, expectedHash, entry = "chili") {
  const actual = createHash("sha256").update(buffer).digest("hex");
  if (!/^[a-f0-9]{64}$/.test(expectedHash) || actual !== expectedHash) throw new Error("Chili download checksum mismatch.");
  const tar = gunzipSync(buffer, { maxOutputLength: 512 * 1024 * 1024 });
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString().replace(/\0.*$/, "");
    const sizeText = header.subarray(124, 136).toString().replace(/\0.*$/, "").trim();
    if (!name) break;
    if (!/^[0-7]+$/.test(sizeText)) throw new Error("Invalid Chili archive entry.");
    const size = Number.parseInt(sizeText, 8);
    const start = offset + 512;
    if (start + size > tar.length) throw new Error("Truncated Chili archive.");
    if (name === entry || name === `./${entry}`) {
      if (![0, 48].includes(header[156]) || size === 0) throw new Error(`Chili archive entry ${entry} must be a regular executable file.`);
      return tar.subarray(start, start + size);
    }
    offset = start + Math.ceil(size / 512) * 512;
  }
  throw new Error(entry === "chili" ? "Chili executable missing from archive." : `Chili archive is missing ${entry}.`);
}

/** Write `data` as an executable, check it runs, then atomically rename it into place. */
async function placeExecutable(destination, data, check) {
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, data, { mode: 0o755, flag: "wx" });
    check(execFileSync(temporary, ["--version"], { encoding: "utf8", timeout: 15_000 }).trim());
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function download(url, remaining = 5) {
  if (new URL(url).protocol !== "https:") throw new Error("Chili downloads require HTTPS.");
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(600_000) });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || remaining === 0) throw new Error("Too many Chili download redirects.");
    return download(new URL(location, url).href, remaining - 1);
  }
  if (!response.ok) throw new Error(`Chili download failed (${response.status}). Retry with npm rebuild usechili.`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 256 * 1024 * 1024) throw new Error("Chili download exceeds the maximum release size.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Install from an already downloaded archive (verified against the pinned manifest). */
async function installArchive(directory, manifest, asset, archive, platform = process.platform) {
  const binary = unpack(archive, asset.sha256);
  if (sha256(binary) !== asset.binarySha256) throw new Error("Chili executable checksum mismatch.");
  await mkdir(resolve(directory, "bin"), { recursive: true });
  if (platform === "linux") {
    // Without it the restricted permission modes cannot run shell commands on Linux.
    if (!/^[a-f0-9]{64}$/.test(asset.helperSha256 || "")) throw new Error("This Chili release has no Linux sandbox helper.");
    const helper = unpack(archive, asset.sha256, LINUX_HELPER);
    if (sha256(helper) !== asset.helperSha256) throw new Error("Chili sandbox helper checksum mismatch.");
    await placeExecutable(resolve(directory, "bin", LINUX_HELPER), helper, (output) => {
      if (!output.startsWith(`${LINUX_HELPER} `)) throw new Error("The Chili sandbox helper cannot run on this machine.");
    });
  }
  const destination = resolve(directory, "bin/chili-native");
  await placeExecutable(destination, binary, (output) => {
    if (output !== `chili ${manifest.version}`) throw new Error("Chili release version mismatch.");
  });
  return destination;
}

async function install(directory = __dirname) {
  const manifest = JSON.parse(await readFile(resolve(directory, "manifest.json"), "utf8"));
  const asset = selectAsset(manifest);
  return installArchive(directory, manifest, asset, await download(asset.url));
}

module.exports = { selectAsset, unpack, download, install, installArchive, LINUX_HELPER };

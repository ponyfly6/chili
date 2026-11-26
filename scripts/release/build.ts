import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assetName, checked, releaseDirectory, repository, root, tag, targets, version } from "./config.js";
import { archiveEntries, buildLinuxHelper, isLinuxReleaseTarget, LINUX_HELPER_NAME } from "./linux-helper.js";

const selected = process.argv.slice(2);
if (selected.some((target) => !targets.includes(target as typeof targets[number]))) {
  throw new Error(`Supported release targets: ${targets.join(", ")}`);
}
const builds = selected.length ? selected : [...targets];
await mkdir(releaseDirectory, { recursive: true });
for (const target of builds) {
  const directory = resolve(releaseDirectory, target);
  await mkdir(directory, { recursive: true });
  // First, so a missing musl toolchain fails the build before anything is packaged.
  if (isLinuxReleaseTarget(target)) await buildLinuxHelper(root, target, resolve(directory, LINUX_HELPER_NAME));
  const binary = resolve(directory, "chili");
  // x64 baseline supports CPUs without AVX2 with the pinned Bun 1.3 runtime.
  const bunTarget = target === "linux-x64" ? "bun-linux-x64-baseline" : `bun-${target}`;
  await checked([
    process.execPath, "build", "--compile", "--no-compile-autoload-dotenv", "--production", `--root=${root}`, `--target=${bunTarget}`,
    `--define=CHILI_CLI_VERSION=${JSON.stringify(version)}`, `--outfile=${binary}`,
    resolve(root, "apps/cli/src/index.ts"),
    resolve(root, "packages/tools/src/code-mode/worker.ts"),
    resolve(root, "packages/tools/src/input-schema-worker.ts"),
  ]);
  await chmod(binary, 0o755);
  await copyFile(resolve(root, "LICENSE"), resolve(directory, "LICENSE"));
  // The Linux helper sits beside `chili`, where the CLI looks for it (next to its executable).
  await checked(["tar", "-czf", resolve(releaseDirectory, assetName(target)), ...archiveEntries(target)], directory);
}

// Finalize only after every advertised target has been built. Never publish a partial manifest.
const assets: Record<string, { file: string; sha256: string; binarySha256: string; helperSha256?: string; url: string }> = {};
const sha256 = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
for (const target of targets) {
  const file = assetName(target);
  assets[target] = {
    file,
    sha256: await sha256(resolve(releaseDirectory, file)),
    binarySha256: await sha256(resolve(releaseDirectory, target, "chili")),
    ...(isLinuxReleaseTarget(target) ? { helperSha256: await sha256(resolve(releaseDirectory, target, LINUX_HELPER_NAME)) } : {}),
    url: `https://github.com/${repository}/releases/download/${tag}/${file}`,
  };
}
await writeFile(resolve(releaseDirectory, "manifest.json"), JSON.stringify({ version, tag, assets }, null, 2) + "\n");
await writeFile(resolve(releaseDirectory, "SHA256SUMS"), Object.values(assets).map(({ file, sha256 }) => `${sha256}  ${file}\n`).join(""));
await copyFile(resolve(root, "apps/web/public/install.sh"), resolve(releaseDirectory, "install.sh"));
console.log(`Release ${tag} built in ${releaseDirectory}`);

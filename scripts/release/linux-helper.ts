/**
 * The Linux sandbox helper that ships next to the CLI in every Linux release
 * archive (design §8.3, §10). It must be static (musl): its host-side stage
 * runs outside the sandbox, and a static binary has no dynamic loader that a
 * caller-controlled LD_* variable could steer. The CLI finds it next to its
 * own executable (`packages/tools/src/sandbox/linux/helper-trust.ts`).
 */
import { existsSync } from "node:fs";
import { chmod, copyFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { linuxHelperTriples } from "./config.js";

export const LINUX_HELPER_NAME = "chili-linux-sandbox";

export type LinuxReleaseTarget = keyof typeof linuxHelperTriples;

/** ELF `e_machine` of each target. */
const ELF_MACHINES: Record<LinuxReleaseTarget, number> = { "linux-x64": 62, "linux-arm64": 183 };

export function isLinuxReleaseTarget(target: string): target is LinuxReleaseTarget {
  return Object.hasOwn(linuxHelperTriples, target);
}

export function muslTriple(target: LinuxReleaseTarget): string {
  return linuxHelperTriples[target];
}

/** Files in a target's release archive, in archive order; the helper sits beside `chili`. */
export function archiveEntries(target: string): string[] {
  return isLinuxReleaseTarget(target) ? ["chili", LINUX_HELPER_NAME, "LICENSE"] : ["chili", "LICENSE"];
}

export interface ElfInfo {
  machine: number;
  /** No PT_INTERP program header: the kernel runs it without a dynamic loader. */
  static: boolean;
}

/** Minimal ELF64 little-endian header and program-header scan. */
export function elfInfo(bytes: Uint8Array): ElfInfo {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 64 || buffer.readUInt32BE(0) !== 0x7f454c46) throw new Error("not an ELF file");
  if (buffer[4] !== 2 || buffer[5] !== 1) throw new Error("only 64-bit little-endian ELF is supported");
  const machine = buffer.readUInt16LE(18);
  const phoff = Number(buffer.readBigUInt64LE(32));
  const phentsize = buffer.readUInt16LE(54);
  const phnum = buffer.readUInt16LE(56);
  if (phoff + phentsize * phnum > buffer.length || phentsize < 4) throw new Error("truncated ELF program headers");
  let interpreter = false;
  for (let index = 0; index < phnum; index += 1) {
    if (buffer.readUInt32LE(phoff + index * phentsize) === 3) interpreter = true; // PT_INTERP
  }
  return { machine, static: !interpreter };
}

/** Refuse anything but a static helper for exactly this target's CPU. */
export function assertStaticHelper(target: LinuxReleaseTarget, bytes: Uint8Array, where: string): void {
  const info = elfInfo(bytes);
  if (info.machine !== ELF_MACHINES[target]) throw new Error(`${where} is built for ELF machine ${info.machine}, not ${target}`);
  if (!info.static) throw new Error(`${where} is dynamically linked; Linux releases require the static musl build`);
}

export interface Toolchain {
  run(command: string[]): Promise<{ code: number; stdout: string }>;
  exists(path: string): boolean;
}

const systemToolchain: Toolchain = {
  async run(command) {
    try {
      const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      return { code: await child.exited, stdout: await new Response(child.stdout).text() };
    } catch {
      return { code: 127, stdout: "" };
    }
  },
  exists: existsSync,
};

/**
 * Check that the static musl helper can be built for `target`, or throw an
 * error that says exactly what to install. Never returns silently without one.
 */
export async function checkMuslToolchain(target: LinuxReleaseTarget, toolchain: Toolchain = systemToolchain): Promise<void> {
  const triple = muslTriple(target);
  const why = `Linux release archives bundle the static ${LINUX_HELPER_NAME} (built for ${triple})`;
  const cargo = await toolchain.run(["cargo", "--version"]);
  const version = await toolchain.run(["rustc", "-vV"]);
  if (cargo.code !== 0 || version.code !== 0) {
    throw new Error(`${why}, but Rust is not installed. Install it with rustup (https://rustup.rs), then: rustup target add ${triple}`);
  }
  const host = /^host: (\S+)$/m.exec(version.stdout)?.[1];
  const sysroot = (await toolchain.run(["rustc", "--print", "sysroot"])).stdout.trim();
  if (!host || !sysroot) throw new Error(`${why}, but rustc did not report its host and sysroot.`);
  if (!toolchain.exists(join(sysroot, "lib", "rustlib", triple, "lib"))) {
    throw new Error(`${why}, but the Rust standard library for ${triple} is missing. Run: rustup target add ${triple}`);
  }
  if (!toolchain.exists(join(sysroot, "lib", "rustlib", host, "bin", "rust-lld"))) {
    throw new Error(`${why}, but rust-lld (shipped with rustup toolchains) was not found in ${join(sysroot, "lib", "rustlib", host, "bin")}. Install Rust with rustup.`);
  }
}

/** Build the helper for `target` and place it, mode 0755, at `destination`. */
export async function buildLinuxHelper(root: string, target: LinuxReleaseTarget, destination: string): Promise<void> {
  await checkMuslToolchain(target);
  const triple = muslTriple(target);
  const crate = resolve(root, "native/linux-sandbox");
  const linkerVariable = `CARGO_TARGET_${triple.toUpperCase().replaceAll("-", "_")}_LINKER`;
  // rust-lld links the self-contained musl objects on any host, Linux or macOS.
  const child = Bun.spawn(["cargo", "build", "--release", "--locked", "--target", triple], {
    cwd: crate,
    env: { ...process.env, [linkerVariable]: "rust-lld" },
    stdin: "ignore", stdout: "inherit", stderr: "inherit",
  });
  if (await child.exited !== 0) throw new Error(`Building ${LINUX_HELPER_NAME} for ${triple} failed`);
  const output = resolve(crate, process.env.CARGO_TARGET_DIR ?? "target", triple, "release", LINUX_HELPER_NAME);
  assertStaticHelper(target, await readFile(output), output);
  await copyFile(output, destination);
  await chmod(destination, 0o755);
}

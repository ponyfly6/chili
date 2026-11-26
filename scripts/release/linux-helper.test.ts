import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { linuxHelperCandidates } from "../../packages/tools/src/sandbox/linux/helper-trust.js";
import { linuxHelperTriples, targets } from "./config.js";
import { archiveEntries, assertStaticHelper, checkMuslToolchain, elfInfo, isLinuxReleaseTarget, LINUX_HELPER_NAME, muslTriple, type Toolchain } from "./linux-helper.js";

/** A minimal ELF64 LE header with the given machine and program-header types. */
function elf(machine: number, programTypes: number[]): Buffer {
  const phoff = 64;
  const phentsize = 56;
  const buffer = Buffer.alloc(phoff + phentsize * programTypes.length);
  buffer.writeUInt32BE(0x7f454c46, 0);
  buffer[4] = 2; // ELFCLASS64
  buffer[5] = 1; // little endian
  buffer.writeUInt16LE(2, 16); // ET_EXEC
  buffer.writeUInt16LE(machine, 18);
  buffer.writeBigUInt64LE(BigInt(phoff), 32);
  buffer.writeUInt16LE(phentsize, 54);
  buffer.writeUInt16LE(programTypes.length, 56);
  programTypes.forEach((type, index) => buffer.writeUInt32LE(type, phoff + index * phentsize));
  return buffer;
}

describe("Linux release helper", () => {
  test("every Linux release target in config bundles a helper built for musl", () => {
    for (const target of targets.filter((name) => name.startsWith("linux-"))) {
      expect(isLinuxReleaseTarget(target)).toBe(true);
      expect(muslTriple(target as keyof typeof linuxHelperTriples)).toMatch(/-unknown-linux-musl$/);
    }
    expect(isLinuxReleaseTarget("darwin-arm64")).toBe(false);
  });

  test("Linux archives place the helper beside chili, where the CLI looks first", () => {
    expect(archiveEntries("linux-x64")).toEqual(["chili", LINUX_HELPER_NAME, "LICENSE"]);
    expect(archiveEntries("darwin-arm64")).toEqual(["chili", "LICENSE"]);
    // helper-trust.ts searches next to the running executable before anything else.
    const [first] = linuxHelperCandidates({});
    expect(first?.endsWith(`/${LINUX_HELPER_NAME}`)).toBe(true);
    expect(first).toContain(process.execPath.slice(0, process.execPath.lastIndexOf("/")));
  });

  test("only a static ELF for the right CPU is accepted", () => {
    const PT_LOAD = 1;
    const PT_INTERP = 3;
    expect(elfInfo(elf(62, [PT_LOAD]))).toEqual({ machine: 62, static: true });
    expect(elfInfo(elf(183, [PT_LOAD, PT_INTERP]))).toEqual({ machine: 183, static: false });
    expect(() => assertStaticHelper("linux-x64", elf(62, [PT_LOAD]), "helper")).not.toThrow();
    expect(() => assertStaticHelper("linux-x64", elf(62, [PT_INTERP, PT_LOAD]), "helper")).toThrow("dynamically linked");
    expect(() => assertStaticHelper("linux-arm64", elf(62, [PT_LOAD]), "helper")).toThrow("not linux-arm64");
    expect(() => elfInfo(Buffer.from("#!/bin/sh\n"))).toThrow("not an ELF");
  });

  test("a missing Rust toolchain, musl target or rust-lld is a clear error, never a silent skip", async () => {
    const toolchain = (options: { rust?: boolean; target?: boolean; lld?: boolean }): Toolchain => ({
      async run(command) {
        if (options.rust === false) return { code: 127, stdout: "" };
        if (command[0] === "rustc" && command[1] === "-vV") return { code: 0, stdout: "rustc 1.90.0\nhost: aarch64-apple-darwin\n" };
        if (command[0] === "rustc") return { code: 0, stdout: "/sysroot\n" };
        return { code: 0, stdout: "cargo 1.90.0\n" };
      },
      exists(path) {
        if (path.includes("x86_64-unknown-linux-musl")) return options.target !== false;
        if (path.endsWith("rust-lld")) return options.lld !== false;
        return false;
      },
    });
    await expect(checkMuslToolchain("linux-x64", toolchain({ rust: false }))).rejects.toThrow("Rust is not installed");
    await expect(checkMuslToolchain("linux-x64", toolchain({ target: false }))).rejects.toThrow("rustup target add x86_64-unknown-linux-musl");
    await expect(checkMuslToolchain("linux-x64", toolchain({ lld: false }))).rejects.toThrow("rust-lld");
    await expect(checkMuslToolchain("linux-x64", toolchain({}))).resolves.toBeUndefined();
  });

  test("the release build bundles the helper for Linux targets before packaging", () => {
    const build = readFileSync(new URL("./build.ts", import.meta.url), "utf8");
    expect(build).toContain("buildLinuxHelper(root, target");
    expect(build).toContain("archiveEntries(target)");
    expect(build).toContain("helperSha256");
  });
});

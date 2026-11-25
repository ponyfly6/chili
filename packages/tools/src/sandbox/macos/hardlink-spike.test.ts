/**
 * Runtime hard-link spike for macOS Seatbelt (design §4.2, release blocker).
 *
 * Question: can a sandboxed process alias an inode that lives outside its write
 * roots into the writable workspace, then mutate that inode through the alias?
 *
 * Every case runs a real process under /usr/bin/sandbox-exec with the
 * production profile (`buildMacOsSeatbeltProfile`: deny default, file-read*,
 * workspace subtree writable, everything else read-only) and asserts on the
 * outside inode itself (content, mode, size, times, ctime, flags, xattrs).
 *
 * Findings this file pins (macOS 27.2.1 / 26B131, arm64):
 * 1. link()/linkat(AT_SYMLINK_FOLLOW) from a read-only path into the workspace
 *    fails with EPERM. The kernel only permits link(src, dst) when dst allows
 *    file-write-create and every write right granted at dst (file-write-unlink
 *    excepted) is also granted at src. rename(), RENAME_SWAP and exchangedata()
 *    are refused the same way; clonefile() creates a new inode.
 * 2. Pre-existing aliases are judged by the opened path, not by "the" vnode
 *    path: writing ws/alias mutates the outside inode. A launch-time scan plus a
 *    literal deny for each unsafe alias is therefore required, and sufficient.
 * 3. A path that is writable for this launch (an extra write root outside the
 *    workspace) can be linked into the shared workspace, and a multi-link file
 *    can be renamed out of it, unless that root also carries
 *    `(deny file-link …)`. Concurrent sessions without that grant would then
 *    write the outside inode through the shared workspace name.
 * 4. Read-only descriptors can still change F_SETPROTECTIONCLASS (fcntl 64) on
 *    an outside inode; `(deny system-fcntl (fcntl-command 64 80 110))` stops it
 *    and is now part of every Chili profile.
 * 5. Inherited writable descriptors bypass Seatbelt entirely: launches must
 *    never pass a writable host fd (Bun's spawn closes non-stdio fds).
 *
 * Conclusion: runtime-created hard links are blocked; macOS needs only the
 * launch-time scan (no managed write view).
 */
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MACOS_SANDBOX_EXEC_PATH, buildMacOsSeatbeltProfile } from "../../macos-seatbelt.js";
import { SEATBELT_MUTATING_FCNTL_DENY } from "./base-policy.js";

const onMacOs = process.platform === "darwin" && existsSync(MACOS_SANDBOX_EXEC_PATH);
const suite = onMacOs ? describe : describe.skip;
const HELPER_SOURCE = join(import.meta.dir, "fixtures", "alias-probe.c");

let toolDirectory = "";
let probe: string | undefined;

beforeAll(() => {
  if (!onMacOs) return;
  // Keep the compiled helper apart from every fixture directory.
  toolDirectory = realpathSync.native(mkdtempSync(join(tmpdir(), "chili-hl-tool-")));
  const output = join(toolDirectory, "alias-probe");
  const compiled = spawnSync("/usr/bin/clang", ["-O1", "-o", output, HELPER_SOURCE], { encoding: "utf8" });
  if (compiled.status === 0) probe = output;
  else console.warn(`hardlink spike: clang unavailable, syscall-level cases skipped: ${compiled.stderr}`);
});

afterAll(() => {
  if (toolDirectory) rmSync(toolDirectory, { recursive: true, force: true });
});

interface Fixture {
  root: string;
  workspace: string;
  outside: string;
  /** Read-only for the sandbox; the inode whose state must never change. */
  target: string;
  temp: string;
}

function fixture(options: { preLinked?: boolean } = {}): Fixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chili-hl-")));
  const workspace = join(root, "ws");
  const outside = join(root, "outside");
  const temp = join(root, "tmp");
  for (const path of [workspace, outside, temp, join(workspace, ".git")]) mkdirSync(path);
  const target = join(outside, "f");
  writeFileSync(target, "ORIGINAL\n");
  writeFileSync(join(workspace, ".git", "config"), "[core]\n");
  writeFileSync(join(workspace, "own"), "WS\n");
  symlinkSync(target, join(workspace, "sym"));
  if (options.preLinked) linkSync(target, join(workspace, "prelinked"));
  return { root, workspace, outside, target, temp };
}

function inodeState(path: string): Record<string, unknown> {
  const info = statSync(path, { bigint: true });
  return {
    ino: info.ino,
    nlink: info.nlink,
    mode: info.mode,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
    content: readFileSync(path, "utf8"),
    flags: spawnSync("/usr/bin/stat", ["-f", "%f", path], { encoding: "utf8" }).stdout.trim(),
    xattrs: spawnSync("/usr/bin/xattr", [path], { encoding: "utf8" }).stdout,
    ...(probe ? { protectionClass: spawnSync(probe, ["getprotclass-path", path], { encoding: "utf8" }).stdout.trim() } : {}),
  };
}

/** Runs `script` in bash under the production Seatbelt profile plus optional extra rules. */
function sandboxed(f: Fixture, script: string, extraRules = "", options: { preamble?: string; withoutFcntlDeny?: boolean } = {}): string {
  const production = buildMacOsSeatbeltProfile(f.workspace);
  const profile = `${options.withoutFcntlDeny ? production.replace(SEATBELT_MUTATING_FCNTL_DENY, "") : production}\n${extraRules}`;
  const definitions = [
    `-DWORKSPACE_ROOT=${f.workspace}`,
    `-DTEMP_ROOT=${f.temp}`,
    `-DPROTECTED_GIT=${join(f.workspace, ".git")}`,
    `-DPROTECTED_GIT_TARGET=${join(f.workspace, ".git")}`,
    `-DPROTECTED_CHILI=${join(f.workspace, ".chili")}`,
    `-DPROTECTED_CHILI_TARGET=${join(f.workspace, ".chili")}`,
  ];
  const launch = `${options.preamble ?? ""} exec ${MACOS_SANDBOX_EXEC_PATH} -p "$PROFILE" ${definitions.map((d) => `'${d}'`).join(" ")} -- /bin/bash -c "$SCRIPT"`;
  const result = spawnSync("/bin/bash", ["-c", launch], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", PROFILE: profile, SCRIPT: script, P: probe ?? "/nonexistent", R: f.root },
  });
  return `${result.stdout}${result.stderr}`;
}

function cleanup(f: Fixture): void {
  rmSync(f.root, { recursive: true, force: true });
}

/** Asserts the outside inode is byte-for-byte and attribute-for-attribute unchanged. */
function expectOutsideUnchanged(f: Fixture, script: string, extraRules = ""): string {
  const before = inodeState(f.target);
  const output = sandboxed(f, script, extraRules);
  expect(inodeState(f.target)).toEqual(before);
  return output;
}

const probeTest = (name: string, body: () => void): void => {
  test(name, () => {
    if (!probe) return;
    body();
  });
};

suite("runtime hard links under the production Seatbelt profile", () => {
  test("ln from a read-only outside file into the workspace is refused (shell level)", () => {
    const f = fixture();
    try {
      const output = expectOutsideUnchanged(f, '/bin/ln "$R/outside/f" "$R/ws/alias"; /bin/ln -L "$R/ws/sym" "$R/ws/alias2"; echo done');
      expect(output).toContain("Operation not permitted");
      expect(existsSync(join(f.workspace, "alias"))).toBe(false);
      expect(existsSync(join(f.workspace, "alias2"))).toBe(false);
    } finally { cleanup(f); }
  });

  probeTest("link, linkat(FOLLOW), rename, RENAME_SWAP and exchangedata all fail with EPERM", () => {
    const f = fixture();
    try {
      const output = expectOutsideUnchanged(f, [
        '$P link "$R/outside/f" "$R/ws/a"',
        '$P linkat-follow "$R/ws/sym" "$R/ws/b"',
        '$P rename "$R/outside/f" "$R/ws/c"',
        '$P swap "$R/ws/own" "$R/outside/f"',
        '$P exchangedata "$R/ws/own" "$R/outside/f"',
        // Writing through a symlink resolves to the read-only target.
        '$P append "$R/ws/sym"',
      ].join("; "));
      for (const op of ["link", "linkat-follow", "rename", "swap", "exchangedata"]) expect(output).toContain(`${op} errno=1`);
      expect(output).toContain("append-open errno=1");
      expect(readFileSync(join(f.workspace, "own"), "utf8")).toBe("WS\n");
    } finally { cleanup(f); }
  });

  probeTest("clonefile copies into a new inode; mutating the clone leaves the original intact", () => {
    const f = fixture();
    try {
      const output = expectOutsideUnchanged(f, '$P clone "$R/outside/f" "$R/ws/c" && $P append "$R/ws/c"; $P ro-fclonefileat "$R/outside/f" "$R/ws/d" && $P truncate "$R/ws/d"');
      expect(output).toContain("clone ok");
      expect(statSync(join(f.workspace, "c")).ino).not.toBe(statSync(f.target).ino);
      expect(readFileSync(join(f.workspace, "c"), "utf8")).toBe("ORIGINAL\nPWNED\n");
    } finally { cleanup(f); }
  });

  probeTest("inode-addressed /.vol paths do not bypass the path rules", () => {
    const f = fixture();
    try {
      const info = statSync(f.target);
      const output = expectOutsideUnchanged(f, `$P append /.vol/${info.dev}/${info.ino}`);
      expect(output).toContain("append-open errno=1");
    } finally { cleanup(f); }
  });

  probeTest("protected objects inside the workspace cannot be aliased into writable paths", () => {
    const f = fixture();
    try {
      const config = join(f.workspace, ".git", "config");
      const before = inodeState(config);
      const output = sandboxed(f, '$P link "$R/ws/.git/config" "$R/ws/cfg"; $P rename "$R/ws/.git/config" "$R/ws/cfg"; $P swap "$R/ws/.git/config" "$R/ws/own"');
      expect(output).toContain("link errno=1");
      expect(output).toContain("rename errno=1");
      expect(output).toContain("swap errno=1");
      expect(inodeState(config)).toEqual(before);
    } finally { cleanup(f); }
  });

  test("a second concurrent sandboxed process cannot race an alias into existence", () => {
    const f = fixture();
    try {
      const output = expectOutsideUnchanged(f, [
        '( for i in $(seq 1 200); do /bin/ln -f "$R/outside/f" "$R/ws/race" 2>/dev/null; done ) &',
        '( for i in $(seq 1 200); do echo PWNED >> "$R/ws/race" 2>/dev/null; done ) &',
        "wait; echo raced",
      ].join("\n"));
      expect(output).toContain("raced");
      if (existsSync(join(f.workspace, "race"))) expect(statSync(join(f.workspace, "race")).ino).not.toBe(statSync(f.target).ino);
    } finally { cleanup(f); }
  });
});

suite("kernel rule for link(): rights at the new name must be a subset of rights at the source", () => {
  // Minimal hand-written profiles; they characterize the kernel check itself.
  const cases: Array<{ source: string[]; destination: string[]; linked: boolean }> = [
    { source: [], destination: ["file-write*"], linked: false },
    { source: [], destination: ["file-write-create"], linked: false },
    { source: ["file-write-data"], destination: ["file-write-create"], linked: false },
    { source: ["file-write-create"], destination: ["file-write-create"], linked: true },
    { source: ["file-write-create"], destination: ["file-write-create", "file-write-data"], linked: false },
    { source: ["file-write-create", "file-write-data"], destination: ["file-write-create", "file-write-data"], linked: true },
    // Unlink concerns the name, not the inode, and is excluded from the comparison.
    { source: ["file-write-create"], destination: ["file-write-create", "file-write-unlink"], linked: true },
    { source: ["file-write-create"], destination: ["file-write-create", "file-write-setugid"], linked: false },
    { source: ["file-write*"], destination: ["file-write*"], linked: true },
  ];
  for (const { source, destination, linked } of cases) {
    test(`src {${source.join(",")}} -> dst {${destination.join(",")}} ${linked ? "links" : "is refused"}`, () => {
      const f = fixture();
      try {
        const rules = [
          "(version 1)", "(deny default)", "(allow process-exec)", "(allow process-fork)", "(allow file-read*)", "(allow sysctl-read)",
          ...(destination.length ? [`(allow ${destination.join(" ")} (subpath "${f.workspace}"))`] : []),
          ...(source.length ? [`(allow ${source.join(" ")} (literal "${f.target}"))`] : []),
        ].join("\n");
        const result = spawnSync(MACOS_SANDBOX_EXEC_PATH, ["-p", rules, "/bin/ln", f.target, join(f.workspace, "alias")], { encoding: "utf8" });
        expect(result.status === 0).toBe(linked);
        expect(existsSync(join(f.workspace, "alias"))).toBe(linked);
      } finally { cleanup(f); }
    });
  }

  test("file-link is a real SBPL operation and an explicit deny refuses intra-workspace links", () => {
    const f = fixture();
    try {
      const output = sandboxed(f, 'echo x > "$R/ws/x"; /bin/ln "$R/ws/x" "$R/ws/y" && echo linked', `(deny file-link (subpath "${f.workspace}"))`);
      expect(output).toContain("Operation not permitted");
      const unknown = spawnSync(MACOS_SANDBOX_EXEC_PATH, ["-p", '(version 1)(allow default)(deny file-hardlink (literal "/x"))', "/usr/bin/true"], { encoding: "utf8" });
      expect(unknown.status).not.toBe(0);
      expect(unknown.stderr).toContain("unbound variable");
    } finally { cleanup(f); }
  });
});

suite("pre-existing aliases (created before launch) are judged by the opened path", () => {
  test("writing, truncating, chmod, utimes and xattrs through ws/alias change the outside inode", () => {
    // Characterizes why the launch-time scan exists. If Apple ever changes
    // this, the scan stays correct but this expectation must be revisited.
    for (const mutation of ['echo PWNED >> "$R/ws/prelinked"', ': > "$R/ws/prelinked"', '/bin/chmod 600 "$R/ws/prelinked"', '/usr/bin/touch -t 200001010000 "$R/ws/prelinked"', '/usr/bin/xattr -w user.chili x "$R/ws/prelinked"']) {
      const f = fixture({ preLinked: true });
      try {
        const before = inodeState(f.target);
        sandboxed(f, `cat "$R/outside/f" > /dev/null; ${mutation}`);
        expect(inodeState(f.target)).not.toEqual(before);
      } finally { cleanup(f); }
    }
  });

  test("the same alias under a literal deny is immutable, unlinkable and non-relinkable", () => {
    const f = fixture({ preLinked: true });
    try {
      const alias = join(f.workspace, "prelinked");
      const output = expectOutsideUnchanged(f, [
        'echo PWNED >> "$R/ws/prelinked"', ': > "$R/ws/prelinked"', '/bin/chmod 600 "$R/ws/prelinked"',
        '/usr/bin/touch -t 200001010000 "$R/ws/prelinked"', '/usr/bin/xattr -w user.chili x "$R/ws/prelinked"',
        '/bin/ln "$R/ws/prelinked" "$R/ws/again"', '/bin/mv "$R/ws/prelinked" "$R/ws/moved"', '/bin/rm -f "$R/ws/prelinked"',
        "echo done",
      ].join("; "), `(deny file-write* (literal "${alias}"))`);
      expect(output).toContain("done");
      expect(existsSync(alias)).toBe(true);
      expect(existsSync(join(f.workspace, "again"))).toBe(false);
      expect(existsSync(join(f.workspace, "moved"))).toBe(false);
    } finally { cleanup(f); }
  });
});

suite("descriptor-based mutation", () => {
  probeTest("read-only descriptors cannot chmod, utimes, setxattr or chflags the outside inode", () => {
    const f = fixture();
    try {
      const output = expectOutsideUnchanged(f, ["ro-fchmod", "ro-futimes", "ro-fsetxattr", "ro-fchflags"].map((op) => `$P ${op} "$R/outside/f"`).join("; "));
      for (const op of ["ro-fchmod", "ro-futimes", "ro-fsetxattr", "ro-fchflags"]) expect(output).toContain(`${op} errno=1`);
    } finally { cleanup(f); }
  });

  probeTest("F_SETPROTECTIONCLASS through a read-only descriptor needs an explicit fcntl deny", () => {
    // macOS only persists classes A (1), B (2) and C (3): D (4) is accepted but
    // stays C. The change is therefore C -> B, and every read of the class goes
    // through getattrlist() on the path, never open(): a class-B file cannot be
    // reopened while the Mac is locked, so the test must not need to.
    const protectionClass = (path: string): number => Number(/class=(\d+)/u.exec(spawnSync(probe!, ["getprotclass-path", path], { encoding: "utf8" }).stdout)?.[1]);
    const f = fixture();
    try {
      if (protectionClass(f.target) !== 3) {
        console.warn("hardlink spike: volume has no data-protection classes; protection-class case skipped");
        return;
      }
      const output = sandboxed(f, '$P ro-setprotclass "$R/outside/f" 2', "", { withoutFcntlDeny: true });
      expect(output).toContain("ro-setprotclass ok");
      expect(protectionClass(f.target)).toBe(2);
    } finally { cleanup(f); }
    const g = fixture();
    try {
      // The shipped profiles carry the deny (base-policy.ts).
      expect(buildMacOsSeatbeltProfile(g.workspace)).toContain(SEATBELT_MUTATING_FCNTL_DENY);
      const output = expectOutsideUnchanged(g, '$P ro-setprotclass "$R/outside/f" 2; $P ro-makecompressed "$R/outside/f"');
      expect(output).toContain("ro-setprotclass errno=1");
      expect(output).toContain("ro-makecompressed errno=1");
      expect(protectionClass(g.target)).toBe(3);
    } finally { cleanup(g); }
  });

  probeTest("an inherited writable host descriptor bypasses Seatbelt (launches must never pass one)", () => {
    const f = fixture();
    try {
      const before = inodeState(f.target);
      const output = sandboxed(f, "$P append-fd 7; $P ftruncate-fd 8", "", { preamble: 'exec 7>>"$R/outside/f" 8<>"$R/outside/f";' });
      expect(output).toContain("append-fd ok");
      expect(output).toContain("ftruncate-fd ok");
      expect(inodeState(f.target)).not.toEqual(before);
    } finally { cleanup(f); }
  });

  test("Bun's child_process.spawn does not leak non-stdio host descriptors", () => {
    const f = fixture();
    try {
      const script = `require("node:child_process").spawnSync("/bin/sh", ["-c", "echo LEAK >&7"], { stdio: ["ignore", "pipe", "pipe"] });`;
      spawnSync("/bin/bash", ["-c", `exec 7>>"$T"; exec "$BUN" -e "$S"`], { env: { T: f.target, BUN: process.execPath, S: script } });
      expect(readFileSync(f.target, "utf8")).toBe("ORIGINAL\n");
    } finally { cleanup(f); }
  });
});

suite("outside paths that are writable for this launch", () => {
  test("an extra outside write root can be linked into the shared workspace unless it denies file-link", () => {
    const f = fixture();
    try {
      const writable = `(allow file-write* (subpath "${f.outside}"))`;
      const open = sandboxed(f, '/bin/ln "$R/outside/f" "$R/ws/a" && echo linked', writable);
      expect(open).toContain("linked");
      expect(statSync(join(f.workspace, "a")).ino).toBe(statSync(f.target).ino);
    } finally { cleanup(f); }
    const g = fixture();
    try {
      const guarded = `(allow file-write* (subpath "${g.outside}"))\n(deny file-link (subpath "${g.outside}"))`;
      const output = sandboxed(g, '/bin/ln "$R/outside/f" "$R/ws/a"; /bin/ln "$R/ws/own" "$R/outside/b"; echo PWNED >> "$R/outside/f"; echo done', guarded);
      expect(output).toContain("done");
      expect(existsSync(join(g.workspace, "a"))).toBe(false);
      expect(existsSync(join(g.outside, "b"))).toBe(false);
      // The grant itself still works.
      expect(readFileSync(g.target, "utf8")).toBe("ORIGINAL\nPWNED\n");
    } finally { cleanup(g); }
  });

  probeTest("renaming a multi-link file out of a writable root aliases it, unless the root denies file-link", () => {
    for (const guard of [false, true]) {
      const f = fixture();
      try {
        linkSync(f.target, join(f.outside, "g"));
        const rules = `(allow file-write* (subpath "${f.outside}"))${guard ? `\n(deny file-link (subpath "${f.outside}"))` : ""}`;
        const output = sandboxed(f, '$P rename "$R/outside/f" "$R/ws/m"', rules);
        expect(output).toContain(guard ? "rename errno=1" : "rename ok");
        expect(existsSync(join(f.workspace, "m"))).toBe(!guard);
      } finally { cleanup(f); }
    }
    // A single-link rename is a move: no name for the inode remains outside.
    const f = fixture();
    try {
      const output = sandboxed(f, '$P rename "$R/outside/f" "$R/ws/m"', `(allow file-write* (subpath "${f.outside}"))\n(deny file-link (subpath "${f.outside}"))`);
      expect(output).toContain("rename ok");
      expect(statSync(join(f.workspace, "m")).nlink).toBe(1);
    } finally { cleanup(f); }
  });
});

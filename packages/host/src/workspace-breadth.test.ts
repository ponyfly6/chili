import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { workspaceBreadth } from "./workspace-breadth.js";

test("workspace breadth is decided by identity: home, its ancestors, aliases and system roots", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-breadth-")));
  try {
    const home = join(root, "Users", "me");
    await mkdir(join(home, "project"), { recursive: true });
    await symlink(home, join(root, "home-alias"));
    const context = { homeDirectory: home, username: "nobody-here" };
    expect(await workspaceBreadth(home, context)).toBe("home");
    // A symlink (or firmlink / bind mount) to the home is still the home.
    expect(await workspaceBreadth(join(root, "home-alias"), context)).toBe("home");
    expect(await workspaceBreadth(join(root, "Users"), context)).toBe("home-ancestor");
    expect(await workspaceBreadth(root, context)).toBe("home-ancestor");
    expect(await workspaceBreadth(join(home, "project"), context)).toBe("ordinary");
    expect(await workspaceBreadth("/", context)).toBe("home-ancestor");
    expect(await workspaceBreadth("/usr", context)).toBe("system-root");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the real account's home and its data-volume alias are recognized on this machine", async () => {
  const { homedir, username } = userInfo();
  const real = await realpath(homedir);
  expect(await workspaceBreadth(real, { homeDirectory: homedir, username })).toBe("home");
  expect(await workspaceBreadth(dirname(real), { homeDirectory: homedir, username })).toBe("home-ancestor");
  if (process.platform === "darwin") {
    // macOS firmlink: /System/Volumes/Data/Users/<me> is the same directory as /Users/<me>.
    expect(await workspaceBreadth(join("/System/Volumes/Data", real), { homeDirectory: homedir, username })).toBe("home");
  }
});

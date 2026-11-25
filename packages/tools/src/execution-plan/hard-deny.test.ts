import { expect, test } from "bun:test";
import { detectHardDeny, type HardDenyContext } from "./hard-deny.js";

const context: HardDenyContext = { homeDirectory: "/Users/me", username: "me", homeAliases: ["/System/Volumes/Data/Users/me"], cwd: "/Users/me/project" };

test("recursive deletion of the root or the whole home is refused across flag spellings, wrappers and aliases", () => {
  for (const command of [
    "rm -rf ~", "rm -rf ~/", "rm -fr $HOME", "rm -Rf ${HOME}/", 'rm -rf "$HOME"', "rm -r -f /", "rm --recursive --force /",
    "rm -rf //", "rm -rf /.", "rm -rf /./", "rm -rf /tmp/..", "rm -rf /*", "rm -rf ~/*", "rm -rf /Users/me", "rm -rf /Users/me/",
    "rm -rf ~me", "rm -rf /System/Volumes/Data/Users/me", "rm -rfv -- /", "rm -r ~",
    "sudo rm -r -f /", "sudo -u root rm -rf /", "sudo -- rm -rf /", "env rm -rf ~", "env -i FOO=1 rm -rf /", "command rm -rf /",
    "FOO=1 rm -rf ~", "/bin/rm -rf /", "\\rm -rf /", "nice -n 5 rm -rf ~", "doas rm -rf /",
    "echo ok && rm -rf ~", "true; rm -rf /", "(rm -rf ~)", "x=$(rm -rf ~)", "echo `rm -rf /`",
    "bash -c 'rm -rf ~'", "sh -c \"rm -rf /\"", "eval rm -rf /",
  ]) {
    expect({ command, match: detectHardDeny(command, context)?.target }).toEqual({ command, match: expect.stringMatching(/root|home/) });
  }
});

test("a workspace that is the home directory refuses relative whole-tree deletion", () => {
  const home = { ...context, cwd: "/Users/me" };
  for (const command of ["rm -rf .", "rm -rf ./", "rm -rf *", "rm -rf ../me"]) {
    expect({ command, target: detectHardDeny(command, home)?.target }).toEqual({ command, target: "home" });
  }
  expect(detectHardDeny("rm -rf build", home)).toBeUndefined();
});

test("ordinary deletions, non-recursive removals and non-executing mentions are allowed", () => {
  for (const command of [
    "rm -rf build", "rm -rf ~/project/dist", "rm -rf $HOME/.cache/tool", "rm -f ~", "rm /", "rm -rf /tmp/build",
    "echo rm -rf /", "printf '%s' 'rm -rf ~'", "rm -rf '$HOME'", "command -v rm -rf /", "git rm -r --cached /tmp/x",
    "ls -la ~", "find ~ -name x", "rm -rf ~other",
  ]) {
    expect({ command, match: detectHardDeny(command, context) }).toEqual({ command, match: undefined });
  }
});

test("the Host-determined home is authoritative; a call cannot redefine HOME to dodge the rule", () => {
  // `$HOME` always means the Host's home, whatever env override the call carries.
  expect(detectHardDeny("HOME=/tmp/fake rm -rf $HOME", context)?.target).toBe("home");
  expect(detectHardDeny("rm -rf /tmp/fake", { ...context, homeDirectory: "/Users/me" })).toBeUndefined();
});

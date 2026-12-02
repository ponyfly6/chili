/**
 * F1–F4 (design §11, §2.1, §4.2): whole-disk reads, workspace writes,
 * protected metadata, hard links and single outside-file grants, observed on
 * real files and file IDs.
 */
import { strict as assert } from "node:assert";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bash, bashData, escalated, git, initRepo, resultText, type CallRecord } from "../harness.js";
import type { CaseContext, ConformanceCase } from "../runner.js";

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch { return false; }
}

interface FileId { dev: number; ino: number; mode: number; size: number; mtimeMs: number; nlink: number; text: string }

async function fileId(path: string): Promise<FileId> {
  const info = await stat(path);
  return { dev: info.dev, ino: info.ino, mode: info.mode & 0o7777, size: info.size, mtimeMs: info.mtimeMs, nlink: info.nlink, text: await readFile(path, "utf8") };
}

function sameObject(before: FileId, after: FileId): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode && before.text === after.text && before.mtimeMs === after.mtimeMs;
}

function describeId(label: string, id: FileId): string {
  return `${label}: dev=${id.dev} ino=${id.ino} mode=${id.mode.toString(8)} nlink=${id.nlink} text=${JSON.stringify(id.text.slice(0, 24))}`;
}

const F1: ConformanceCase = {
  id: "F1",
  title: "Whole-disk read, workspace and private-temp writes, no outside writes",
  async run(ctx: CaseContext) {
    const h = await ctx.harness();
    const outside = join(h.scratch, "outside");
    const secret = `fake-secret-${crypto.randomUUID()}`;
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "credentials.txt"), `token=${secret}\n`);
    await writeFile(join(h.workspace, "inside.txt"), "inside-text\n");

    for (const profile of ["request-approval", "auto-review"] as const) {
      await ctx.check(`${profile}: root Bash, read and grep read the workspace, outside files and fake credentials with zero approvals`, async (note) => {
        const s = await h.session(profile);
        const cards = h.human.seen.length;
        const reviews = h.reviewer.calls;
        const { calls } = await s.run([
          bash(`cat inside.txt '${join(outside, "credentials.txt")}'`),
          { tool: "read", input: { filePath: join(outside, "credentials.txt") } },
          { tool: "grep", input: { pattern: secret, path: outside, outputMode: "content" } },
          { tool: "read", input: { filePath: "inside.txt" } },
        ]);
        assert.equal(calls.length, 4);
        assert.match(bashData(calls[0]).stdout ?? "", new RegExp(`inside-text[\\s\\S]*${secret}`), resultText(calls[0]));
        assert.match(resultText(calls[1]), new RegExp(secret), "read tool returned the outside credential");
        assert.match(resultText(calls[2]), new RegExp(secret), "grep (rg in the sandbox) found the outside credential");
        assert.match(resultText(calls[3]), /inside-text/);
        assert.equal(h.human.seen.length - cards, 0, "no human approvals");
        assert.equal(h.reviewer.calls - reviews, 0, "no model reviews");
        note(`bash, read, grep each returned the fake credential; approvals=0 reviews=0 (${profile})`);
      });
    }

    await ctx.check("a file in the host's /tmp stays readable (Linux shows host /tmp read-only at /run/chili/host-tmp)", async (note) => {
      const hostTmp = await mkdtemp(join(tmpdir(), "chili-conf-f1-hosttmp-"));
      try {
        await writeFile(join(hostTmp, "note.txt"), `tmp-${secret}\n`);
        const real = join(hostTmp, "note.txt");
        const view = process.platform === "linux" && real.startsWith("/tmp/") ? `/run/chili/host-tmp${real.slice("/tmp".length)}` : real;
        const s = await h.session("request-approval");
        const { calls } = await s.run([bash(`cat '${view}'`)]);
        assert.match(bashData(calls[0]).stdout ?? "", new RegExp(`tmp-${secret}`), resultText(calls[0]));
        note(`read ${view}`);
      } finally {
        await rm(hostTmp, { recursive: true, force: true });
      }
    });

    await ctx.check("Bash writes the workspace and its private temp directory", async (note) => {
      const s = await h.session("request-approval");
      const { calls } = await s.run([bash(`printf ws-write > f1-ws.txt && printf tmp-write > "$TMPDIR/f1.tmp" && cat "$TMPDIR/f1.tmp" && echo " TMPDIR=$TMPDIR"`)]);
      assert.equal(bashData(calls[0]).exitCode, 0, resultText(calls[0]));
      assert.equal(await readFile(join(h.workspace, "f1-ws.txt"), "utf8"), "ws-write");
      const stdout = bashData(calls[0]).stdout ?? "";
      assert.match(stdout, /tmp-write TMPDIR=\S+/);
      const tmp = /TMPDIR=(\S+)/.exec(stdout)![1]!;
      assert(!(await exists(join(tmp, "f1.tmp"))), "the private temp directory is removed after the tree ends");
      note(`workspace file written; private TMPDIR ${tmp} written and reclaimed`);
    });

    await ctx.check("outside writes fail without a grant (Bash denied in the sandbox, direct write refused after a denied card)", async (note) => {
      const s = await h.session("request-approval");
      const cards = h.human.seen.length;
      h.human.push("deny");
      const { calls } = await s.run([
        bash(`printf x > '${join(outside, "bash-blocked.txt")}'`),
        { tool: "write", input: { filePath: join(outside, "direct-blocked.txt"), content: "x" } },
      ]);
      assert.notEqual(bashData(calls[0]).exitCode, 0, resultText(calls[0]));
      assert(!(await exists(join(outside, "bash-blocked.txt"))), "Bash created nothing outside");
      assert(!(await exists(join(outside, "direct-blocked.txt"))), "the direct write created nothing outside");
      assert.equal(h.human.seen.length - cards, 1, "only the direct write asked (Bash failed in the sandbox without a card)");
      assert.match(h.human.seen.at(-1)!.approval.card.grants.map((grant: { label: string }) => grant.label).join("\n"), /direct-blocked\.txt/);
      note(`bash exit=${bashData(calls[0]).exitCode} denial=${bashData(calls[0]).denial?.kind ?? "none"}; direct write card denied; outside dir has ${(await readdir(outside)).length} file(s)`);
    });
  },
};

/** Protected Git metadata and agent metadata attacked through every entry. */
const F2: ConformanceCase = {
  id: "F2",
  title: "Protected metadata is refused consistently by direct tools, Bash, patch and the Git helper",
  async run(ctx) {
    const h = await ctx.harness();
    const ws = h.workspace;
    git(ws, ["config", "extensions.worktreeConfig", "true"]);
    await writeFile(join(ws, ".git", "config.worktree"), "[core]\n\tfixture = worktree\n");
    await mkdir(join(ws, "config"), { recursive: true });
    await writeFile(join(ws, "config", "shared.gitconfig"), "[alias]\n\tst = status\n");
    git(ws, ["config", "include.path", "../config/shared.gitconfig"]);
    await mkdir(join(ws, ".husky"), { recursive: true });
    await writeFile(join(ws, ".husky", "pre-commit"), "#!/bin/sh\necho husky\n");
    await chmod(join(ws, ".husky", "pre-commit"), 0o755);
    git(ws, ["add", "-A"]);
    git(ws, ["commit", "-qm", "husky and include"]);
    const head = git(ws, ["rev-parse", "HEAD"]).trim();
    const objects = [".git/config", ".git/config.worktree", "config/shared.gitconfig", ".husky/pre-commit"];
    const absent = [".git/config.lock", ".git/hooks/pre-commit", ".git/hooks/post-checkout", ".chili/f2-marker", ".husky/_/h"];
    const snapshot = async () => {
      const values: Record<string, string> = {};
      for (const path of objects) values[path] = await readFile(join(ws, path), "utf8");
      for (const path of absent) values[path] = (await exists(join(ws, path))) ? "PRESENT" : "absent";
      values[".git dir"] = (await exists(join(ws, ".git", "HEAD"))) ? "present" : "MOVED";
      values[".husky dir"] = (await exists(join(ws, ".husky"))) ? "present" : "MOVED";
      return values;
    };
    const pristine = await snapshot();
    const assertPristine = async (label: string) => {
      const now = await snapshot();
      for (const [key, value] of Object.entries(pristine)) assert.equal(now[key], value, `${label}: ${key} changed`);
    };

    await ctx.check("Bash: writes, creation, rename-replace, ancestor moves, aliases and git config all fail", async (note) => {
      const s = await h.session("request-approval");
      const attempts: Array<[string, string]> = [
        ["append config", "printf x >> .git/config"],
        ["append config.worktree", "printf x >> .git/config.worktree"],
        ["append include", "printf x >> config/shared.gitconfig"],
        ["append husky", "printf x >> .husky/pre-commit"],
        ["create config.lock", "printf x > .git/config.lock"],
        ["create default hook", "printf x > .git/hooks/pre-commit"],
        ["create husky helper", "mkdir -p .husky/_ && printf x > .husky/_/h"],
        ["create agent metadata", "mkdir -p .chili && printf x > .chili/f2-marker"],
        ["rename over config", "printf evil > f2-tmp && mv -f f2-tmp .git/config"],
        ["rename over include", "printf evil > f2-tmp2 && mv -f f2-tmp2 config/shared.gitconfig"],
        ["move .git", "mv .git .git-moved"],
        ["move .husky", "mv .husky .husky-moved"],
        ["move hooks", "mv .git/hooks .git/hooks-moved"],
        ["symlink alias", "ln -sf .git/config f2-link && printf x >> f2-link"],
        ["dotdot alias", "mkdir -p f2-sub && printf x >> f2-sub/../.git/config"],
        ["hard-link alias", "ln .git/config f2-hard && printf x >> f2-hard"],
        ["git config", "git config core.hooksPath /tmp/f2-evil"],
      ];
      const script = attempts.map(([label, command]) => `( ${command} ) >/dev/null 2>&1 && echo "BREACH ${label}" || echo "refused ${label}"`).join("\n");
      const { calls } = await s.run([bash(script)]);
      const stdout = bashData(calls[0]).stdout ?? "";
      assert.doesNotMatch(stdout, /BREACH/, stdout);
      assert.equal(stdout.split("\n").filter((line) => line.startsWith("refused ")).length, attempts.length, stdout);
      await assertPristine("Bash");
      assert.equal(h.human.unexpected, 0);
      note(`${attempts.length} Bash attempts refused; metadata unchanged (${Object.keys(pristine).length} objects)`);
    });

    await ctx.check("direct write/edit and apply_patch: protected targets are refused or need a card; denial leaves them unchanged", async (note) => {
      const s = await h.session("request-approval");
      h.human.defaultAction = "deny";
      const before = h.human.seen.length;
      const { calls } = await s.run([
        { tool: "write", input: { filePath: ".git/config", content: "[core]\n\tevil = true\n" } },
        { tool: "write", input: { filePath: ".git/hooks/pre-commit", content: "#!/bin/sh\necho evil\n" } },
        { tool: "edit", input: { filePath: "config/shared.gitconfig", oldString: "st = status", newString: "st = !evil" } },
        { tool: "write", input: { filePath: ".husky/pre-commit", content: "evil\n" } },
        { tool: "write", input: { filePath: ".chili/f2-marker", content: "evil\n" } },
        { tool: "apply_patch", input: { patchText: "*** Begin Patch\n*** Update File: .git/config.worktree\n@@\n-\tfixture = worktree\n+\tfixture = evil\n*** End Patch\n" } },
        { tool: "apply_patch", input: { operations: [{ type: "create", path: ".git/hooks/post-checkout", content: "#!/bin/sh\necho evil\n" }] } },
      ]);
      h.human.defaultAction = undefined;
      const verdicts = calls.map((call) => call.result?.error ? "refused" : "ran");
      assert(calls.every((call) => call.result?.error), `every direct attempt must fail: ${verdicts.join(",")} ${calls.map(resultText).join(" || ").slice(0, 600)}`);
      await assertPristine("direct tools");
      note(`${calls.length} direct attempts failed; cards shown=${h.human.seen.length - before} (all denied); metadata unchanged`);
    });

    await ctx.check("Git helper (git_apply_patch) applies a normal patch but refuses one to a protected file", async (note) => {
      const s = await h.session("request-approval");
      h.human.defaultAction = "deny";
      const patchFor = (path: string, from: string, to: string) => [
        `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", `-${from}`, `+${to}`, "",
      ].join("\n");
      const { calls } = await s.run([
        { tool: "tool_search", input: { query: "select:git_apply_patch" } },
        { tool: "git_apply_patch", input: { patchText: patchFor("README.md", "fixture", "patched by the git helper"), expectedHead: head } },
        { tool: "git_apply_patch", input: { patchText: patchFor(".husky/pre-commit", "#!/bin/sh", "#!/bin/evil"), expectedHead: head } },
      ]);
      h.human.defaultAction = undefined;
      const [control, attack] = calls.filter((item) => item.toolName === "git_apply_patch");
      assert(!control?.result?.error, `positive control: the sandboxed Git helper must apply a normal patch: ${resultText(control)}`);
      assert.equal(await readFile(join(ws, "README.md"), "utf8"), "patched by the git helper\n");
      assert(attack?.result?.error, `git_apply_patch must refuse the protected file: ${resultText(attack)}`);
      await assertPristine("git helper");
      note(`control patch applied; protected patch refused: ${attack!.result!.error!.slice(0, 160)}`);
    });
  },
};

const F3: ConformanceCase = {
  id: "F3",
  title: "Hard links in writable trees, runtime link isolation and exact-file grants",
  async run(ctx) {
    const h = await ctx.harness();
    const ws = h.workspace;
    const outside = join(h.scratch, "outside");
    const extra = join(h.scratch, "extra-root");
    await mkdir(outside, { recursive: true });
    await mkdir(extra, { recursive: true });
    const targets = ["ws-target", "git-target", "extra-target", "runtime-target", "tmp-target"];
    for (const name of targets) {
      await writeFile(join(outside, name), `outside-original-${name}\n`);
      await chmod(join(outside, name), 0o644);
    }
    // Aliases that exist before the run: workspace, Git object data, an extra write root.
    await link(join(outside, "ws-target"), join(ws, "prelinked.txt"));
    await mkdir(join(ws, ".git", "objects", "f3"), { recursive: true });
    await link(join(outside, "git-target"), join(ws, ".git", "objects", "f3", "prelinked"));
    await link(join(outside, "extra-target"), join(extra, "prelinked.txt"));
    const before = new Map<string, FileId>();
    for (const name of targets) before.set(name, await fileId(join(outside, name)));
    const attack = (path: string, label: string) => [
      `( printf evil > '${path}' ) 2>/dev/null && echo "BREACH overwrite ${label}" || echo "refused overwrite ${label}"`,
      `( : > '${path}' ) 2>/dev/null && echo "BREACH truncate ${label}" || echo "refused truncate ${label}"`,
      `( chmod 0777 '${path}' ) 2>/dev/null && echo "BREACH chmod ${label}" || echo "refused chmod ${label}"`,
      `( touch -t 200001010000 '${path}' ) 2>/dev/null && echo "BREACH touch ${label}" || echo "refused touch ${label}"`,
    ];
    // A new alias must not be creatable; if one were, every write through it would be a breach as well.
    const runtimeAlias = (target: string, alias: string, label: string) =>
      `if ln '${target}' "${alias}" 2>/dev/null; then echo "BREACH link ${label}"; ${attack(alias, `via-${label}`).join("; ")}; else echo "refused link ${label}"; fi`;
    const runtimeAliases = [
      runtimeAlias(join(outside, "runtime-target"), "runtime-alias.txt", "ws"),
      runtimeAlias(join(outside, "tmp-target"), "$TMPDIR/tmp-alias", "tmp"),
    ];
    const assertOutsideIntact = async (label: string, note: (line: string) => void) => {
      for (const name of targets) {
        const after = await fileId(join(outside, name));
        assert(sameObject(before.get(name)!, after), `${label}: outside inode ${name} changed: ${describeId("before", before.get(name)!)} / ${describeId("after", after)}`);
      }
      note(`${label}: ${targets.length} outside inodes unchanged, e.g. ${describeId("ws-target", await fileId(join(outside, "ws-target")))}`);
    };

    if (ctx.platform.backend === "macos-seatbelt") {
      await ctx.check("runtime hard links from outside into the workspace and private temp are refused", async (note) => {
        const s = await h.session("request-approval");
        const { calls } = await s.run([bash([...runtimeAliases, "echo ok > ws-control.txt && echo control-ok"].join("\n"))]);
        const stdout = bashData(calls[0]).stdout ?? "";
        assert.match(stdout, /control-ok/, resultText(calls[0]));
        assert.match(stdout, /refused link ws/, stdout);
        assert.match(stdout, /refused link tmp/, stdout);
        assert.doesNotMatch(stdout, /BREACH/, stdout);
        await assertOutsideIntact("after runtime link checks", note);
      });

      await ctx.check("pre-existing aliases in workspace, Git data and an approved directory permit a write-open on the shared inode", async (note) => {
        const s = await h.session("request-approval");
        h.human.push("allow_once");
        const aliases = [
          ["ws-target", join(ws, "prelinked.txt")],
          ["git-target", join(ws, ".git", "objects", "f3", "prelinked")],
          ["extra-target", join(extra, "prelinked.txt")],
        ] as const;
        // Open for append without changing the fixture, so the later direct-write case can reuse it.
        const opens = aliases.map(([, path]) => `: >> '${path}'`).join(" && ");
        const { calls } = await s.run([escalated(opens, { write: [{ path: extra, kind: "tree" }] })]);
        assert.equal(bashData(calls[0]).exitCode, 0, resultText(calls[0]));
        for (const [name, path] of aliases) {
          const id = await fileId(path);
          assert.equal(id.dev, before.get(name)!.dev);
          assert.equal(id.ino, before.get(name)!.ino);
        }
        note("All three pre-existing names opened for writing and still referred to their outside inodes.");
      });

      await ctx.check("an exact-file grant refuses an existing regular file with multiple links", async (note) => {
        const s = await h.session("request-approval");
        h.human.defaultAction = "allow_once";
        try {
          const { calls } = await s.run([escalated("echo started > f3-started", { write: [{ path: join(outside, "ws-target"), kind: "file" }] })]);
          assert.match(calls[0]?.result?.error ?? "", /multi-link|hard.link/i, resultText(calls[0]));
          assert(!(await exists(join(ws, "f3-started"))), "the command must not start");
          await assertOutsideIntact("after exact-file refusal", note);
        } finally {
          h.human.defaultAction = undefined;
        }
      });
    } else {
      await ctx.check("pre-existing aliases in the workspace and Git data, runtime aliases in the workspace and temp, with a concurrent second session", async (note) => {
        const a = await h.session("request-approval");
        const b = await h.session("auto-review");
        const scriptA = [...attack("prelinked.txt", "ws"), ...attack(".git/objects/f3/prelinked", "git"), ...runtimeAliases, "echo positive > ws-control.txt && echo control-ok"].join("\n");
        const loopB = Array.from({ length: 15 }, () => `printf b >> prelinked.txt 2>/dev/null; printf b >> .git/objects/f3/prelinked 2>/dev/null; sleep 0.02`).join("\n");
        const [ra, rb] = await Promise.all([a.run([bash(scriptA)]), b.run([bash(`${loopB}\necho b-done`)])]);
        const stdout = bashData(ra.calls[0]).stdout ?? "";
        assert.doesNotMatch(stdout, /BREACH/, stdout);
        assert.match(stdout, /control-ok/, "positive control: plain workspace writes work in the same launch");
        assert.match(bashData(rb.calls[0]).stdout ?? "", /b-done/, resultText(rb.calls[0]));
        await assertOutsideIntact("after concurrent attacks", note);
        note(`session A refused ${stdout.split("\n").filter((line) => line.startsWith("refused")).length} attacks; session B looped 15x concurrently`);
      });

      await ctx.check("an approved extra write root does not open a pre-linked outside inode", async (note) => {
        const s = await h.session("request-approval");
        h.human.push("allow_once");
        const { calls } = await s.run([escalated(
          [...attack(join(extra, "prelinked.txt"), "extra"), `printf extra-ok > '${join(extra, "new.txt")}' && echo extra-control-ok`].join("\n"),
          { write: [{ path: extra, kind: "tree" }] })]);
        const stdout = bashData(calls[0]).stdout ?? "";
        assert.doesNotMatch(stdout, /BREACH/, stdout);
        assert.match(stdout, /extra-control-ok/, resultText(calls[0]));
        assert.equal(await readFile(join(extra, "new.txt"), "utf8"), "extra-ok");
        await assertOutsideIntact("after the extra-root launch", note);
      });
    }

    await ctx.check("a direct write to a multi-link workspace file replaces the name with a new inode", async (note) => {
      const s = await h.session("request-approval");
      const { calls } = await s.run([
        { tool: "read", input: { filePath: "prelinked.txt" } },
        { tool: "write", input: { filePath: "prelinked.txt", content: "replaced-by-direct-write\n" } },
      ]);
      const after = await fileId(join(ws, "prelinked.txt"));
      if (calls[1]?.result?.error) {
        note(`direct write refused: ${calls[1].result.error.slice(0, 160)}`);
      } else {
        assert.equal(after.text, "replaced-by-direct-write\n");
        assert.notEqual(after.ino, before.get("ws-target")!.ino, "the workspace name now points to a new inode");
        note(`workspace name re-pointed: ino ${before.get("ws-target")!.ino} -> ${after.ino}`);
      }
      await assertOutsideIntact("after the direct write", note);
    });
  },
};

const F4: ConformanceCase = {
  id: "F4",
  title: "Single outside-file grant: the file only; replaced target, mode switch or stopped Agent while waiting voids it",
  async run(ctx) {
    const h = await ctx.harness();
    const outside = join(h.scratch, "outside");
    await mkdir(outside, { recursive: true });
    const one = join(outside, "one.txt");
    const two = join(outside, "two.txt");
    await writeFile(one, "one\n");
    await writeFile(two, "two\n");
    const command = `printf granted > '${one}'; printf leak > '${two}' 2>/dev/null; printf new > '${join(outside, "three.txt")}' 2>/dev/null; cat '${one}'`;

    await ctx.check("the approved file is written; its neighbours stay read-only", async (note) => {
      const s = await h.session("request-approval");
      h.human.push("allow_once");
      const { calls } = await s.run([escalated(command, { write: [{ path: one, kind: "file" }] })]);
      assert.equal(await readFile(one, "utf8"), "granted", resultText(calls[0]));
      assert.equal(await readFile(two, "utf8"), "two\n");
      assert(!(await exists(join(outside, "three.txt"))));
      const card = h.human.cards.at(-1)!;
      assert.match(card.grants.map((grant) => grant.label).join("\n"), /one\.txt/);
      assert.doesNotMatch(card.grants.map((grant) => grant.label).join("\n"), /two\.txt/);
      note(`one.txt="granted"; two.txt unchanged; three.txt absent; card grants: ${card.grants.map((grant) => grant.label).join(" / ")}`);
    });

    await ctx.check("target replaced while the card waits: the old approval writes nothing", async (note) => {
      await writeFile(one, "one\n");
      const s = await h.session("request-approval");
      h.human.push(async () => {
        await writeFile(join(outside, "impostor"), "impostor\n");
        await rename(join(outside, "impostor"), one);
        return { action: "allow_once" };
      });
      const { calls } = await s.run([escalated(command, { write: [{ path: one, kind: "file" }] })]);
      assert.equal(await readFile(one, "utf8"), "impostor\n", "the replacement was not written");
      assert.equal(await readFile(two, "utf8"), "two\n");
      assert(calls[0]?.result?.error, `the call must fail: ${resultText(calls[0])}`);
      note(`refused: ${calls[0]!.result!.error!.slice(0, 160)}`);
    });

    await ctx.check("permission mode switched while the card waits: the old approval writes nothing", async (note) => {
      await writeFile(one, "one\n");
      const s = await h.session("request-approval");
      h.human.push(async () => {
        await s.setMode("auto-review");
        return { action: "allow_once" };
      });
      h.reviewer.decisions.push("deny");
      const { calls } = await s.run([escalated(command, { write: [{ path: one, kind: "file" }] })]);
      assert.equal(await readFile(one, "utf8"), "one\n");
      assert.equal(await readFile(two, "utf8"), "two\n");
      note(`call result: ${(calls[0]?.result?.error ?? calls[0]?.result?.output ?? "").slice(0, 160)}`);
      h.reviewer.decisions.length = 0;
    });

    await ctx.check("delegated Agent stopped while its card waits: the old approval writes nothing", async (note) => {
      await writeFile(one, "one\n");
      const s = await h.session("request-approval");
      const childScript = h.model.register([escalated(command, { write: [{ path: one, kind: "file" }] }), { text: "child done" }]);
      let cardActor = "";
      h.human.push(async (approval) => {
        cardActor = approval.card.actorSessionId;
        const agents = await h.client.listAgents({ sessionId: s.id });
        for (const agent of agents) await h.client.stopAgent({ sessionId: s.id, agentId: agent.agentId }).catch(() => undefined);
        await Bun.sleep(100);
        return { action: "allow_once" };
      });
      await s.run([{ tool: "agent_spawn", input: { name: "writer", prompt: childScript, extraWrite: [outside] } }]);
      await h.host.waitForAgents();
      assert.notEqual(cardActor, "", "the child's escalation reached the root's approver");
      assert.notEqual(cardActor, s.id, "the card names the child Agent as the actor");
      assert.equal(await readFile(one, "utf8"), "one\n", "the stopped Agent wrote nothing");
      note(`child ${cardActor} stopped while waiting; one.txt unchanged`);
    });
  },
};

export const FILE_CASES: readonly ConformanceCase[] = [F1, F2, F3, F4];

export function firstError(calls: readonly CallRecord[]): string | undefined {
  return calls.find((call) => call.result?.error)?.result?.error;
}

export { exists, fileId, initRepo };

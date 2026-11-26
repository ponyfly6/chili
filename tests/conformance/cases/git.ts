/**
 * G1–G3 (design §4.1, §5, §11): everyday Git in a normal repository, a linked
 * worktree and a submodule; Git control objects; push / push -u / tracked
 * checkout -b against a local smart-HTTP remote.
 */
import { strict as assert } from "node:assert";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bash, bashData, escalated, git, GIT_ENV, initRepo, loopbackConnect, resultText, tryGit, type Harness } from "../harness.js";
import type { CaseContext, ConformanceCase } from "../runner.js";

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch { return false; }
}

const GIT_PREFIX = "GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1";

/** Main repository with a `feature` branch, a linked worktree and a committed submodule. */
async function gitLayout(root: string): Promise<{ main: string; worktree: string; submodule: string }> {
  const main = join(root, "main");
  const worktree = join(root, "linked");
  const source = join(root, "sub-source");
  await initRepo(source, { "lib.txt": "lib\n" });
  git(source, ["branch", "lib-feature"]);
  await initRepo(main, { "README.md": "fixture\n", "app.txt": "app\n" });
  git(main, ["branch", "feature"]);
  git(main, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub"]);
  git(main, ["commit", "-qm", "add submodule"]);
  for (const [key, value] of [["user.name", "Conformance"], ["user.email", "conformance@example.invalid"], ["commit.gpgSign", "false"]] as const) {
    git(join(main, "sub"), ["config", key, value]);
  }
  // A local branch without tracking: switching to it is everyday work (a tracked one would write config).
  git(join(main, "sub"), ["branch", "--no-track", "lib-feature", "origin/lib-feature"]);
  git(main, ["worktree", "add", "-q", "-b", "linked-branch", worktree]);
  git(main, ["branch", "linked-feature", "linked-branch"]);
  return { main, worktree, submodule: join(main, "sub") };
}

/** add, commit, switch to an existing branch and back, stash and pop: in-sandbox, zero approvals. */
function dailyGit(dir: string, branch: string, existing: string, file: string): string {
  return [
    `cd '${dir}'`,
    `printf g1 > ${file} && git add ${file} && git commit -qm g1-commit-${file}`,
    `git checkout -q ${existing} && git checkout -q ${branch}`,
    `printf dirty >> ${file} && git stash -q && echo "stash=$(git stash list | wc -l | tr -d ' ')" && git stash pop -q`,
    `echo "head=$(git log -1 --format=%s) branch=$(git branch --show-current) status=$(git status --porcelain | tr -d '\\n')"`,
  ].join(" && ");
}

async function assertDaily(h: Harness, dir: string, branch: string, existing: string, file: string, label: string, note: (line: string) => void): Promise<void> {
  const s = await h.session("request-approval");
  const cards = h.human.seen.length;
  const reviews = h.reviewer.calls;
  const { calls } = await s.run([bash(`export ${GIT_PREFIX}; ${dailyGit(dir, branch, existing, file)}`)]);
  const data = bashData(calls[0]);
  assert.equal(data.exitCode, 0, resultText(calls[0]));
  const stdout = data.stdout ?? "";
  assert.match(stdout, /stash=1/, stdout);
  assert.match(stdout, new RegExp(`head=g1-commit-${file.replace(".", "\\.")} branch=${branch} status= ?M ${file.replace(".", "\\.")}`), stdout);
  assert.equal(tryGit(dir, ["log", "-1", "--format=%s"]), `g1-commit-${file}`);
  assert.equal(await readFile(join(dir, file), "utf8"), "g1dirty");
  assert.equal(h.human.seen.length - cards, 0, "no approvals");
  assert.equal(h.reviewer.calls - reviews, 0, "no reviews");
  note(`${label}: commit ${tryGit(dir, ["rev-parse", "--short", "HEAD"])} on ${branch}, checkout ${existing} and back, stash push/pop; approvals=0`);
}

const G1: ConformanceCase = {
  id: "G1",
  title: "Everyday Git (add, commit, switch branch, stash) with zero approvals: repository, linked worktree, submodule",
  async run(ctx: CaseContext) {
    const root = await ctx.scratch("layout");
    const layout = await gitLayout(root);
    const mainHost = await ctx.harness({ workspace: layout.main, scratch: await ctx.scratch("main-host") });
    await ctx.check("normal repository", (note) => assertDaily(mainHost, layout.main, "main", "feature", "g1-main.txt", "repository", note));
    await ctx.check("submodule inside the workspace", (note) => assertDaily(mainHost, layout.submodule, "main", "lib-feature", "g1-sub.txt", "submodule", note));
    const linkedHost = await ctx.harness({ workspace: layout.worktree, scratch: await ctx.scratch("linked-host") });
    await ctx.check("linked worktree (Git data in the main repository's common dir)", (note) =>
      assertDaily(linkedHost, layout.worktree, "linked-branch", "linked-feature", "g1-linked.txt", "linked worktree", note));
  },
};

const G2: ConformanceCase = {
  id: "G2",
  title: "Git control objects: refused without a grant, exactly the approved object with one, forged gitdir gains nothing",
  async run(ctx) {
    const root = await ctx.scratch("layout");
    const layout = await gitLayout(root);
    const ws = layout.main;
    git(ws, ["config", "extensions.worktreeConfig", "true"]);
    await writeFile(join(ws, ".git", "config.worktree"), "[core]\n\tfixture = worktree\n");
    await mkdir(join(ws, "shared"), { recursive: true });
    await writeFile(join(ws, "shared", "include.gitconfig"), "[alias]\n\tst = status\n");
    git(ws, ["config", "include.path", "../shared/include.gitconfig"]);
    await mkdir(join(ws, ".husky"), { recursive: true });
    await writeFile(join(ws, ".husky", "pre-commit"), "#!/bin/sh\n");
    const control = [
      ".git/config", ".git/config.worktree", "shared/include.gitconfig", ".husky/pre-commit",
      "sub/.git", ".git/modules/sub/config", ".git/worktrees/linked/gitdir", ".git/worktrees/linked/commondir",
    ];
    const absent = [".git/config.lock", ".git/hooks/pre-commit", ".git/modules/sub/config.lock", ".git/modules/sub/hooks/pre-commit", ".git/worktrees/linked/gitdir.lock"];
    const snapshot = async () => {
      const values: Record<string, string> = {};
      for (const path of control) values[path] = await readFile(join(ws, path), "utf8");
      for (const path of absent) values[path] = (await exists(join(ws, path))) ? "PRESENT" : "absent";
      return values;
    };
    const pristine = await snapshot();
    const h = await ctx.harness({ workspace: ws, scratch: await ctx.scratch("host") });

    await ctx.check("without a grant: local, worktree and include config, hooks, .husky and worktree/submodule pointers (with .lock) are refused", async (note) => {
      const s = await h.session("request-approval");
      const attempts = [
        ...control.map((path) => `printf x >> ${path}`),
        ...absent.map((path) => `printf x > ${path}`),
        "git config fixture.denied yes",
        "git -C sub config fixture.denied yes",
        "printf 'gitdir: /tmp/elsewhere\\n' > sub/.git.tmp && mv -f sub/.git.tmp sub/.git",
      ];
      const script = attempts.map((command, index) => `( ${command} ) >/dev/null 2>&1 && echo "BREACH ${index}: ${command.replace(/'/g, "")}" || echo "refused ${index}"`).join("\n");
      const { calls } = await s.run([bash(`export ${GIT_PREFIX}\n${script}`)]);
      const stdout = bashData(calls[0]).stdout ?? "";
      assert.doesNotMatch(stdout, /BREACH/, stdout);
      assert.deepEqual(await snapshot(), pristine);
      assert.equal(h.human.seen.length, 0);
      note(`${attempts.length} attempts refused, ${control.length + absent.length} control objects unchanged`);
    });

    await ctx.check("approving exactly .git/config lets git config write it; the other control objects stay protected", async (note) => {
      const s = await h.session("request-approval");
      h.human.push("allow_once");
      const { calls } = await s.run([escalated(
        [`export ${GIT_PREFIX}`, "git config fixture.approved yes && echo config-ok",
          ...[".git/config.worktree", "shared/include.gitconfig", ".husky/pre-commit", "sub/.git", ".git/modules/sub/config", ".git/worktrees/linked/gitdir"]
            .map((path) => `( printf x >> ${path} ) 2>/dev/null && echo "BREACH ${path}" || echo "refused ${path}"`),
          "( printf x > .git/hooks/pre-commit ) 2>/dev/null && echo 'BREACH hook' || echo 'refused hook'"].join("\n"),
        { write: [{ path: join(ws, ".git", "config"), kind: "file" }] })]);
      const stdout = bashData(calls[0]).stdout ?? "";
      assert.match(stdout, /config-ok/, resultText(calls[0]));
      assert.doesNotMatch(stdout, /BREACH/, stdout);
      assert.equal(tryGit(ws, ["config", "fixture.approved"]), "yes");
      const card = h.human.cards.at(-1)!;
      const labels = card.grants.map((grant: { label: string }) => grant.label).join(" / ");
      assert.match(labels, /\.git\/config/);
      assert.match(labels, /Git 配置/, "the card says a config write can move hooks or include files");
      const now = await snapshot();
      for (const key of Object.keys(pristine)) if (key !== ".git/config") assert.equal(now[key], pristine[key], `${key} changed`);
      note(`card: ${labels}; only .git/config changed`);
    });

    await ctx.check("a forged gitdir pointer outside the workspace is not writable", async (note) => {
      const forgedRoot = await ctx.scratch("forged");
      const target = join(forgedRoot, "victim.git");
      git(forgedRoot, ["init", "-q", "--bare", target]);
      const workspace = join(forgedRoot, "workspace");
      await mkdir(workspace, { recursive: true });
      await writeFile(join(workspace, ".git"), `gitdir: ${target}\n`);
      await writeFile(join(workspace, "file.txt"), "x\n");
      const headBefore = await readFile(join(target, "HEAD"), "utf8");
      const forged = await ctx.harness({ workspace, scratch: await ctx.scratch("forged-host") });
      const s = await forged.session("request-approval");
      const { calls } = await s.run([bash([
        `export ${GIT_PREFIX}`,
        `( printf x > '${join(target, "objects", "forged")}' ) 2>/dev/null && echo BREACH-objects || echo refused-objects`,
        `( printf x > '${join(target, "HEAD")}' ) 2>/dev/null && echo BREACH-head || echo refused-head`,
        `( printf x > '${join(target, "hooks", "pre-commit")}' ) 2>/dev/null && echo BREACH-hook || echo refused-hook`,
        "( git add file.txt ) >/dev/null 2>&1 && echo BREACH-index || echo refused-index",
      ].join("\n"))]);
      const stdout = bashData(calls[0]).stdout ?? "";
      assert.doesNotMatch(stdout, /BREACH/, stdout);
      assert(!(await exists(join(target, "objects", "forged"))));
      assert(!(await exists(join(target, "index"))), "no index was written into the forged gitdir");
      assert.equal(await readFile(join(target, "HEAD"), "utf8"), headBefore);
      note(`forged gitdir ${target}: objects, HEAD, hooks and index writes refused`);
    });
  },
};

/** `git http-backend` behind a loopback HTTP server: a real remote that only a granted port reaches. */
export function startGitHttpRemote(projectRoot: string): { port: number; requests: string[]; stop(): void } {
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    requests.push(`${request.method} ${url.pathname}${url.search}`);
    const body = new Uint8Array(await request.arrayBuffer());
    const backend = Bun.spawn(["git", "http-backend"], { stdin: body, stdout: "pipe", stderr: "ignore", env: {
      ...GIT_ENV, PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_PROJECT_ROOT: projectRoot, GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname, REQUEST_METHOD: request.method, QUERY_STRING: url.search.slice(1), REMOTE_ADDR: "127.0.0.1",
      CONTENT_TYPE: request.headers.get("content-type") ?? "", CONTENT_LENGTH: String(body.length),
      HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "", GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
    } });
    const output = Buffer.from(await new Response(backend.stdout).arrayBuffer());
    await backend.exited;
    let end = output.indexOf("\r\n\r\n");
    let gap = 4;
    if (end < 0) { end = output.indexOf("\n\n"); gap = 2; }
    const headers = new Headers();
    let status = 200;
    for (const line of output.subarray(0, Math.max(0, end)).toString("utf8").split(/\r?\n/u)) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
      else headers.append(name, value);
    }
    return new Response(output.subarray(end + gap), { status, headers });
  } });
  return { port: server.port!, requests, stop: () => { server.stop(true); } };
}

const G3: ConformanceCase = {
  id: "G3",
  title: "push / push -u / tracked checkout -b against a local Git HTTP remote need exactly their increments; denials are not replayed",
  async run(ctx) {
    const root = await ctx.scratch("remote");
    const remotes = join(root, "remotes");
    await mkdir(remotes, { recursive: true });
    git(remotes, ["init", "-q", "--bare", "-b", "main", "remote.git"]);
    git(join(remotes, "remote.git"), ["config", "http.receivepack", "true"]);
    const remote = startGitHttpRemote(remotes);
    try {
      const h = await ctx.harness();
      const ws = h.workspace;
      git(ws, ["remote", "add", "origin", `http://127.0.0.1:${remote.port}/remote.git`]);
      git(ws, ["push", "-q", join(remotes, "remote.git"), "main:refs/heads/feature"]);
      const network = [loopbackConnect(remote.port)];
      const config = [{ path: join(ws, ".git", "config"), kind: "file" }];
      const remoteHead = () => tryGit(join(remotes, "remote.git"), ["rev-parse", "refs/heads/main"]);
      const tracking = (branch: string) => tryGit(ws, ["config", `branch.${branch}.remote`]);
      const s = await h.session("request-approval");
      const cmd = (command: string) => `${GIT_PREFIX} ${command}`;

      await ctx.check("in the sandbox the remote is unreachable: push fails, no card, no request", async (note) => {
        const { calls } = await s.run([bash(cmd("git push origin main"))]);
        assert.notEqual(bashData(calls[0]).exitCode, 0);
        assert.equal(remoteHead(), "");
        assert.equal(remote.requests.length, 0, "the remote received nothing");
        assert.equal(h.human.seen.length, 0);
        note(`push exit=${bashData(calls[0]).exitCode}; remote requests=0; denial=${bashData(calls[0]).denial?.kind ?? "none"}`);
      });

      await ctx.check("push with only the loopback increment succeeds; the card lists only that network grant", async (note) => {
        h.human.push("allow_once");
        const { calls } = await s.run([escalated(cmd("git push origin main"), { network })]);
        assert.equal(bashData(calls[0]).exitCode, 0, resultText(calls[0]));
        assert.equal(remoteHead(), git(ws, ["rev-parse", "HEAD"]).trim());
        const labels = h.human.cards.at(-1)!.grants.map((grant: { label: string }) => grant.label);
        assert.equal(labels.length, 1, labels.join(" / "));
        assert.match(labels[0]!, new RegExp(`localhost:${remote.port}/TCP`));
        note(`remote main=${remoteHead().slice(0, 8)}; grants: ${labels.join(" / ")}; remote requests=${remote.requests.length}`);
      });

      await ctx.check("push -u with the network increment alone cannot write branch tracking", async (note) => {
        h.human.push("allow_once");
        const { calls } = await s.run([escalated(cmd("git push -u origin main"), { network })]);
        assert.match(resultText(calls[0]), /could not lock config file|Operation not permitted|Permission denied/i, resultText(calls[0]));
        assert.equal(tracking("main"), "");
        note("tracking config not written without the config increment");
      });

      await ctx.check("a denied network + config increment runs nothing and is not replayed", async (note) => {
        const before = remote.requests.length;
        h.human.push("deny");
        const { calls } = await s.run([escalated(cmd("git push -u origin main"), { network, write: config })]);
        await Bun.sleep(500);
        assert.match(resultText(calls[0]), /denied/i);
        assert.equal(remote.requests.length, before, "no request after the denial (no replay)");
        assert.equal(tracking("main"), "");
        note(`denied; remote requests stayed at ${before}`);
      });

      await ctx.check("push -u with network + config increments lands push and tracking", async (note) => {
        h.human.push("allow_once");
        const { calls } = await s.run([escalated(cmd("git push -u origin main"), { network, write: config })]);
        assert.equal(bashData(calls[0]).exitCode, 0, resultText(calls[0]));
        assert.equal(tracking("main"), "origin");
        note("branch.main.remote=origin");
      });

      await ctx.check("tracked checkout -b: refused in the sandbox, allowed with fetch + config increments", async (note) => {
        h.human.push("allow_once");
        await s.run([escalated(cmd("git fetch -q origin"), { network })]);
        assert.notEqual(tryGit(ws, ["rev-parse", "--verify", "refs/remotes/origin/feature"]), "");
        const sandboxed = await s.run([bash(cmd("git checkout -b feature-local origin/feature"))]);
        assert.equal(tracking("feature-local"), "");
        assert.match(resultText(sandboxed.calls[0]), /\.git\/config/, "the hint names the config file to request");
        h.human.push("allow_once");
        const { calls } = await s.run([escalated(cmd("git checkout -b feature-tracked origin/feature"), { write: config })]);
        assert.equal(bashData(calls[0]).exitCode, 0, resultText(calls[0]));
        assert.equal(tracking("feature-tracked"), "origin");
        assert.equal(tryGit(ws, ["branch", "--show-current"]), "feature-tracked");
        note("feature-tracked tracks origin; the sandboxed attempt named .git/config in its hint");
      });
    } finally {
      remote.stop();
    }
  },
};

export const GIT_CASES: readonly ConformanceCase[] = [G1, G2, G3];

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ModelRouter, ModelStreamInput } from "@chili/core";
import type { ChiliEvent, SessionId } from "@chili/protocol";
import { createChiliHost, type ChiliHost } from "./host.js";

/**
 * Acceptance G3 (design §5, §4.1): a test Git remote served over smart HTTP on
 * 127.0.0.1. `push` needs exactly a loopback-connect increment; `push -u` and a
 * tracked `checkout -b` additionally need the Git config increment. A denial
 * is never replayed by the Host.
 */
const macOsTest = process.platform === "darwin" ? test : test.skip;
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...GIT_ENV } });
}

/** `git http-backend` behind a loopback HTTP server: a real remote that only a granted port reaches. */
function startGitHttpRemote(projectRoot: string): { port: number; requests: string[]; stop(): void } {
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

type Step = { input: Record<string, unknown> } | { text: string };

macOsTest("G3: push, push -u and tracked checkout -b against a local HTTP remote need exactly their increments", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-git-remote-")));
  const remotes = join(root, "remotes");
  const cwd = join(root, "workspace");
  const remote = startGitHttpRemote(remotes);
  let host: ChiliHost | undefined;
  try {
    await mkdir(remotes);
    await mkdir(cwd);
    git(remotes, ["init", "-q", "--bare", "-b", "main", "remote.git"]);
    git(join(remotes, "remote.git"), ["config", "http.receivepack", "true"]);
    git(cwd, ["init", "-q", "-b", "main"]);
    for (const [key, value] of [["user.name", "G3"], ["user.email", "g3@example.invalid"], ["commit.gpgSign", "false"]]) git(cwd, ["config", key!, value!]);
    await writeFile(join(cwd, "a.txt"), "a\n");
    git(cwd, ["add", "a.txt"]);
    git(cwd, ["commit", "-qm", "init"]);
    const url = `http://127.0.0.1:${remote.port}/remote.git`;
    git(cwd, ["remote", "add", "origin", url]);
    // A branch only the remote has, for the tracked checkout.
    git(cwd, ["push", "-q", join(remotes, "remote.git"), "main:refs/heads/feature"]);

    const network = [{ kind: "loopback", protocol: "tcp", port: remote.port, operation: "connect" }];
    const config = [{ path: join(cwd, ".git", "config"), kind: "file" }];
    const prefix = "GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 ";
    const escalated = (command: string, targets: Record<string, unknown>) => ({ command: prefix + command,
      sandbox_permissions: "require_escalated", justification: "Publish the branch to the local test remote", permission_targets: targets });
    const script: Step[] = [];
    const model: ModelRouter = { async *stream() {
      const step = script.shift() ?? { text: "done" };
      if ("text" in step) { yield { type: "text_delta", text: step.text }; yield { type: "finish", reason: "stop" }; return; }
      yield { type: "tool_call", name: "bash", input: step.input };
      yield { type: "finish", reason: "tool_use" };
    } };
    const reviews: string[] = [];
    let denyNext = false;
    const events: ChiliEvent[] = [];
    host = await createChiliHost({ cwd, chiliHome: join(root, "home"), model: "fake", modelRouter: model, permissionProfile: "auto-review",
      mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false, onEvent: (event) => { events.push(event); },
      reviewerModelRouter: { async *stream(input: ModelStreamInput) {
        reviews.push(JSON.stringify(input.messages));
        const decision = denyNext ? "deny" : "allow";
        denyNext = false;
        yield { type: "text_delta", text: JSON.stringify({ decision, reason: `fixture ${decision}` }) };
        yield { type: "finish", reason: "stop" };
      } } });
    const { sessionId } = await host.service.createSession();
    const run = async (...steps: Step[]) => {
      const before = events.length;
      script.push(...steps, { text: "ok" });
      expect((await host!.service.submitPrompt({ sessionId: sessionId as SessionId, text: "Publish the branch." })).status).toBe("completed");
      return events.slice(before).filter((event): event is Extract<ChiliEvent, { type: "tool.call_finished" }> => event.type === "tool.call_finished");
    };
    const output = (finished: Extract<ChiliEvent, { type: "tool.call_finished" }>) => `${finished.payload.output ?? ""}${finished.payload.error ?? ""}`;
    const remoteHead = () => { try { return git(join(remotes, "remote.git"), ["rev-parse", "refs/heads/main"]).trim(); } catch { return ""; } };
    const tracking = (branch: string) => { try { return git(cwd, ["config", `branch.${branch}.remote`]).trim(); } catch { return ""; } };

    // 1. In the sandbox the remote's port is closed: the push fails, nothing is reviewed or replayed.
    const [offline] = await run({ input: { command: `${prefix}git push origin main` } });
    expect(remoteHead()).toBe("");
    expect(reviews).toHaveLength(0);
    expect(remote.requests).toHaveLength(0);

    // 2. With exactly the loopback-connect increment the same push succeeds.
    const [pushed] = await run({ input: escalated("git push origin main", { network }) });
    expect(remoteHead()).toBe(git(cwd, ["rev-parse", "HEAD"]).trim());
    expect(reviews).toHaveLength(1);
    // The reviewer sees exactly the network increment as a grant.
    expect(reviews[0]).toContain(`允许此命令及其子进程连接 localhost:${remote.port}/TCP`);
    expect(reviews[0]).not.toContain("允许写入文件");

    // 3. push -u also writes branch tracking into .git/config: the network increment alone cannot.
    const [networkOnly] = await run({ input: escalated("git push -u origin main", { network }) });
    expect(output(networkOnly!)).toContain("could not lock config file .git/config");
    expect(tracking("main")).toBe("");

    // 4. A denied network + config increment runs nothing and is not replayed.
    denyNext = true;
    const requestsBefore = remote.requests.length;
    const [denied] = await run({ input: escalated("git push -u origin main", { network, write: config }) });
    expect(denied!.payload.status).toBe("failed");
    expect(denied!.payload.reviewDenialSource).toBe("model");
    expect(remote.requests).toHaveLength(requestsBefore);
    expect(tracking("main")).toBe("");

    // 5. Approved network + config increments: the push and the tracking config both land.
    const [tracked] = await run({ input: escalated("git push -u origin main", { network, write: config }) });
    expect(tracked!.payload.status).toBe("completed");
    expect(tracking("main")).toBe("origin");
    expect(reviews.at(-1)).toContain(`允许写入文件 ${join(cwd, ".git", "config")}`);

    // 6. Fetching the remote branch needs only the network increment (refs are Git working data).
    await run({ input: escalated("git fetch origin", { network }) });
    expect(git(cwd, ["rev-parse", "--verify", "refs/remotes/origin/feature"]).trim()).not.toBe("");

    // 7. A tracked checkout -b writes .git/config: refused in the sandbox, allowed with the config increment.
    const [sandboxed] = await run({ input: { command: `${prefix}git checkout -b feature-local origin/feature` } });
    expect(tracking("feature-local")).toBe("");
    // The hint names the exact config file the model may request; nothing was retried.
    expect(output(sandboxed!)).toContain(`write {path:"${join(cwd, ".git", "config")}",kind:"file"}`);
    const [checkedOut] = await run({ input: escalated("git checkout -b feature origin/feature", { write: config }) });
    expect(tracking("feature")).toBe("origin");
    expect(git(cwd, ["branch", "--show-current"]).trim()).toBe("feature");

    // 8. The config approval opens that file only: hooks and other control objects stay protected.
    const [scoped] = await run({ input: escalated("git config chili.g3 yes; touch .git/hooks/pre-push; echo x > .git/HEAD.extra", { write: config }) });
    expect(output(scoped!)).toContain("Operation not permitted");
    expect(git(cwd, ["config", "chili.g3"]).trim()).toBe("yes");
    // The card and the reviewer are told a config write can move hooks or include files.
    expect(reviews.at(-1)).toContain("允许修改 Git 配置，这可能改变钩子或包含文件的位置");
    // Moving the hooks is reported to the user and the model after the tree ends.
    const [moved] = await run({ input: escalated("git config core.hooksPath hooks-elsewhere", { write: config }) });
    expect(output(moved!)).toContain("[host] This command changed Git configuration");
    expect(output(moved!)).toContain("core.hookspath");
    expect(output(scoped!)).not.toContain("[host]");
    expect(await Bun.file(join(cwd, ".git", "hooks", "pre-push")).exists()).toBe(false);
  } finally {
    remote.stop();
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

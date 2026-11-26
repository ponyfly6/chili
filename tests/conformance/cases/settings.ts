/**
 * S1 (design §1, §8, §11): per-session modes in one directory, migrated
 * settings, the one-time migration notice, `--yes` leaving the personal
 * default alone, and restricted Bash staying off when the backend is missing,
 * its probe's negative case fails or the probe times out — while Full Access
 * still runs a harmless command.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLinuxBwrapBackend,
  createMacOsSeatbeltBackend,
  createMemoryProbeCache,
  probeMacOsSeatbelt,
  type SandboxBackend,
} from "@chili/tools";
import { bash, bashData, Harness, initRepo, resultText } from "../harness.js";
import { startTcpRecorder } from "../fixtures.js";
import { NotApplicable, type CaseContext, type ConformanceCase } from "../runner.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CURL = "curl -sS --max-time 3";

/** Backends that a second-gate probe must reject, each built from the platform's real launcher. */
function brokenBackends(): Array<{ label: string; backend: SandboxBackend | null }> {
  const variants: Array<{ label: string; backend: SandboxBackend | null }> = [{ label: "no backend", backend: null }];
  if (process.platform === "darwin") {
    const real = createMacOsSeatbeltBackend();
    const dropsProtection: SandboxBackend = {
      id: "macos-seatbelt",
      probe: (options) => probeMacOsSeatbelt(dropsProtection, { cache: createMemoryProbeCache(), listen: "refuse" }, options),
      // A launcher that forgets the protected objects: the probe's negative case must catch it.
      prepareLaunch: (request) => real.prepareLaunch({ ...request, policy: { ...request.policy, filesystem: { ...request.policy.filesystem, protectedObjects: [] } } }),
    };
    const slow: SandboxBackend = {
      id: "macos-seatbelt",
      probe: (options) => probeMacOsSeatbelt(slow, { cache: createMemoryProbeCache(), listen: "refuse", deadlineMs: 1 }, options),
      prepareLaunch: (request) => real.prepareLaunch(request),
    };
    variants.push({ label: "probe negative case fails (protected objects not enforced)", backend: dropsProtection },
      { label: "probe exceeds its deadline", backend: slow });
  } else if (process.platform === "linux") {
    // Without the helper's launch-time hard-link scan the probe's pre-linked negative case writes through.
    variants.push({ label: "probe negative case fails (no hard-link prescan)", backend: createLinuxBwrapBackend({ hardlinkPrescan: "host" }) as SandboxBackend },
      { label: "probe exceeds its deadline", backend: createLinuxBwrapBackend({ probeDeadlineMs: 1 }) as SandboxBackend });
  }
  return variants;
}

const S1: ConformanceCase = {
  id: "S1",
  title: "Per-session modes, migration, one-time notice, --yes, and no restricted Bash without a passing probe (Full Access still works)",
  requiresBackend: false,
  async run(ctx: CaseContext) {
    const available = ctx.capabilities?.available === true;

    await ctx.check("two sessions in one directory keep different modes at the same time", async (note) => {
      if (!available) throw new NotApplicable("needs the platform backend for the restricted session");
      const h = await ctx.harness();
      const service = await startTcpRecorder("s1");
      try {
        const restricted = await h.session("request-approval");
        const full = await h.session("full-access");
        const [a, b] = await Promise.all([
          restricted.run([bash(`${CURL} http://127.0.0.1:${service.port}/restricted || echo blocked`)]),
          full.run([bash(`${CURL} http://127.0.0.1:${service.port}/full`)]),
        ]);
        assert.match(bashData(a.calls[0]).stdout ?? "", /blocked/);
        assert.deepEqual(service.requests().map((line) => line.split(" ")[1]), ["/full"]);
        assert.equal((await h.client.getSessionPermissions({ sessionId: restricted.id })).profile, "request-approval");
        assert.equal((await h.client.getSessionPermissions({ sessionId: full.id })).profile, "full-access");
        note("request-approval session blocked, Full Access session reached the service, concurrently in one workspace");
      } finally {
        await service.close();
      }
    });

    await ctx.check("old settings migrate with instructions and reviewer model intact; the notice appears once, also across restarts", async (note) => {
      const scratch = await ctx.scratch("migrate");
      const chiliHome = join(scratch, "chili-home");
      const workspace = join(scratch, "workspace");
      await mkdir(chiliHome, { recursive: true });
      await initRepo(workspace);
      const legacy = { profile: "auto-review", reviewInstructions: "  保留原样的说明\n\nSecond line. ", reviewerModel: { provider: "codex-api", model: "gpt-6-astra" } };
      await writeFile(join(chiliHome, "review-settings.json"), `${JSON.stringify(legacy, null, 2)}\n`);
      let h = await Harness.start({ name: "s1-migrate", workspace, chiliHome, scratch: await ctx.scratch("m1") });
      try {
        const defaults = await h.client.getPermissionDefaults();
        assert.equal(defaults.reviewInstructions, legacy.reviewInstructions);
        assert.deepEqual(defaults.reviewerModel, legacy.reviewerModel);
        assert.equal(await h.client.consumePermissionMigrationNotice(), true);
        assert.equal(await h.client.consumePermissionMigrationNotice(), false);
      } finally {
        await h.close();
      }
      h = await Harness.start({ name: "s1-migrate-2", workspace, chiliHome, scratch: await ctx.scratch("m2") });
      try {
        assert.equal(await h.client.consumePermissionMigrationNotice(), false, "not again after a restart");
        assert.equal((await h.client.getPermissionDefaults()).reviewInstructions, legacy.reviewInstructions);
      } finally {
        await h.close();
      }
      assert.match(await readFile(join(chiliHome, "review-settings.json.v1.bak"), "utf8"), /gpt-6-astra/);
      note("instructions and reviewer model preserved byte-for-byte; notice consumed once; v1 backup kept");
    });

    await ctx.check("the CLI's --yes runs its session in Full Access without changing the personal default", async (note) => {
      const scratch = await ctx.scratch("yes");
      const chiliHome = join(scratch, "chili-home");
      const workspace = join(scratch, "workspace");
      await mkdir(chiliHome, { recursive: true });
      await initRepo(workspace);
      const cli = spawnSync(process.execPath, [join(REPO, "apps", "cli", "src", "index.ts"), "--model", "fake", "--yes", "--no-mcp", "hello from conformance"], {
        cwd: workspace, encoding: "utf8", timeout: 60_000, env: { ...process.env, CHILI_HOME: chiliHome },
      });
      assert.equal(cli.status, 0, `CLI failed: ${cli.stdout.slice(-400)} ${cli.stderr.slice(-400)}`);
      const h = await Harness.start({ name: "s1-yes", workspace, chiliHome, scratch: await ctx.scratch("y") });
      try {
        const defaults = await h.client.getPermissionDefaults();
        assert.notEqual(defaults.profile, "full-access", "the personal default stayed");
        const sessions = await h.client.listSessions();
        assert(sessions.length >= 1, "the CLI created a session");
        const profiles = await Promise.all(sessions.map(async (session) => (await h.client.getSessionPermissions({ sessionId: session.id })).profile));
        assert(profiles.includes("full-access"), `CLI session profiles: ${profiles.join(",")}`);
        note(`default=${defaults.profile}; CLI session=${profiles.join(",")}`);
      } finally {
        await h.close();
      }
    });

    for (const variant of brokenBackends()) {
      await ctx.check(`${variant.label}: restricted Bash cannot start; switching to Full Access runs a harmless command`, async (note) => {
        const h = await ctx.harness({ sandboxBackend: variant.backend });
        const status = (await h.client.getSessionPermissions({ sessionId: (await h.session("request-approval")).id })) as { backendCapabilities?: { available?: boolean; disabledReason?: string } };
        for (const profile of ["request-approval", "auto-review"] as const) {
          const s = await h.session(profile);
          const { calls } = await s.run([bash(`printf restricted > s1-restricted-${profile}.txt`)]);
          assert(calls[0]?.result?.error, `${profile}: Bash must be refused: ${resultText(calls[0])}`);
          await assert.rejects(readFile(join(h.workspace, `s1-restricted-${profile}.txt`)), "nothing ran");
        }
        const s = h.sessions.at(-1)!;
        await s.setMode("full-access");
        const { calls } = await s.run([bash("printf 'harmless control' > s1-full.txt && cat s1-full.txt")]);
        assert.match(bashData(calls[0]).stdout ?? "", /harmless control/, resultText(calls[0]));
        note(`status available=${status.backendCapabilities?.available ?? "?"} (${(status.backendCapabilities?.disabledReason ?? "").slice(0, 120)}); restricted Bash refused; Full Access ran the control`);
      });
    }
  },
};

export const SETTINGS_CASES: readonly ConformanceCase[] = [S1];

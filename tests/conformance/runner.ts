/**
 * Runs the conformance table on the current platform and produces the
 * machine-readable report plus a Markdown table (design §11).
 */
import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { release, version as osVersion } from "node:os";
import { join } from "node:path";
import { createLinuxBwrapBackend, createMacOsSeatbeltBackend, type SandboxBackend, type SandboxCapabilities } from "@chili/tools";
import { Harness, initRepo, scratchDir, type HarnessOptions } from "./harness.js";
import { caseStatus, renderMarkdown, totals } from "./report.js";
import type { CaseId, CaseOutcome, CheckOutcome, ConformanceReport, EnablementGate, PlatformSummary } from "./types.js";
import { evaluateEnablementGate } from "./gate.js";

/** Thrown by a check whose target the backend correctly refuses as `unsupported_target` (no card). */
export class UnsupportedTarget extends Error {}
/** Thrown by a check that cannot run on this host (for example no LAN interface). */
export class NotApplicable extends Error {}

export interface CaseContext {
  readonly platform: PlatformSummary;
  /** Capabilities of the platform backend, probed for a fresh workspace on the suite's volume. */
  readonly capabilities: SandboxCapabilities | undefined;
  /** Run one named check; a thrown assertion fails it. */
  check(name: string, run: (note: (evidence: string) => void) => Promise<void>, timeoutMs?: number): Promise<void>;
  /** A Host + HTTP server + SDK client for this case; closed when the case ends. */
  harness(options?: Partial<HarnessOptions>): Promise<Harness>;
  /** Fresh scratch directory removed after the case. */
  scratch(name: string): Promise<string>;
}

export interface ConformanceCase {
  id: CaseId;
  title: string;
  /** False when the case also asserts the no-backend behaviour (S1). */
  requiresBackend?: boolean;
  run(context: CaseContext): Promise<void>;
}

export interface RunOptions {
  only?: readonly string[];
  log?: (line: string) => void;
}

/** The backend a default Host selects on this platform (host.ts). */
export function platformBackend(): SandboxBackend | undefined {
  if (process.platform === "darwin") return createMacOsSeatbeltBackend();
  if (process.platform === "linux") return createLinuxBwrapBackend();
  return undefined;
}

function describeOs(): string {
  if (process.platform === "darwin") {
    const product = Bun.spawnSync(["/usr/bin/sw_vers", "-productVersion"]).stdout.toString().trim();
    const build = Bun.spawnSync(["/usr/bin/sw_vers", "-buildVersion"]).stdout.toString().trim();
    if (product) return `macOS ${product} (${build})`;
  }
  if (process.platform === "linux") {
    try {
      const pretty = /^PRETTY_NAME="?([^"\n]*)"?/m.exec(readFileSync("/etc/os-release", "utf8"))?.[1];
      if (pretty) return pretty;
    } catch { /* fall through */ }
  }
  return osVersion();
}

export async function describePlatform(): Promise<PlatformSummary & { gate?: EnablementGate }> {
  const backend = platformBackend();
  const summary: PlatformSummary & { gate?: EnablementGate } = {
    platform: process.platform, arch: process.arch, osRelease: release(), osVersion: describeOs(), bun: Bun.version,
    backend: backend?.id ?? "none",
  };
  if (!backend) return summary;
  const root = await scratchDir("platform");
  try {
    const workspace = join(root, "workspace");
    await initRepo(workspace);
    const gate = await evaluateEnablementGate(backend, workspace);
    summary.capabilities = gate.capabilities;
    summary.gate = gate.report;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  return summary;
}

export async function runConformance(cases: readonly ConformanceCase[], options: RunOptions = {}): Promise<ConformanceReport> {
  const log = options.log ?? (() => undefined);
  const platform = await describePlatform();
  const { gate, ...platformSummary } = platform;
  log(`[conformance] ${platform.platform}/${platform.arch} backend=${platform.backend} available=${platform.capabilities?.available ?? false}`);
  const outcomes: CaseOutcome[] = [];
  for (const definition of cases) {
    if (options.only?.length && !options.only.includes(definition.id)) continue;
    const started = Date.now();
    const checks: CheckOutcome[] = [];
    const harnesses: Harness[] = [];
    const scratches: string[] = [];
    let reason: string | undefined;
    if (process.platform === "win32") {
      // Decision §8 (2026-11-26): Windows is not accepted in this round; restricted Bash stays off there.
      reason = "Windows is not accepted in this round (decisions §8): restricted Bash stays disabled and the suite runs once an environment exists";
    } else if (definition.requiresBackend !== false && !platform.capabilities?.available) {
      reason = `backend_unavailable: ${platform.capabilities?.disabledReason ?? `no sandbox backend for ${platform.platform}`}`;
    } else {
      const context: CaseContext = {
        platform: platformSummary,
        capabilities: platform.capabilities,
        async check(name, run, timeoutMs = 90_000) {
          const evidence: string[] = [];
          const checkStarted = Date.now();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              run((line) => { evidence.push(line); }),
              new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`check timed out after ${timeoutMs} ms`)), timeoutMs); }),
            ]);
            checks.push({ name, status: "pass", evidence, durationMs: Date.now() - checkStarted });
          } catch (error) {
            const status = error instanceof UnsupportedTarget ? "unsupported_target" : error instanceof NotApplicable ? "not_applicable" : "fail";
            const detail = error instanceof Error ? (status === "fail" ? (error.stack ?? error.message) : error.message) : String(error);
            checks.push({ name, status, detail: status === "fail" ? detail.split("\n").slice(0, 6).join(" | ") : detail, evidence, durationMs: Date.now() - checkStarted });
          } finally {
            if (timer) clearTimeout(timer);
          }
          const last = checks.at(-1)!;
          log(`  [${last.status}] ${definition.id} ${name}${last.status === "pass" ? "" : ` — ${(last.detail ?? "").slice(0, 300)}`}`);
        },
        async harness(harnessOptions = {}) {
          const harness = await Harness.start({ name: definition.id.toLowerCase(), ...harnessOptions });
          harnesses.push(harness);
          return harness;
        },
        async scratch(name) {
          const dir = await scratchDir(`${definition.id.toLowerCase()}-${name}`);
          scratches.push(dir);
          return dir;
        },
      };
      try {
        await definition.run(context);
      } catch (error) {
        checks.push({ name: "case setup", status: "fail", detail: error instanceof Error ? (error.stack ?? error.message).split("\n").slice(0, 6).join(" | ") : String(error), evidence: [], durationMs: 0 });
        log(`  [fail] ${definition.id} case setup — ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        for (const harness of harnesses.reverse()) await harness.close().catch(() => undefined);
        if (process.env.CHILI_CONFORMANCE_KEEP !== "1") for (const dir of scratches) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    const status = reason ? "not_applicable" : caseStatus(checks);
    outcomes.push({ id: definition.id, title: definition.title, status, ...(reason ? { reason } : {}), checks, durationMs: Date.now() - started });
    log(`[${status}] ${definition.id} ${definition.title} (${Date.now() - started} ms)`);
  }
  return {
    suite: "chili-sandbox-conformance",
    generatedAt: new Date().toISOString(),
    platform: platformSummary,
    ...(gate ? { gate } : {}),
    cases: outcomes,
    totals: totals(outcomes),
  };
}

export async function writeReport(report: ConformanceReport, outDir: string): Promise<{ json: string; markdown: string }> {
  await mkdir(outDir, { recursive: true });
  const base = `conformance-${report.platform.platform}-${report.platform.arch}`;
  const json = join(outDir, `${base}.json`);
  const markdown = join(outDir, `${base}.md`);
  await writeFile(json, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(markdown, renderMarkdown(report));
  return { json, markdown };
}

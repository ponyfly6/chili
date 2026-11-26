/**
 * `bun test` entry for the sandbox conformance table (design §11): one test
 * per case on this platform's real backend. Opt in with
 * CHILI_SANDBOX_CONFORMANCE=1 (about two minutes of real sandbox launches);
 * CHILI_REQUIRE_SANDBOX_CONFORMANCE=1 also opts in and turns a missing backend
 * into a failure (CI on macOS and Linux). Without a usable backend every case
 * is skipped with the reason. The bun test preload already points HOME and
 * CHILI_HOME at a temporary root. `bun run conformance` writes the report.
 */
import { expect, test } from "bun:test";
import { assertNotRealHome } from "./isolation.js";
import { describePlatform, runConformance } from "./runner.js";
import { CONFORMANCE_CASES } from "./table.js";

assertNotRealHome({ HOME: process.env.HOME, CHILI_HOME: process.env.CHILI_HOME });
const required = process.env.CHILI_REQUIRE_SANDBOX_CONFORMANCE === "1";
const enabled = required || process.env.CHILI_SANDBOX_CONFORMANCE === "1";
const platform = enabled ? await describePlatform() : undefined;
const available = platform?.capabilities?.available === true && process.platform !== "win32";
const reason = !enabled ? "set CHILI_SANDBOX_CONFORMANCE=1 to run the sandbox conformance table"
  : process.platform === "win32" ? "Windows is not accepted in this round (decisions §8)"
  : platform?.capabilities?.disabledReason ?? `no sandbox backend for ${process.platform}`;

test.if(required && !available)(`CHILI_REQUIRE_SANDBOX_CONFORMANCE=1 needs the ${platform?.backend ?? "platform"} backend`, () => {
  throw new Error(`sandbox backend unavailable: ${reason}`);
});

for (const definition of CONFORMANCE_CASES) {
  const runs = enabled && (available || definition.requiresBackend === false);
  test.skipIf(!runs)(`${definition.id} ${definition.title}${runs ? "" : ` (skipped: ${reason})`}`, async () => {
    const report = await runConformance([definition]);
    const outcome = report.cases[0]!;
    const failures = outcome.checks.filter((check) => check.status === "fail").map((check) => `${check.name}: ${check.detail}`);
    expect(failures).toEqual([]);
  }, 240_000);
}

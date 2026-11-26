/**
 * `bun run conformance [--out DIR] [--only F1,N2]`: run the sandbox
 * conformance table on this platform and write
 * `conformance-<platform>-<arch>.{json,md}` to DIR (default
 * `./conformance-results`). Exit status 1 when any case fails, or when
 * CHILI_REQUIRE_SANDBOX_CONFORMANCE=1 and the platform backend is unavailable.
 */
import { isolateHome } from "./isolation.js";

const isolated = isolateHome();
const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
};
const outDir = option("--out") ?? "conformance-results";
const only = option("--only")?.split(",").map((id) => id.trim()).filter(Boolean);

try {
  // Imported only after HOME and CHILI_HOME point at the temporary root.
  const { runConformance, writeReport } = await import("./runner.js");
  const { CONFORMANCE_CASES } = await import("./table.js");
  const report = await runConformance(CONFORMANCE_CASES, { ...(only ? { only } : {}), log: (line) => console.log(line) });
  const written = await writeReport(report, outDir);
  const t = report.totals;
  console.log(`\n[conformance] ${t.pass} pass, ${t.fail} fail, ${t.unsupported_target} unsupported_target, ${t.not_applicable} not_applicable`);
  console.log(`[conformance] wrote ${written.json} and ${written.markdown}`);
  const backendMissing = !report.platform.capabilities?.available;
  if (t.fail > 0) process.exitCode = 1;
  if (backendMissing && process.env.CHILI_REQUIRE_SANDBOX_CONFORMANCE === "1") {
    console.error(`[conformance] CHILI_REQUIRE_SANDBOX_CONFORMANCE=1 but the ${report.platform.backend} backend is unavailable: ${report.platform.capabilities?.disabledReason ?? "no backend"}`);
    process.exitCode = 1;
  }
} finally {
  isolated.cleanup();
}
// The report is written and every Host closed; do not wait for stray handles of killed fixtures.
process.exit(process.exitCode ?? 0);

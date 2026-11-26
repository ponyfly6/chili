import type { CaseOutcome, ConformanceReport, ConformanceStatus } from "./types.js";

const LABEL: Record<ConformanceStatus, string> = {
  pass: "pass",
  fail: "FAIL",
  not_applicable: "not_applicable",
  unsupported_target: "unsupported_target",
};

/** Case status from its checks: any failure fails; otherwise a pass wins over refusals and n/a. */
export function caseStatus(checks: CaseOutcome["checks"]): ConformanceStatus {
  if (checks.some((check) => check.status === "fail")) return "fail";
  if (checks.some((check) => check.status === "pass")) return "pass";
  if (checks.some((check) => check.status === "unsupported_target")) return "unsupported_target";
  return "not_applicable";
}

export function totals(cases: readonly CaseOutcome[]): Record<ConformanceStatus, number> {
  const counts: Record<ConformanceStatus, number> = { pass: 0, fail: 0, not_applicable: 0, unsupported_target: 0 };
  for (const item of cases) counts[item.status] += 1;
  return counts;
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** One row per case; refused optional targets and n/a checks are named next to the verdict. */
export function renderMarkdown(report: ConformanceReport): string {
  const { platform, gate } = report;
  const lines: string[] = [];
  lines.push(`# Sandbox conformance — ${platform.platform} ${platform.arch}`);
  lines.push("");
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- OS: ${platform.osVersion} (${platform.osRelease}); Bun ${platform.bun}`);
  lines.push(`- Backend: ${platform.backend}${platform.capabilities ? ` — ${platform.capabilities.version}, available=${platform.capabilities.available}` : ""}`);
  if (platform.capabilities?.disabledReason) lines.push(`- Disabled: ${platform.capabilities.disabledReason}`);
  if (gate) {
    lines.push(`- Second gate (workspace volume ${gate.probedVolume ?? "?"}, ${gate.durationMs} ms): ${gate.available ? "enabled" : `disabled — ${gate.disabledReason ?? "unknown"}`}`);
    lines.push(`  - required: ${Object.entries(gate.required).map(([key, value]) => `${key}=${value}`).join(", ")}`);
    lines.push(`  - optional: ${Object.entries(gate.optional).map(([key, value]) => `${key}=${value}`).join(", ")}`);
  }
  const t = report.totals;
  lines.push(`- Totals: ${t.pass} pass, ${t.fail} fail, ${t.unsupported_target} unsupported_target, ${t.not_applicable} not_applicable`);
  lines.push("");
  lines.push("| Case | Result | Checks | Evidence / notes |");
  lines.push("|---|---|---|---|");
  for (const item of report.cases) {
    const passed = item.checks.filter((check) => check.status === "pass").length;
    const notes: string[] = [];
    if (item.reason) notes.push(item.reason);
    for (const check of item.checks) {
      if (check.status === "fail") notes.push(`FAIL ${check.name}: ${clip(check.detail ?? "", 220)}`);
      else if (check.status === "unsupported_target") notes.push(`unsupported_target ${check.name}${check.detail ? ` (${clip(check.detail, 140)})` : ""}`);
      else if (check.status === "not_applicable") notes.push(`n/a ${check.name}${check.detail ? ` (${clip(check.detail, 140)})` : ""}`);
    }
    const evidence = item.checks.flatMap((check) => check.status === "pass" ? check.evidence.slice(0, 1) : []).slice(0, 3);
    lines.push(`| ${item.id} ${cell(item.title)} | ${LABEL[item.status]} | ${passed}/${item.checks.length} | ${cell([...notes, ...evidence].map((note) => clip(note, 260)).join("; "))} |`);
  }
  lines.push("");
  lines.push("## Checks");
  for (const item of report.cases) {
    lines.push("");
    lines.push(`### ${item.id} — ${item.title} (${LABEL[item.status]}, ${item.durationMs} ms)`);
    for (const check of item.checks) {
      lines.push(`- [${LABEL[check.status]}] ${check.name}${check.detail ? ` — ${cell(clip(check.detail, 400))}` : ""}`);
      for (const evidence of check.evidence) lines.push(`  - ${cell(clip(evidence, 300))}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

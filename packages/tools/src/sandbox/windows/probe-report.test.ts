import { describe, expect, test } from "bun:test";
import {
  capabilitiesFromWindowsProbe,
  parseWindowsHelperProbe,
  unavailableWindowsCapabilities,
  WINDOWS_HELPER_FEATURES,
  WINDOWS_HELPER_PROBE_SCHEMA,
} from "./probe-report.js";

function supportedProbeJson(overrides: Record<string, unknown> = {}, features: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: WINDOWS_HELPER_PROBE_SCHEMA,
    helperVersion: "0.1.0",
    osBuild: "10.0.26100",
    available: true,
    features: { ...Object.fromEntries(WINDOWS_HELPER_FEATURES.map((feature) => [feature, "supported"])), ...features },
    checks: [{ id: "A1", status: "pass", summary: "write-restricted token holds" }],
    ...overrides,
  });
}

describe("parseWindowsHelperProbe", () => {
  test("accepts a complete report", () => {
    const parsed = parseWindowsHelperProbe(supportedProbeJson());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.features.wslLaunchBlock).toBe("supported");
    expect(parsed.report.checks).toEqual([{ id: "A1", status: "pass", summary: "write-restricted token holds" }]);
  });

  test.each([
    ["not json", "{"],
    ["array", "[]"],
    ["wrong schema", supportedProbeJson({ schema: "chili.windows-helper.probe/v0" })],
    ["missing version", supportedProbeJson({ helperVersion: "" })],
    ["missing osBuild", supportedProbeJson({ osBuild: 1 })],
    ["string available", supportedProbeJson({ available: "true" })],
    ["features not an object", supportedProbeJson({ features: [] })],
  ])("rejects %s", (_name, stdout) => {
    expect(parseWindowsHelperProbe(stdout).ok).toBe(false);
  });

  test("turns missing or invalid feature values into unknown", () => {
    const parsed = parseWindowsHelperProbe(supportedProbeJson({}, { lan: "yes", processTree: undefined }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.features.lan).toBe("unknown");
    expect(parsed.report.features.processTree).toBe("unknown");
  });

  test("bounds untrusted text and drops malformed checks", () => {
    const parsed = parseWindowsHelperProbe(supportedProbeJson({
      helperVersion: `1\u0000${"x".repeat(500)}`,
      checks: [{ id: "ok", status: "weird", summary: 5 }, "junk", { status: "pass" }],
    }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.helperVersion.length).toBeLessThanOrEqual(100);
    expect(parsed.report.helperVersion).not.toContain("\u0000");
    expect(parsed.report.checks).toEqual([{ id: "ok", status: "unknown", summary: "" }]);
  });
});

describe("capabilitiesFromWindowsProbe", () => {
  const parse = (json: string) => {
    const parsed = parseWindowsHelperProbe(json);
    if (!parsed.ok) throw new Error(parsed.reason);
    return parsed.report;
  };

  test("enables only when the helper is available and every mandatory feature is supported", () => {
    const capabilities = capabilitiesFromWindowsProbe(parse(supportedProbeJson({}, { unixSocketPath: "partial", lan: "unsupported" })));
    expect(capabilities).toMatchObject({
      backend: "windows-helper",
      version: "windows-helper/0.1.0; os 10.0.26100",
      available: true,
    });
    expect(capabilities.disabledReason).toBeUndefined();
    expect(capabilities.features.unixSocketPath).toBe("partial");
    expect(Object.keys(capabilities.features)).not.toContain("wslLaunchBlock");
  });

  test.each(["partial", "unknown", "unsupported"])("a %s mandatory feature disables restricted Bash", (status) => {
    const capabilities = capabilitiesFromWindowsProbe(parse(supportedProbeJson({}, { runtimeHardlinkBlock: status, wslLaunchBlock: status })));
    expect(capabilities.available).toBe(false);
    expect(capabilities.disabledReason).toContain(`runtimeHardlinkBlock=${status}`);
    expect(capabilities.disabledReason).toContain(`wslLaunchBlock=${status}`);
  });

  test("the helper's own available:false wins even with supported features", () => {
    const capabilities = capabilitiesFromWindowsProbe(parse(supportedProbeJson({ available: false, disabledReason: "install step missing" })));
    expect(capabilities).toMatchObject({ available: false, disabledReason: "install step missing" });
  });

  test("unavailableWindowsCapabilities fills every feature", () => {
    const capabilities = unavailableWindowsCapabilities("nope", "unsupported");
    expect(capabilities.available).toBe(false);
    expect(new Set(Object.values(capabilities.features))).toEqual(new Set(["unsupported"]));
  });
});

describe("contract with native/windows-sandbox/helper", () => {
  // Verbatim output of `chili-windows-helper probe --json` (prototype, Windows build); keep in sync
  // with native/windows-sandbox/helper/src/probe.rs#prototype_report.
  const PROTOTYPE_REPORT = '{"schema":"chili.windows-helper.probe/v1","helperVersion":"0.0.0","osBuild":"10.0.26100.2314","available":false,"disabledReason":"prototype helper: token, ACL, WFP and Job boundaries are not implemented; qualify a design with native/windows-sandbox/spike first","features":{"readAll":"unknown","writeRoots":"unknown","protectedObjects":"unknown","hardlinkPrescan":"unknown","runtimeHardlinkBlock":"unknown","offlineByDefault":"unknown","loopbackConnect":"unknown","loopbackListen":"unknown","unixSocketPath":"unknown","lan":"unknown","internetViaProxy":"unknown","processTree":"unknown","wslLaunchBlock":"unknown","namedPipeIsolation":"unknown"},"checks":[{"id":"launch-guard","status":"partial","summary":"WSL launcher classification and Job-based termination are prototyped; termination is post-creation and therefore racy"}]}';

  test("the prototype helper's report parses and keeps restricted Bash disabled", () => {
    const parsed = parseWindowsHelperProbe(PROTOTYPE_REPORT);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.checks[0]?.status).toBe("partial");
    const capabilities = capabilitiesFromWindowsProbe(parsed.report);
    expect(capabilities.available).toBe(false);
    expect(capabilities.disabledReason).toContain("prototype helper");
    expect(capabilities.disabledReason).toContain("wslLaunchBlock=unknown");
    expect(capabilities.version).toBe("windows-helper/0.0.0; os 10.0.26100.2314");
  });
});

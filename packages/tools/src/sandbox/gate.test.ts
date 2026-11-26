import { expect, test } from "bun:test";
import type { SandboxCapabilities } from "./contract.js";
import {
  applySandboxEnablementRule,
  blockingSandboxFeatures,
  OPTIONAL_SANDBOX_FEATURES,
  REQUIRED_SANDBOX_FEATURES,
  withSandboxProbeDeadline,
} from "./gate.js";

const supported: SandboxCapabilities = {
  backend: "linux-bwrap", version: "test", available: true,
  features: {
    readAll: "supported", writeRoots: "supported", protectedObjects: "supported", hardlinkPrescan: "supported",
    runtimeHardlinkBlock: "supported", offlineByDefault: "supported", loopbackConnect: "supported", loopbackListen: "supported",
    loopbackUdp: "unsupported", unixSocketPath: "supported", lan: "unsupported", internetViaProxy: "supported", processTree: "supported",
  },
};

test("every feature is either required or optional, never both", () => {
  const all = Object.keys(supported.features).sort();
  expect([...REQUIRED_SANDBOX_FEATURES, ...OPTIONAL_SANDBOX_FEATURES].map(String).sort()).toEqual(all);
  expect(REQUIRED_SANDBOX_FEATURES.filter((feature) => (OPTIONAL_SANDBOX_FEATURES as readonly string[]).includes(feature))).toEqual([]);
});

test("a required feature that is partial, unsupported or unknown disables restricted Bash", () => {
  for (const status of ["partial", "unsupported", "unknown"] as const) {
    for (const feature of REQUIRED_SANDBOX_FEATURES) {
      const result = applySandboxEnablementRule({ ...supported, features: { ...supported.features, [feature]: status } });
      expect(result.available).toBe(false);
      expect(result.disabledReason).toContain(`${feature}=${status}`);
    }
  }
});

test("optional features that are partial or unsupported keep the backend available", () => {
  for (const feature of OPTIONAL_SANDBOX_FEATURES) {
    for (const status of ["partial", "unsupported", "unknown"] as const) {
      expect(applySandboxEnablementRule({ ...supported, features: { ...supported.features, [feature]: status } }).available).toBe(true);
    }
  }
  expect(blockingSandboxFeatures(supported.features)).toEqual([]);
});

test("a backend that reported itself unavailable stays unavailable and keeps its reason", () => {
  const result = applySandboxEnablementRule({ ...supported, available: false, disabledReason: "launch failed" });
  expect(result).toMatchObject({ available: false, disabledReason: "launch failed" });
});

test("a probe past its deadline is aborted and reported unavailable with unknown features", async () => {
  let aborted = false;
  const result = await withSandboxProbeDeadline("linux-bwrap", "v", 30, undefined, (signal) => new Promise(() => {
    signal.addEventListener("abort", () => { aborted = true; });
  }));
  expect(result.available).toBe(false);
  expect(result.disabledReason).toContain("did not finish");
  expect(Object.values(result.features).every((status) => status === "unknown")).toBe(true);
  expect(aborted).toBe(true);
  expect(await withSandboxProbeDeadline("linux-bwrap", "v", 1_000, undefined, async () => supported)).toBe(supported);
});

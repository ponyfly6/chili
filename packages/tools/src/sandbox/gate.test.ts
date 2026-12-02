import { expect, test } from "bun:test";
import type { SandboxCapabilities } from "./contract.js";
import {
  applySandboxEnablementRule,
  blockingSandboxFeatures,
  sandboxFeatureRequirements,
  sandboxProbeVolumes,
  weakerSandboxCapabilities,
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

for (const backend of ["macos-seatbelt", "linux-bwrap", "windows-helper"] as const) {
  const { required, optional } = sandboxFeatureRequirements(backend);

  test(`${backend} classifies each feature once and requires runtime link denial`, () => {
    expect(Object.keys(supported.features).sort()).toEqual([...required, ...optional].sort());
    expect(required).toContain("runtimeHardlinkBlock");
    expect(required.includes("hardlinkPrescan")).toBe(backend !== "macos-seatbelt");
  });

  test(`${backend} disables restricted Bash if a required feature is partial, unsupported or unknown`, () => {
    for (const status of ["partial", "unsupported", "unknown"] as const) {
      for (const feature of required) {
        const result = applySandboxEnablementRule({ ...supported, backend, features: { ...supported.features, [feature]: status } });
        expect(result.available).toBe(false);
        expect(result.disabledReason).toContain(`${feature}=${status}`);
      }
    }
  });

  test(`${backend} stays available with partial, unsupported or unknown optional features`, () => {
    for (const feature of optional) {
      for (const status of ["partial", "unsupported", "unknown"] as const) {
        expect(applySandboxEnablementRule({ ...supported, backend, features: { ...supported.features, [feature]: status } }).available).toBe(true);
      }
    }
    expect(blockingSandboxFeatures({ ...supported, backend })).toEqual([]);
  });
}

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

test("the second gate probes the workspace volume, and .chili's volume too when it lies elsewhere (round 6 §4)", async () => {
  const { mkdtemp, mkdir, realpath, rm, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await realpath(await mkdtemp(join(tmpdir(), "chili-gate-volumes-")));
  try {
    const same = join(root, "same");
    await mkdir(join(same, ".chili"), { recursive: true });
    expect(sandboxProbeVolumes(same).bases).toEqual([join(same, ".chili")]);
    // `.chili` resolving to another volume (devfs here): the workspace volume is probed in a transient directory too.
    const other = join(root, "other");
    await mkdir(other);
    await symlink("/dev", join(other, ".chili"));
    const volumes = sandboxProbeVolumes(other);
    expect(volumes.bases).toEqual([join(other, ".chili-sandbox-probe"), join(other, ".chili")]);
    expect(volumes.key).toContain("+");
  } finally { await rm(root, { recursive: true, force: true }); }
  // Two probes combine to the weaker one.
  const partial = { ...supported, features: { ...supported.features, loopbackListen: "unsupported" as const } };
  expect(weakerSandboxCapabilities(supported, partial).features.loopbackListen).toBe("unsupported");
  expect(weakerSandboxCapabilities(supported, { ...supported, available: false, disabledReason: "x" }).available).toBe(false);
});

import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { releaseDirectory, targets, version } from "./config.js";
import { assertStaticHelper, isLinuxReleaseTarget, LINUX_HELPER_NAME } from "./linux-helper.js";

/**
 * Linux archives must carry a static, 0755 helper beside `chili`, and the CLI
 * must find it and pass the real sandbox probe. The probe needs bubblewrap and
 * unprivileged user namespaces, so it runs natively on Linux hosts, or in
 * `$CHILI_RELEASE_SMOKE_SANDBOX_IMAGE` (an image with bwrap) under an
 * unconfined seccomp/AppArmor profile; otherwise it is skipped with the reason.
 */
const sandboxImage = process.env.CHILI_RELEASE_SMOKE_SANDBOX_IMAGE;

async function checkPackagedHelper(target: string, directory: string): Promise<void> {
  if (!isLinuxReleaseTarget(target)) return;
  const helper = resolve(directory, LINUX_HELPER_NAME);
  const info = await stat(helper).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`${target}: ${LINUX_HELPER_NAME} is missing beside chili`);
  if ((info.mode & 0o777) !== 0o755) throw new Error(`${target}: ${LINUX_HELPER_NAME} has mode ${(info.mode & 0o777).toString(8)}, expected 755`);
  assertStaticHelper(target, await readFile(helper), `${target}/${LINUX_HELPER_NAME}`);
}

async function run(command: string[], env: Record<string, string | undefined>, cwd: string) {
  const child = Bun.spawn(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(180_000) });
  const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output, error };
}

/** The real probe through the packaged CLI; the helper is copied out of the read-only mount first. */
const probeScript = `set -eu
install_dir=$(mktemp -d /tmp/chili-probe.XXXXXX)
cp /release/chili /release/${LINUX_HELPER_NAME} "$install_dir/"
chmod 700 "$install_dir"
chmod 755 "$install_dir/chili" "$install_dir/${LINUX_HELPER_NAME}"
export CHILI_HOME="$install_dir/home"
"$install_dir/chili" --chili-sandbox-probe > "$install_dir/probe.json" || { cat "$install_dir/probe.json"; exit 1; }
grep -q '"available": true' "$install_dir/probe.json"
grep -q '"backend": "linux-bwrap"' "$install_dir/probe.json"
printf 'SANDBOX_PROBE_OK\n'
`;

const selected = process.argv.slice(2);
const selectedTargets = selected.length ? selected : [...targets];
if (selectedTargets.some((target) => !targets.includes(target as typeof targets[number]))) throw new Error("Unsupported smoke target");
const temporary = await mkdtemp(join(tmpdir(), "chili-release-smoke-"));
try {
  for (const target of selectedTargets) {
    const native = target === `${process.platform}-${process.arch}`;
    if (!native && !target.startsWith("linux-")) throw new Error(`Run the ${target} smoke test on a matching host`);
    const directory = resolve(releaseDirectory, target);
    const binary = resolve(directory, "chili");
    await readFile(binary); // Fail before starting a container when the build is missing.
    await checkPackagedHelper(target, directory);
    const helperChecks = isLinuxReleaseTarget(target) ? `helper=$(dirname "$CHILI_BINARY")/${LINUX_HELPER_NAME}
test -x "$helper"
"$helper" --version | grep '^${LINUX_HELPER_NAME} '
"$helper" info | grep '"staticallyLinked":true'
` : "";
    const script = `set -eu
mkdir -p /tmp/chili-test/project
cd /tmp/chili-test/project
export CHILI_HOME=/tmp/chili-test/profile
test "$($CHILI_BINARY --version)" = "chili ${version}"
$CHILI_BINARY --help > /tmp/chili-test/help
grep 'chili --version' /tmp/chili-test/help
printf '{"name":"release-smoke"}\\n' > package.json
$CHILI_BINARY --model fake --yes 'read package' > /tmp/chili-test/output
grep 'release-smoke' /tmp/chili-test/output
$CHILI_BINARY --model fake 'hello' > /tmp/chili-test/echo
grep 'Echo: hello' /tmp/chili-test/echo
$CHILI_BINARY --model fake --yes 'delegate read' > /tmp/chili-test/delegate
grep 'release-smoke' /tmp/chili-test/delegate
$CHILI_BINARY sessions > /tmp/chili-test/sessions
grep session_ /tmp/chili-test/sessions
${helperChecks}printf 'RELEASE_SMOKE_OK\\n'
`;
    const scriptPath = join(temporary, `${target}.sh`);
    await writeFile(scriptPath, native ? script.replaceAll("/tmp/chili-test", join(temporary, target)) : script);
    const command = native
      ? ["/bin/sh", scriptPath]
      : ["docker", "run", "--rm", "--network=none", "--platform", target === "linux-x64" ? "linux/amd64" : "linux/arm64",
        "--mount", `type=bind,src=${directory},dst=/release,readonly`,
        "--mount", `type=bind,src=${scriptPath},dst=/release/smoke.sh,readonly`,
        "--env", "CHILI_BINARY=/release/chili", "debian:bookworm-slim", "sh", "/release/smoke.sh"];
    const child = Bun.spawn(command, {
      cwd: temporary,
      env: { ...process.env, CHILI_BINARY: binary, ...(native ? { PATH: "/usr/bin:/bin" } : {}) },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(120_000),
    });
    const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0 || !output.includes("RELEASE_SMOKE_OK")) throw new Error(`${target} smoke failed (${code}):\n${output}\n${error}`);
    console.log(`PASS ${target}: version, help, SQLite sessions, file tools and embedded Code Mode worker delegation, without Node/Bun${isLinuxReleaseTarget(target) ? "; static sandbox helper beside the CLI" : ""}`);

    if (!isLinuxReleaseTarget(target)) continue;
    const probeScriptPath = join(temporary, `${target}-probe.sh`);
    await writeFile(probeScriptPath, native ? probeScript.replaceAll("/release/", `${directory}/`) : probeScript);
    if (native) {
      const probe = await run(["/bin/sh", probeScriptPath], { ...process.env, PATH: "/usr/bin:/bin" }, temporary);
      if (probe.code !== 0 || !probe.output.includes("SANDBOX_PROBE_OK")) {
        throw new Error(`${target} sandbox probe failed (${probe.code}). Install bubblewrap and allow unprivileged user namespaces (see native/linux-sandbox/README.md):\n${probe.output}\n${probe.error}`);
      }
      console.log(`PASS ${target}: packaged CLI finds its helper and passes the real Linux sandbox probe`);
    } else if (sandboxImage) {
      const probe = await run(["docker", "run", "--rm", "--network=none", "--platform", target === "linux-x64" ? "linux/amd64" : "linux/arm64",
        "--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined", "--security-opt", "systempaths=unconfined",
        "--mount", `type=bind,src=${directory},dst=/release,readonly`,
        "--mount", `type=bind,src=${probeScriptPath},dst=/release-probe.sh,readonly`,
        sandboxImage, "sh", "/release-probe.sh"], process.env, temporary);
      if (probe.code !== 0 || !probe.output.includes("SANDBOX_PROBE_OK")) throw new Error(`${target} sandbox probe failed in ${sandboxImage} (${probe.code}):\n${probe.output}\n${probe.error}`);
      console.log(`PASS ${target}: packaged CLI finds its helper and passes the real Linux sandbox probe (${sandboxImage})`);
    } else {
      console.log(`SKIP ${target} sandbox probe on ${process.platform}: it needs bubblewrap and unprivileged user namespaces, which the minimal smoke container lacks. Run release:smoke on Linux, or set CHILI_RELEASE_SMOKE_SANDBOX_IMAGE to an image with bwrap.`);
    }
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}

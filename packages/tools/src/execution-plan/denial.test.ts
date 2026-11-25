import { expect, test } from "bun:test";
import { EMPTY_PERMISSION_TARGETS } from "../sandbox/contract.js";
import { diagnoseSandboxDenial } from "./denial.js";

const failed = (stderr: string, extra: Partial<Parameters<typeof diagnoseSandboxDenial>[0]> = {}) =>
  diagnoseSandboxDenial({ exitCode: 1, stdout: "", stderr, granted: EMPTY_PERMISSION_TARGETS, ...extra });

test("typical sandbox failures become suspected denials with the probable missing increment", () => {
  expect(failed("curl: (7) Failed to connect to 127.0.0.1 port 4317 after 0 ms: Couldn't connect to server")).toMatchObject({
    kind: "suspected_sandbox", hint: expect.stringContaining("port:4317"),
  });
  expect(failed("touch: /Users/me/elsewhere/out.txt: Operation not permitted")?.hint).toContain('"/Users/me/elsewhere/out.txt"');
  expect(failed("fatal: unable to access 'https://github.com/x/y/': Could not resolve host: github.com")?.hint).toContain('kind:"internet"');
  // Silent clients: the trusted command text supplies the target.
  expect(failed("", { command: "nc -w 2 127.0.0.1 5432 </dev/null" })?.hint).toContain("port:5432");
});

test("the diagnosis is only a hint: it never claims certainty or suggests automatic retries", () => {
  const hint = failed("Operation not permitted")!.hint;
  expect(hint).toContain("Suspected");
  expect(hint).toContain("Nothing was retried");
  expect(hint).toContain("require_escalated");
});

test("success, usage errors, unrelated failures and already-granted ports produce no denial", () => {
  expect(diagnoseSandboxDenial({ exitCode: 0, stdout: "Operation not permitted", stderr: "sandbox", granted: EMPTY_PERMISSION_TARGETS })).toBeUndefined();
  expect(failed("bash: foo: command not found", { exitCode: 127 })).toBeUndefined();
  expect(failed("error: expected 2 arguments", { exitCode: 2 })).toBeUndefined();
  expect(failed("AssertionError: expected 1 to equal 2")).toBeUndefined();
  const granted = { network: [{ kind: "loopback" as const, protocol: "tcp" as const, port: 4317, operation: "connect" as const }], write: [] };
  expect(failed("Failed to connect to 127.0.0.1 port 4317", { granted })?.hint ?? "").not.toContain("port:4317");
});

test("write hints name whole path tokens, resolving relative ones against the command's cwd", () => {
  const hint = (stderr: string, cwd?: string) => diagnoseSandboxDenial({ exitCode: 255, stdout: "", stderr, granted: EMPTY_PERMISSION_TARGETS,
    ...(cwd ? { cwd } : {}) })?.hint ?? "";
  // Git reports its config relative to the worktree; never the bare "/config" suffix.
  const git = "error: could not lock config file .git/config: Operation not permitted";
  expect(hint(git, "/repo")).toContain('write {path:"/repo/.git/config",kind:"file"}');
  expect(hint(git, "/repo")).not.toContain('"/config"');
  expect(hint(git)).not.toContain("write {");
  expect(hint("touch: /etc/hosts: Operation not permitted", "/repo")).toContain('write {path:"/etc/hosts",kind:"file"}');
});

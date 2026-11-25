import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRouter } from "@chili/core";
import type { RuntimePermissionProfileId, ToolResultPart } from "@chili/protocol";
import { createChiliHost } from "./host.js";

function grepOnce(): ModelRouter {
  let called = false;
  return { async *stream() {
    if (!called) {
      called = true;
      yield { type: "tool_call", name: "grep", input: { pattern: "needle" } };
      yield { type: "finish", reason: "tool_use" };
      return;
    }
    yield { type: "text_delta", text: "done" };
    yield { type: "finish", reason: "stop" };
  } };
}

for (const profile of ["request-approval", "auto-review", "full-access"] as const satisfies readonly RuntimePermissionProfileId[]) {
  test(`${profile}: without a sandbox backend, fixed rg helpers ${profile === "full-access" ? "run on the host" : "are refused, never started on the host"}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "chili-helper-sandbox-"));
    const cwd = join(root, "workspace");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "a.txt"), "needle\n");
    const host = await createChiliHost({ cwd, chiliHome: join(root, "home"), modelRouter: grepOnce(), permissionProfile: profile,
      mcpConnectMode: "manual", staleTurnRecoveryIntervalMs: false, sandboxBackend: null });
    try {
      const { sessionId } = await host.service.createSession();
      await host.service.submitPrompt({ sessionId, text: "search" });
      const result = (await host.store.messages(sessionId)).flatMap((message) => message.parts)
        .find((part): part is ToolResultPart => part.type === "tool_result");
      if (profile === "full-access") expect(result?.error).toBeUndefined();
      else expect(result?.error).toContain("backend_unavailable");
    } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
  });
}

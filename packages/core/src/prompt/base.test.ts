import { expect, test } from "bun:test";
import { DEFAULT_CHILI_BASE_PROMPT, chiliBasePromptFragment, delegationPolicyPromptFragment } from "./base.js";

test("default Chili base prompt covers core prompt behavior without growing too long", () => {
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("terminal-first coding agent");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("real repository");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("base instructions first");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("developer instructions");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("contextual_user fragments as low-priority background");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("tool results");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("target region");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("Prefer rg");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("small, accurate edits");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("Protect user changes");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("destructive git commands");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("Inspect, edit, and test");
  // Sandbox-first Bash: when and how to request increments (design §3.1).
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("require_escalated");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("permission_targets");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("any public address");
  // Decisions §8: a dev server requests its listen port per command; on macOS the LAN may reach it.
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain('needs operation "listen" on its port; on macOS the LAN may reach it');
  expect(DEFAULT_CHILI_BASE_PROMPT).not.toContain("unsandboxed by default");
  expect(DEFAULT_CHILI_BASE_PROMPT).not.toContain("task_batch");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("what changed, what you ran");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("not loaded automatically");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("AGENTS.md, CHILI.md, .chili/rules");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("user's latest correction");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("only when the user explicitly asks");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("ordinary Markdown files");
  expect(DEFAULT_CHILI_BASE_PROMPT).toContain("These paths do not grant access");
  expect(DEFAULT_CHILI_BASE_PROMPT).not.toContain("discover memory");
  expect(DEFAULT_CHILI_BASE_PROMPT).not.toContain("IDs and revisions");
  expect(DEFAULT_CHILI_BASE_PROMPT.length).toBeLessThan(3_900);
});

test("chiliBasePromptFragment wraps the core base prompt", () => {
  expect(chiliBasePromptFragment()).toEqual({
    id: "chili.base",
    layer: "base",
    source: "core",
    priority: 0,
    trust: "system",
    lifecycle: "stable",
    content: DEFAULT_CHILI_BASE_PROMPT,
  });
});

test("delegationPolicyPromptFragment keeps explicit delegation bounded and integrated", () => {
  expect(delegationPolicyPromptFragment("explicit")).toMatchObject({
    id: "chili.delegation.explicit",
    layer: "developer",
    lifecycle: "turn",
    trust: "system",
    metadata: { policy: "explicit" },
  });
  const content = delegationPolicyPromptFragment("explicit").content;
  expect(content).toContain("only when the user explicitly asks");
  expect(content).toContain("inputId");
  expect(content).not.toContain("completionPolicy");
  expect(content).not.toContain("team_");
  expect(content).toContain("agent_resume");
  expect(content).toContain("agent_send");
  expect(content).toContain("agent_list");
  expect(content).toContain("agent_stop");
  expect(content).not.toContain("task_batch");
  expect(content).not.toContain("task_followup");
});

test("delegationPolicyPromptFragment distinguishes off and proactive policies", () => {
  expect(delegationPolicyPromptFragment("off").content).toContain("Do not create Agents");
  expect(delegationPolicyPromptFragment("off").content).toContain("already running");
  expect(delegationPolicyPromptFragment("proactive").content).toContain("Proactively delegate");
});

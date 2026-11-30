import { expect, test } from "bun:test";
import { carrySidePanel, type SidePanelState } from "./side-panel-model.js";

const scope = (project: string | null, session: string | null, workspace = "/w") => JSON.stringify([project, workspace, session]);

test("the side panel follows a task switch within the project on the same view", () => {
  const progress: SidePanelState = { scope: scope("p", "a"), view: "progress" };
  expect(carrySidePanel(progress, scope("p", "a"))).toBe(progress);
  expect(carrySidePanel(progress, scope("p", "b"))).toEqual({ scope: scope("p", "b"), view: "progress" });
  expect(carrySidePanel({ scope: scope("p", "a"), view: "changes" }, scope("p", "b"))).toEqual({ scope: scope("p", "b"), view: "changes" });
});

test("task-specific selections are dropped but a referenced workspace file stays open", () => {
  expect(carrySidePanel({ scope: scope("p", "a"), view: "files", path: "out/report.md" }, scope("p", "b")))
    .toEqual({ scope: scope("p", "b"), view: "files" });
  expect(carrySidePanel({ scope: scope("p", "a"), view: "files", path: "src/app.ts", line: 12, reference: true }, scope("p", "b")))
    .toEqual({ scope: scope("p", "b"), view: "files", path: "src/app.ts", line: 12, reference: true });
});

test("another project, another workspace or the new-task screen closes the panel", () => {
  const panel: SidePanelState = { scope: scope("p", "a"), view: "progress" };
  expect(carrySidePanel(panel, scope("q", "b"))).toBeUndefined();
  expect(carrySidePanel(panel, scope("p", "b", "/other"))).toBeUndefined();
  expect(carrySidePanel(panel, scope("p", null))).toBeUndefined();
  expect(carrySidePanel(undefined, scope("p", "b"))).toBeUndefined();
});

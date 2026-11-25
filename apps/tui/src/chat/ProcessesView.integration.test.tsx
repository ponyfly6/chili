import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import type { SessionId } from "@chili/protocol";
import { resolveTuiTheme } from "../theme/index.js";
import { ProcessesView, type ProcessesViewModel } from "./ProcessesView.js";

const theme = resolveTuiTheme("chili-dark", {});

test("Processes view renders running and finished handles with stop hints", async () => {
  const model: ProcessesViewModel = {
    summary: "1 running, 2 total",
    runningProcesses: 1,
    processes: [
      { id: "process_dev", sessionId: "session_main" as SessionId, command: "bun run dev", status: "running", statusText: "running 1m 15s", owner: "this session", failed: false },
      { id: "process_test", sessionId: "session_worker" as SessionId, command: "bun test", status: "exited", statusText: "exited 1 after 7s", owner: "agent /root/worker", failed: true },
    ],
  };
  let app!: Awaited<ReturnType<typeof testRender>>;
  await act(async () => {
    app = await testRender(<ProcessesView model={model} theme={theme} />, { width: 100, height: 10, exitOnCtrlC: false });
  });
  try {
    await act(async () => { await app.renderOnce(); });
    const frame = app.captureCharFrame();
    expect(frame).toContain("Background processes · 1 running, 2 total");
    expect(frame).toContain("/processes stop <process-id> · /processes stop all");
    expect(frame).toContain("bun run dev · running 1m 15s");
    expect(frame).toContain("process_dev · this session");
    expect(frame).toContain("bun test · exited 1 after 7s");
    expect(frame).toContain("process_test · agent /root/worker");
  } finally {
    await act(async () => { app.renderer.destroy(); });
  }
});

test("empty Processes view explains when processes appear", async () => {
  let app!: Awaited<ReturnType<typeof testRender>>;
  await act(async () => {
    app = await testRender(<ProcessesView model={{ summary: "0 running, 0 total", runningProcesses: 0, processes: [] }} theme={theme} />, { width: 100, height: 8, exitOnCtrlC: false });
  });
  try {
    await act(async () => { await app.renderOnce(); });
    expect(app.captureCharFrame()).toContain("No background processes in this session.");
  } finally {
    await act(async () => { app.renderer.destroy(); });
  }
});

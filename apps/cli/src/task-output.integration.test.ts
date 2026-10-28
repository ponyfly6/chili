import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";

const entry = resolve(import.meta.dir, "index.ts");
const preload = resolve(import.meta.dir, "fixtures/task-model.ts");

test("JSON tasks return final answers, tool outcomes and resumable identity without terminal or audit output", async () => {
  const fixture = await createFixture();
  try {
    const success = await fixture.run(["--json", "hello"]);
    expect(success.code).toBe(0);
    const first = records(success.stdout);
    expect(first.at(-1)).toMatchObject({ type: "result", status: "completed", exitCode: 0, text: "Echo: hello" });
    expect(first.filter((record) => record.type === "result")).toHaveLength(1);
    const sessionId = first.at(-1)!.sessionId as string;

    const resumed = await fixture.run(["--json", "--resume", sessionId, "read package"]);
    expect(resumed.code).toBe(0);
    const second = records(resumed.stdout);
    expect(second.at(-1)).toMatchObject({ sessionId, status: "completed", text: "I read the file and the tool loop works." });
    expect(second.some((record) => record.type === "event" && record.event.type === "tool.call_finished"
      && record.event.payload.status === "completed")).toBe(true);
    for (const record of second.filter((record) => record.type === "event")) {
      expect(record.event.type).not.toContain("model.request");
      expect(record.event.type).not.toBe("turn.model_metadata");
      expect(record.event.payload).not.toHaveProperty("identity");
      expect(record.event.payload).not.toHaveProperty("input");
      expect(record.event.payload).not.toHaveProperty("output");
    }
    expect(resumed.stdout).not.toContain("[session]");
    expect(resumed.stdout).not.toContain("fixture-package");
  } finally { await fixture.close(); }
}, 10_000);

test("failed tasks return nonzero in both terminal and JSON modes", async () => {
  const fixture = await createFixture();
  try {
    for (const json of [false, true]) {
      const failed = await fixture.run([...(json ? ["--json"] : []), "desktop delivery fixture: invalid-json"]);
      expect(failed.code).toBe(1);
      if (json) {
        expect(records(failed.stdout).at(-1)).toMatchObject({ type: "result", status: "failed", exitCode: 1,
          error: { message: expect.stringContaining("JSON Parse error") } });
      } else expect(failed.stderr).toContain("[turn:failed]");
    }
    const plain = await fixture.run(["hello"]);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toContain("[session]");
    expect(plain.stdout).toContain("Echo: hello");
  } finally { await fixture.close(); }
}, 10_000);

test("incomplete task outcomes have distinct nonzero exits and terminal JSON results", async () => {
  const fixture = await createFixture();
  try {
    for (const [scenario, code, status] of [["length", 3, "truncated"], ["max_turns", 2, "max_turns"]] as const) {
      const outcome = await fixture.run(["--json", "--max-turns", "1", "continue"], scenario);
      expect(outcome.code).toBe(code);
      expect(records(outcome.stdout).at(-1)).toMatchObject({ type: "result", status, exitCode: code });
      const plain = await fixture.run(["--max-turns", "1", "continue"], scenario);
      expect(plain.code).toBe(code);
      expect(plain.stderr).toMatch(/\[(warning|turn:failed)\]/);
    }
  } finally { await fixture.close(); }
}, 10_000);

test("SIGTERM cancellation keeps JSON stdout parseable and emits a single cancelled result", async () => {
  const fixture = await createFixture();
  try {
    const child = fixture.spawn(["--json", "wait"], "wait");
    let stdout = "";
    let stopped = false;
    const read = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of streamChunks(child.stdout)) {
        stdout += decoder.decode(chunk, { stream: true });
        if (!stopped && stdout.includes('"turn.started"')) {
          stopped = true;
          child.kill("SIGTERM");
        }
      }
    })();
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), read]);
    expect(stopped).toBe(true);
    expect(code).toBe(143);
    expect(stderr).toContain("SIGTERM");
    const output = records(stdout);
    expect(output.filter((record) => record.type === "result")).toHaveLength(1);
    expect(output.at(-1)).toMatchObject({ type: "result", status: "cancelled", exitCode: 143, signal: "SIGTERM" });
  } finally { await fixture.close(); }
}, 10_000);

test("read-command JSON and positional prompt compatibility stay unchanged; JSON cannot enter REPL", async () => {
  const fixture = await createFixture();
  try {
    const read = await fixture.run(["store", "doctor", "--json"]);
    expect(read.code).toBe(0);
    expect(JSON.parse(read.stdout)).not.toHaveProperty("type", "result");
    const noPrompt = await fixture.run(["--json"]);
    expect(noPrompt.code).toBe(1);
    expect(noPrompt.stdout).toBe("");
    expect(noPrompt.stderr).toContain("--json requires a prompt");
    const positional = await fixture.run(["hello", "--json"]);
    expect(positional.code).toBe(0);
    expect(positional.stdout).toContain("Echo: hello --json");
    const missing = await fixture.run(["--json", "--resume", "session_missing", "hello"]);
    expect(missing.code).toBe(1);
    expect(records(missing.stdout).at(-1)).toMatchObject({ type: "result", status: "failed", exitCode: 1 });
  } finally { await fixture.close(); }
}, 10_000);

for (const [label, prompt, scenario] of [
  ["failed model", "desktop delivery fixture: invalid-json", undefined],
  ["rejected submission", "reject this input", "reject"],
] as const) {
  test(`interactive ${label} does not terminate or poison a later successful turn`, async () => {
    const fixture = await createFixture();
    try {
      const child = fixture.spawn([], scenario);
      let stdout = "";
      let stderr = "";
      let sentFailure = false;
      let sentSuccess = false;
      let sentExit = false;
      const readOut = (async () => {
        for await (const chunk of streamChunks(child.stdout)) {
          stdout += new TextDecoder().decode(chunk);
          if (!sentFailure && stdout.includes("chili> ")) {
            sentFailure = true;
            child.stdin.write(`${prompt}\n`);
            child.stdin.flush();
          }
          if (!sentExit && stdout.includes("Echo: recovered")) {
            sentExit = true;
            // The model text arrives before readline is ready for its next question.
          }
          if (sentExit && stdout.endsWith("chili> ")) {
            child.stdin.write("/app exit\n");
            child.stdin.flush();
          }
          if (!sentSuccess && stderr.includes("[turn:failed]") && stdout.endsWith("chili> ")) {
            sentSuccess = true;
            child.stdin.write("recovered\n");
            child.stdin.flush();
          }
        }
      })();
      const readErr = (async () => {
        for await (const chunk of streamChunks(child.stderr)) {
          stderr += new TextDecoder().decode(chunk);
          if (!sentSuccess && stderr.includes("[turn:failed]") && stdout.endsWith("chili> ")) {
            sentSuccess = true;
            child.stdin.write("recovered\n");
            child.stdin.flush();
          }
        }
      })();
      const [code] = await Promise.all([child.exited, readOut, readErr]);
      expect(code).toBe(0);
      expect(stderr).toContain("[turn:failed]");
      expect(stdout).toContain("Echo: recovered");
    } finally { await fixture.close(); }
  }, 10_000);
}

interface OutputRecord extends Record<string, unknown> {
  type: string;
  event: { type: string; payload: Record<string, unknown> };
  sessionId?: string;
}

function records(stdout: string): OutputRecord[] {
  return stdout.trim().split("\n").map((line) => JSON.parse(line));
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "chili-cli-output-"));
  const cwd = join(root, "repo");
  await mkdir(cwd);
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "fixture-package" }));
  const spawn = (args: string[], scenario?: string) => Bun.spawn([
    process.execPath, ...(scenario ? ["--preload", preload] : []), entry,
    "--cwd", cwd, "--chili-home", join(root, "home"), "--model", "fake", "--no-mcp", ...args,
  ], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, CHILI_CLI_TEST_SCENARIO: scenario ?? "" },
    signal: AbortSignal.timeout(7_000),
  });
  return {
    spawn,
    async run(args: string[], scenario?: string) {
      const child = spawn(args, scenario);
      child.stdin.end();
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      return { code, stdout, stderr };
    },
    close: () => rm(root, { recursive: true, force: true }),
  };
}

async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      yield chunk.value;
    }
  } finally { reader.releaseLock(); }
}

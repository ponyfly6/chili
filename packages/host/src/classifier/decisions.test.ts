import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClassifierEvidence, classifyDecision, resolveClassifierApiKey } from "./index.js";
import { binding, ManualClock } from "./fixtures.test-helpers.js";

const key = "sk-test-" + "classifier-private";
const credential = resolveClassifierApiKey({ env: { OPENAI_API_KEY: key } });
const evidence = { ready: true, input: [], promptCacheKey: "chili-r1-test" } as const;
const options = { credential, binding, signal: new AbortController().signal, evidence: { ...evidence, input: [] }, clock: new ManualClock() };
const answer = { name: "eligible_low_risk", type: "predicate", probability: .99 };
const body = { model: "gpt-6-luna", answers: [answer] };

test("resolve only Host locations in order, without mutating environment", () => {
  const host = mkdtempSync(join(tmpdir(), "classifier-"));
  try {
    mkdirSync(join(host, "home"));
    mkdirSync(join(host, "task"));
    const env = { CHILI_HOME: join(host, "home") };
    const resolve = () => resolveClassifierApiKey({ env, developmentRoot: host })?.authorization();
    writeFileSync(join(host, "task/.env.local"), "OPENAI_API_KEY=sk-test-task");
    expect(resolve()).toBeUndefined();
    writeFileSync(join(host, ".env.local"), 'OPENAI_API_KEY="sk-test-host" # local\n');
    expect(resolve()).toBe("Bearer sk-test-host");
    expect(resolveClassifierApiKey({ env, developmentRoot: null })).toBeUndefined();
    writeFileSync(join(host, "home/.env.local"), "OPENAI_API_KEY=sk-test-home");
    expect(resolve()).toBe("Bearer sk-test-home");
    expect(resolveClassifierApiKey({ env: { ...env, OPENAI_API_KEY: key }, developmentRoot: host })?.authorization() === "Bearer " + key).toBe(true);
    expect(env.CHILI_HOME).toBe(join(host, "home"));
    expect(JSON.stringify(credential)).toBe("{}");
  } finally { rmSync(host, { recursive: true, force: true }); }
});

test("authenticated POST, exact predicate, no redirects or retries, usage has inclusive input", async () => {
  let calls = 0;
  const result = await classifyDecision({ ...options, fetch: async (url, init) => {
    calls++;
    expect(url).toBe("https://api.openai.com/v1/decisions");
    expect(init.redirect).toBe("manual");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("Authorization") === "Bearer " + key).toBe(true);
    const wire = JSON.parse(String(init.body));
    expect(Object.keys(wire).sort()).toEqual(["input", "model", "prompt_cache_key", "questions"]);
    expect(wire.model).toBe(body.model);
    expect(wire.questions).toHaveLength(1);
    expect(wire.questions[0]).toMatchObject({ type: answer.type, name: answer.name });
    expect(String(init.body).includes(key)).toBe(false);
    return Response.json({ ...body, usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 400, cache_write_tokens: 200 } } });
  } });
  expect(calls).toBe(1);
  expect(result).toMatchObject({ result: "score", probability: .99, inputTokens: 1000, cachedTokens: 400,
    cacheWriteTokens: 200, costUsd: .00006, binding });
});

describe("invalid or incomplete responses defer with no wire strings", () => {
  for (const [name, response] of Object.entries({
    model: { ...body, model: key }, absentModel: { answers: [answer] }, zero: { ...body, answers: [] },
    missing: {}, multiple: { ...body, answers: [answer, answer] },
    name: { ...body, answers: [{ ...answer, name: key }] },
    type: { ...body, answers: [{ ...answer, type: "choice" }] },
    refusal: { ...body, refusal: key }, refusedAnswer: { ...body, answers: [{ ...answer, refusal: key }] },
    label: { ...body, answers: [{ name: answer.name, type: answer.type, label: "low", confidence: 1 }] },
    string: { ...body, answers: [{ ...answer, probability: "1" }] },
    negative: { ...body, answers: [{ ...answer, probability: -.1 }] },
    high: { ...body, answers: [{ ...answer, probability: 1.01 }] },
  })) test(name, async () => {
    const result = await classifyDecision({ ...options, fetch: async () => Response.json(response) });
    expect(result.result).toBe("review");
    expect(result.costUsd).toBe("unknown");
    expect(JSON.stringify(result).includes(key)).toBe(false);
  });
  for (const status of [301, 302, 307, 308, 401, 429, 500]) test("HTTP " + status, async () => {
    let count = 0;
    const result = await classifyDecision({ ...options, fetch: async () => {
      count++;
      return new Response(key, { status, headers: { Location: "https://example.invalid/" + key } });
    } });
    expect(count).toBe(1);
    expect(result).toMatchObject({ result: "review", outcome: "error", status, category: "http" });
    expect(JSON.stringify(result).includes(key)).toBe(false);
  });
  for (const [name, fetch] of Object.entries({
    broken: async () => new Response("bad JSON " + key),
    closed: async () => new Response(null),
    transport: async () => { throw new Error(key); },
    oversized: async () => new Response(key.repeat(1800)),
    overflow: async () => new Response(JSON.stringify(body).replace("0.99", "1e999")),
  })) test(name, async () => {
    const result = await classifyDecision({ ...options, fetch });
    expect(result.result).toBe("review");
    expect(JSON.stringify(result).includes(key)).toBe(false);
  });
});

test("incomplete, protected or missing input never starts transport", async () => {
  let calls = 0;
  const fetch = async () => { calls++; return new Response(); };
  const noKey = await classifyDecision({ ...options, credential: undefined, fetch });
  expect(noKey).toMatchObject({ result: "review", skipReason: "no_key", costUsd: "unknown" });
  const journal = new ClassifierEvidence("root", "rules", 10000, credential);
  journal.append([{ seq: 1, source: "tool", content: key }]);
  const snapshot = journal.prepare({ toolName: "write", parameters: { text: key }, permissionDelta: {} }, { complete: true });
  const guarded = await classifyDecision({ ...options, evidence: snapshot, fetch });
  expect(guarded).toMatchObject({ result: "review", skipReason: "incomplete_evidence" });
  expect(JSON.stringify([journal, snapshot, guarded, noKey]).includes(key)).toBe(false);
  expect(calls).toBe(0);
});

test("six second deadline covers a stalled body and removes timers", async () => {
  const clock = new ManualClock();
  let signal: AbortSignal | null | undefined;
  const pending = classifyDecision({ ...options, clock, fetch: async (_url, init) => {
    signal = init.signal;
    return new Response(new ReadableStream({}));
  } });
  await Promise.resolve();
  clock.expire();
  expect(await pending).toMatchObject({ result: "review", outcome: "timeout", costUsd: "unknown" });
  expect(signal?.aborted).toBe(true);
  expect(clock.timers.size).toBe(0);
});

test("valid score with missing or inconsistent usage keeps unknown cost", async () => {
  for (const usage of [undefined, {}, { input_tokens: 1, cached_tokens: 2 }]) {
    expect(await classifyDecision({ ...options, fetch: async () => Response.json({ ...body, usage }) }))
      .toMatchObject({ result: "score", costUsd: "unknown" });
  }
});

test("pre-cancellation and echoed secrets in binding or action leave only safe metadata", async () => {
  let requests = 0;
  const fetch = async () => { requests++; return Response.json(body); };
  const journal = new ClassifierEvidence("root", "policy", 5000, credential);
  journal.append([{ seq: 1, source: "human_user", content: "make a file" }]);
  const evidence = journal.prepare({ toolName: "write", parameters: key, permissionDelta: {} }, { complete: true });
  const results = await Promise.all([
    classifyDecision({ ...options, signal: AbortSignal.abort(key), fetch }),
    classifyDecision({ ...options, binding: { ...binding, actionKey: key }, fetch }),
    classifyDecision({ ...options, evidence, fetch }),
  ]);
  expect(results.every(r => r.result === "review")).toBe(true);
  expect(requests).toBe(0);
  expect(Bun.inspect([credential, evidence, results]).includes(key)).toBe(false);
});

test("accept a dated gpt-6-luna snapshot but reject other models", async () => {
  const respond = (model: string) => async () => new Response(JSON.stringify({ ...body, model }), { status: 200 });
  const dated = await classifyDecision({ ...options, fetch: respond("gpt-6-luna-2026-10-06") });
  expect(dated.result).toBe("score");
  const other = await classifyDecision({ ...options, fetch: respond("gpt-6-lunar") });
  expect(other.result).toBe("review");
});

test("release executables disable Bun workspace dotenv autoload", () => {
  for (const script of ["scripts/release/build.ts", "apps/desktop/scripts/build-sidecar.ts"]) {
    const build = readFileSync(new URL("../../../../" + script, import.meta.url), "utf8");
    expect(build).toContain('"--no-compile-autoload-dotenv"');
  }
  const dir = mkdtempSync(join(tmpdir(), "classifier-compiled-"));
  try {
    const task = join(dir, "task"), profile = join(dir, "profile");
    mkdirSync(task); mkdirSync(profile);
    const entry = join(dir, "probe.ts"), binary = join(dir, "probe");
    const resolver = new URL("./credentials.ts", import.meta.url).pathname;
    writeFileSync(entry, `import { resolveClassifierApiKey } from ${JSON.stringify(resolver)};
      const key = resolveClassifierApiKey({ env: process.env });
      console.log(key?.authorization() === "Bearer profile-fixture");`);
    writeFileSync(join(task, ".env.local"), "OPENAI_API_KEY=workspace-fixture");
    writeFileSync(join(profile, ".env.local"), "OPENAI_API_KEY=profile-fixture");
    const build = Bun.spawnSync([process.execPath, "build", "--compile", "--no-compile-autoload-dotenv", entry, "--outfile=" + binary],
      { cwd: dir, stdout: "pipe", stderr: "pipe" });
    expect(build.exitCode).toBe(0);
    const run = Bun.spawnSync([binary], { cwd: task, env: { PATH: process.env.PATH, CHILI_HOME: profile }, stdout: "pipe" });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString().trim()).toBe("true");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

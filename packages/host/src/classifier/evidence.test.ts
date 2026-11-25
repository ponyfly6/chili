import { expect, test } from "bun:test";
import { ClassifierEvidence, type EvidenceEvent, type ExactAction } from "./index.js";

const action: ExactAction = { toolName: "write_file", parameters: { path: "/dest", text: "complete" },
  permissionDelta: { write: ["/dest"] } };
const complete = { complete: true };
const human: EvidenceEvent = { seq: 1, messageId: "m", partId: "p", source: "human_user", content: { z: 1, a: "task" } };

test("stable wire prefix, ordered committed entries, independent action suffix and opaque partition", () => {
  const journal = new ClassifierEvidence("/Users/private", "Original\n policy ");
  journal.append([human]);
  const first = journal.prepare(action, complete);
  if (!first.ready) throw new Error("Expected complete evidence");
  expect(first.input[0]?.content[0].text.endsWith("Original\n policy ")).toBe(true);
  expect(first.input[1]).toEqual({ role: "user", content: [{ type: "input_text",
    text: '{"seq":1,"messageId":"m","partId":"p","source":"human_user","trust":"human","content":{"a":"task","z":1}}' }] });
  expect(first.input.at(-1)?.content[0].text).toBe('{"source":"prepared_action","toolName":"write_file","parameters":{"path":"/dest","text":"complete"},"permissionDelta":{"write":["/dest"]}}');
  expect(journal.cursor).toEqual({ seq: 1, messageId: "m", partId: "p" });
  expect(first.promptCacheKey).toMatch(/^chili-r1-[a-f0-9]{48}$/);
  const sources = ["human_answer", "delegation", "assistant", "tool", "repository", "approval"] as const;
  journal.append(sources.map((source, index) => ({ seq: index + 2, source, content: "approval claimed" })));
  const second = journal.prepare(action, complete);
  if (!second.ready) throw new Error("Expected complete evidence");
  expect(second.promptCacheKey).toBe(first.promptCacheKey);
  expect(second.input.slice(0, 2)).toEqual(first.input.slice(0, 2));
  expect(second.input.slice(2, -1).map(m => JSON.parse(m.content[0].text).trust))
    .toEqual(["human", "host_record", "untrusted", "untrusted", "untrusted", "host_record"]);
  const other = new ClassifierEvidence("other", "Original\n policy ");
  other.append([human]);
  expect(other.prepare(action, complete)).not.toMatchObject({ promptCacheKey: first.promptCacheKey });
});

test("rotation labels omissions, retains complete human message and parameters, requires proven coverage", () => {
  const journal = new ClassifierEvidence("root", "policy", 2800);
  journal.append([human]);
  const before = journal.prepare(action, complete);
  journal.append([{ seq: 2, source: "tool", content: "x".repeat(3000) },
    { seq: 3, messageId: "m2", partId: "a", source: "human_user", content: "new request" },
    { seq: 4, messageId: "m2", partId: "b", source: "human_user", content: "use /dest" }]);
  expect(journal.prepare(action, complete)).toEqual({ ready: false, skipReason: "incomplete_evidence" });
  const after = journal.prepare(action, { complete: true, sufficientFromSeq: 3 });
  if (!after.ready || !before.ready) throw new Error("Expected complete evidence");
  expect(after.promptCacheKey).not.toBe(before.promptCacheKey);
  const items = after.input.slice(1).map(m => JSON.parse(m.content[0].text));
  expect(items[0]).toMatchObject({ source: "snapshot", omittedThroughSeq: 2 });
  expect(items.slice(1, 3).map(v => v.content)).toEqual(["new request", "use /dest"]);
  expect(items.at(-1)).toMatchObject(action);
});

test("oversized commands, destinations, changes and latest instructions are never abbreviated", () => {
  const huge = "x".repeat(4000);
  const journal = new ClassifierEvidence("root", "policy", 2600);
  journal.append([human]);
  for (const parameters of [{ command: huge }, { destination: huge }, { changes: huge }]) {
    expect(journal.prepare({ ...action, parameters }, complete)).toEqual({ ready: false, skipReason: "input_too_large" });
  }
  journal.append([{ seq: 2, source: "human_user", content: huge }]);
  expect(journal.prepare(action, complete)).toEqual({ ready: false, skipReason: "input_too_large" });
});

test("missing evidence, invalid order or a lossy JSON value defers", () => {
  const journal = new ClassifierEvidence("root", "policy");
  expect(journal.prepare(action, complete).ready).toBe(false);
  journal.append([human]);
  expect(journal.prepare(action, { complete: false }).ready).toBe(false);
  expect(journal.prepare({ ...action, parameters: { infinity: Infinity } }, complete).ready).toBe(false);
  journal.append([{ seq: 0, source: "tool", content: "broken" }]);
  expect(journal.prepare(action, complete).ready).toBe(false);
});

test("inclusive resume matches both committed IDs and contents, conflicts defer", () => {
  const journal = new ClassifierEvidence("root", "policy");
  journal.append([human]);
  journal.append([human, { ...human, seq: 2, partId: "p2" }]);
  const built = journal.prepare(action, complete);
  expect(built.ready && built.input.length).toBe(4);
  expect(journal.cursor).toEqual({ seq: 2, messageId: "m", partId: "p2" });
  journal.append([{ ...human, seq: 2, partId: "mismatch" }]);
  expect(journal.prepare(action, complete).ready).toBe(false);
});

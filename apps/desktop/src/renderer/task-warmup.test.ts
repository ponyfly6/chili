import { expect, test } from "bun:test";
import { TaskWarmups } from "./task-warmup.js";

/** Reads that stay in flight until the test finishes them. */
function reads() {
  const started: string[] = [];
  const finish = new Map<string, (failed?: boolean) => void>();
  const read = (key: string) => () => new Promise<void>((resolve, reject) => {
    started.push(key);
    finish.set(key, (failed) => failed ? reject(new Error("offline")) : resolve());
  });
  return { started, read, finish: (key: string, failed?: boolean) => finish.get(key)!(failed) };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a click joins the read its hover already started", async () => {
  const warmups = new TaskWarmups();
  const { started, read, finish } = reads();
  warmups.whenIdle("a", read("a"));
  let joined = false;
  const click = warmups.now("a", read("a")).then(() => { joined = true; });
  expect(started).toEqual(["a"]);
  await settled();
  expect(joined).toBe(false);
  finish("a");
  await click;
  expect(joined).toBe(true);
});

test("hovering reads one task at a time and only the task hovered last waits its turn", async () => {
  const warmups = new TaskWarmups();
  const { started, read, finish } = reads();
  warmups.whenIdle("a", read("a"));
  warmups.whenIdle("b", read("b"));
  warmups.whenIdle("c", read("c"));
  expect(started).toEqual(["a"]);
  finish("a");
  await settled();
  expect(started).toEqual(["a", "c"]);
});

test("a click reads at once beside a hover, and the next hover waits for both", async () => {
  const warmups = new TaskWarmups();
  const { started, read, finish } = reads();
  warmups.whenIdle("a", read("a"));
  const click = warmups.now("b", read("b"));
  warmups.whenIdle("c", read("c"));
  expect(started).toEqual(["a", "b"]);
  finish("b");
  await click;
  expect(started).toEqual(["a", "b"]);
  finish("a");
  await settled();
  expect(started).toEqual(["a", "b", "c"]);
});

test("a task the pointer left, or moved back from, no longer waits", async () => {
  const warmups = new TaskWarmups();
  const { started, read, finish } = reads();
  warmups.whenIdle("a", read("a"));
  warmups.whenIdle("b", read("b"));
  warmups.forgetWaiting();
  warmups.whenIdle("c", read("c"));
  warmups.whenIdle("a", read("a"));
  finish("a");
  await settled();
  expect(started).toEqual(["a"]);
});

test("a failed read settles and lets the next task start", async () => {
  const warmups = new TaskWarmups();
  const { started, read, finish } = reads();
  const failed = warmups.now("a", read("a"));
  warmups.whenIdle("b", read("b"));
  finish("a", true);
  await failed;
  expect(started).toEqual(["a", "b"]);
});

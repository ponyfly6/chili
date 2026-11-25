import { afterEach, expect, test } from "bun:test";
import { writeClipboard } from "./clipboard.js";

const original = { navigator: globalThis.navigator, document: globalThis.document };
afterEach(() => {
  Object.defineProperty(globalThis, "navigator", { value: original.navigator, configurable: true });
  Object.defineProperty(globalThis, "document", { value: original.document, configurable: true });
});

function stub(clipboard: { writeText(text: string): Promise<void> } | undefined, execCommand?: (command: string) => boolean) {
  Object.defineProperty(globalThis, "navigator", { value: { clipboard }, configurable: true });
  const field = { value: "", style: {}, setAttribute() {}, select() {}, remove() {} };
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    activeElement: null, getSelection: () => null, createElement: () => field, body: { append() {} },
    ...(execCommand ? { execCommand } : {}),
  } });
  return field;
}

test("reports an accepted Clipboard API write", async () => {
  const written: string[] = [];
  stub({ writeText: async (text) => { written.push(text); } });
  expect(await writeClipboard("session_abc")).toBe(true);
  expect(written).toEqual(["session_abc"]);
});

test("falls back to execCommand when the Clipboard API refuses, and reports a total failure", async () => {
  const denied = { writeText: async () => { throw new DOMException("Write permission denied.", "NotAllowedError"); } };
  const commands: string[] = [];
  const field = stub(denied, (command) => { commands.push(command); return true; });
  expect(await writeClipboard("session_abc")).toBe(true);
  expect(commands).toEqual(["copy"]);
  expect(field.value).toBe("session_abc");

  stub(denied, () => false);
  expect(await writeClipboard("session_abc")).toBe(false);
  stub(undefined);
  expect(await writeClipboard("session_abc")).toBe(false);
});

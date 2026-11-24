import { expect, test } from "bun:test";
import { OutputWindow, previewBuffers } from "./output-preview.js";

test("stream windows retain UTF-8 ends across chunk sizes and ring wraparound", () => {
  const input = Buffer.from("START中" + "a🙂中".repeat(600) + "🙂END");
  for (const chunkSize of [1, 7, 82, 4096, input.length]) {
    for (const limit of [0, 1, 2, 3, 4, 40, 79, 156, input.length]) {
      const window = new OutputWindow(limit);
      for (let pos = 0; pos < input.length; pos += chunkSize) window.append(input.subarray(pos, pos + chunkSize));
      const { first, last, total } = window.snapshot();
      expect(total).toBe(input.length);
      expect(first.toString()).not.toContain("�");
      if (limit === input.length) {
        expect(first).toEqual(input);
        continue;
      }
      const { head, marker, tail, omittedBytes } = previewBuffers(first, last, total, limit);
      expect(input.toString().startsWith(head)).toBe(true);
      expect(input.toString().endsWith(tail)).toBe(true);
      expect(Buffer.byteLength(head + marker + tail)).toBeLessThanOrEqual(limit);
      expect(omittedBytes).toBe(total - Buffer.byteLength(head + tail));
      if (limit >= 40) {
        expect(head).toStartWith("START");
        expect(tail).toEndWith("END");
        expect(marker).toContain(String(omittedBytes));
      }
    }
  }
});

test("replacement characters from malformed UTF-8 respect the display budget and raw byte counts", () => {
  const raw = Buffer.alloc(6000, 0xff);
  const { head, marker, tail, omittedBytes } = previewBuffers(raw, raw, raw.length, 100);
  expect(Buffer.byteLength(head + marker + tail)).toBeLessThanOrEqual(100);
  expect(omittedBytes).toBe(raw.length - head.length - tail.length);
});

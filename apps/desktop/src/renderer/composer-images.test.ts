import { expect, test } from "bun:test";
import { clipboardImages } from "./composer-images.js";

const screenshot = new File(["pixels"], "screenshot.png", { type: "image/png" });
const item = { kind: "file", type: screenshot.type, getAsFile: () => screenshot } as DataTransferItem;

test("a screenshot exposed as both a clipboard file and item attaches once", () => {
  expect(clipboardImages([screenshot], [item])).toEqual([screenshot]);
});

test("item-only screenshots attach while ordinary text keeps its native paste behavior", () => {
  const text = { kind: "string", type: "text/plain" } as DataTransferItem;
  expect(clipboardImages([], [text, item])).toEqual([screenshot]);
  expect(clipboardImages([], [text])).toEqual([]);
});

import { expect, test } from "bun:test";
import { findCountLabel, findTextMatches, nearestMatchIndex } from "./conversation-find-model.js";

test("finds every case-insensitive occurrence across text nodes in order", () => {
  expect(findTextMatches(["Plugin host", "插件宿主 plugin PLUGIN"], "plugin")).toEqual([
    { node: 0, start: 0, end: 6 }, { node: 1, start: 5, end: 11 }, { node: 1, start: 12, end: 18 },
  ]);
  expect(findTextMatches(["参考答案：参考"], "参考")).toEqual([{ node: 0, start: 0, end: 2 }, { node: 0, start: 5, end: 7 }]);
  expect(findTextMatches(["abc"], "  ")).toEqual([]);
  expect(findTextMatches(["aaaa"], "a", 3)).toHaveLength(3);
});

test("content updates keep the match nearest the reader; a new query starts at the latest", () => {
  expect(nearestMatchIndex(300, [10, 280, 900])).toBe(1);
  expect(nearestMatchIndex(undefined, [10, 280, 900])).toBe(2);
  expect(nearestMatchIndex(5, [])).toBe(-1);
});

test("counts read as position and total", () => {
  expect(findCountLabel(2, 12, false)).toBe("3/12");
  expect(findCountLabel(0, 1000, true)).toBe("1/1000+");
  expect(findCountLabel(-1, 0, false)).toBe("无结果");
});

import { expect, test } from "bun:test";
import { renderUnifiedDiff } from "./line-diff.js";

const marker = "\\ No newline at end of file";

test("identical files have no hunks", () => {
  for (const text of ["", "\n", "same", "same\r\n"]) expect(renderUnifiedDiff(text, text)).toBe("");
});

test("one edited line in a 400-line file has exactly three lines of context on either side", () => {
  const before = Array.from({ length: 400 }, (_, i) => `line ${i + 1}\n`).join("");
  expect(renderUnifiedDiff(before, before.replace("line 200\n", "edited\n"))).toBe([
    "@@ -197,7 +197,7 @@", " line 197", " line 198", " line 199", "-line 200", "+edited",
    " line 201", " line 202", " line 203",
  ].join("\n"));
});

test.each([
  [0, "1,3", "1,4", ["+X", " a", " b", " c"]],
  [4, "2,6", "2,7", [" b", " c", " d", "+X", " e", " f", " g"]],
  [8, "6,3", "6,4", [" f", " g", " h", "+X"]],
] as const)("insertion and deletion at offset %i", (offset, oldRange, newRange, body) => {
  const lines = [..."abcdefgh"];
  const before = lines.join("\n") + "\n";
  lines.splice(offset, 0, "X");
  const after = lines.join("\n") + "\n";
  expect(renderUnifiedDiff(before, after)).toBe([`@@ -${oldRange} +${newRange} @@`, ...body].join("\n"));
  expect(renderUnifiedDiff(after, before)).toBe([
    `@@ -${newRange} +${oldRange} @@`, ...body.map((line) => line === "+X" ? "-X" : line),
  ].join("\n"));
});

test("empty sides, blank lines and one-line ranges use Git coordinates", () => {
  expect(renderUnifiedDiff("", "\n")).toBe("@@ -0,0 +1 @@\n+");
  expect(renderUnifiedDiff("one\n", "")).toBe("@@ -1 +0,0 @@\n-one");
  expect(renderUnifiedDiff("a", "b")).toBe(["@@ -1 +1 @@", "-a", marker, "+b", marker].join("\n"));
});

test("six common lines merge changes and seven separate them, with shifted new coordinates", () => {
  const common = "1\n2\n3\n4\n5\n6\n";
  expect(renderUnifiedDiff("a\n" + common + "b\n", "A\nextra\n" + common + "B\n")).toBe([
    "@@ -1,8 +1,9 @@", "-a", "+A", "+extra", " 1", " 2", " 3", " 4", " 5", " 6", "-b", "+B",
  ].join("\n"));
  expect(renderUnifiedDiff("a\n" + common + "7\nb\n", "A\nextra\n" + common + "7\nB\n")).toBe([
    "@@ -1,4 +1,5 @@", "-a", "+A", "+extra", " 1", " 2", " 3",
    "@@ -6,4 +7,4 @@", " 5", " 6", " 7", "-b", "+B",
  ].join("\n"));
});

test("EOF markers follow the affected deletion, addition or shared context line", () => {
  expect(renderUnifiedDiff("same\nlast", "same\nlast\n")).toBe([
    "@@ -1,2 +1,2 @@", " same", "-last", marker, "+last",
  ].join("\n"));
  expect(renderUnifiedDiff("last\n", "last")).toBe(["@@ -1 +1 @@", "-last", "+last", marker].join("\n"));
  expect(renderUnifiedDiff("a\nlast", "b\nlast")).toBe(["@@ -1,2 +1,2 @@", "-a", "+b", " last", marker].join("\n"));
});

test("CRLF and bare CR content are preserved verbatim", () => {
  expect(renderUnifiedDiff("one\r\ntwo\r\nend\r", "one\r\ntwo\nend\r")).toBe([
    "@@ -1,3 +1,3 @@", " one\r", "-two\r", "+two", " end\r", marker,
  ].join("\n"));
});

test("line count and edit distance limits fall back to a whole-file hunk, including common lines", () => {
  const common = "same\n".repeat(20_000);
  expect(renderUnifiedDiff(common + "old", common + "new")).toBe([
    "@@ -1,20001 +1,20001 @@", "-same\n".repeat(20_000) + "-old", marker,
    "+same\n".repeat(20_000) + "+new", marker,
  ].join("\n"));
  const before = "shared\n" + "old\n".repeat(501);
  const after = "shared\n" + "new\n".repeat(501);
  expect(renderUnifiedDiff(before, after)).toBe(
    "@@ -1,502 +1,502 @@\n-shared\n" + "-old\n".repeat(501) + "+shared\n" + "+new\n".repeat(500) + "+new",
  );
});

// Read both coordinates and verify context/deletions against the exact old line bytes.
function applyHunks(oldLines: string[], patch: string): string {
  const result: string[] = [];
  const rows = patch ? patch.split("\n") : [];
  let oldIndex = 0;
  let row = 0;
  while (row < rows.length) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/.exec(rows[row++]!);
    if (!header) throw new Error("Invalid hunk header");
    const oldCount = Number(header[2] ?? 1);
    const newCount = Number(header[4] ?? 1);
    const oldStart = Number(header[1]) - Number(oldCount > 0);
    const newStart = Number(header[3]) - Number(newCount > 0);
    expect(oldStart).toBeGreaterThanOrEqual(oldIndex);
    result.push(...oldLines.slice(oldIndex, oldStart));
    expect(result.length).toBe(newStart);
    oldIndex = oldStart;
    while (row < rows.length && !rows[row]!.startsWith("@@ ")) {
      const line = rows[row++]!;
      let value = line.slice(1);
      if (rows[row] === marker) row++;
      else value += "\n";
      expect([" ", "+", "-"]).toContain(line[0]!);
      if (line[0] !== "+") expect(oldLines[oldIndex++]).toBe(value);
      if (line[0] !== "-") result.push(value);
    }
    expect(oldIndex - oldStart).toBe(oldCount);
    expect(result.length - newStart).toBe(newCount);
  }
  return result.concat(oldLines.slice(oldIndex)).join("");
}

// Independent edit-distance oracle for the small generated examples.
function editDistance(before: string[], after: string[]): number {
  let previous = Array.from({ length: after.length + 1 }, (_, j) => j);
  for (const [i, oldLine] of before.entries()) {
    const next = [i + 1];
    for (const [j, newLine] of after.entries()) {
      next.push(oldLine === newLine ? previous[j]! : 1 + Math.min(previous[j + 1]!, next[j]!));
    }
    previous = next;
  }
  return previous[after.length]!;
}

test("500 seeded line diffs round-trip with a minimal number of edits", () => {
  let state = 0x57191;
  function random(limit: number): number {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * limit);
  }
  const samples = ["repeat\n", "\n", "repeat\n", "x\r\n", "+++\n", "@@\n", "内容\n"];
  const sample = () => samples[random(samples.length)]!;
  for (let i = 0; i < 500; i++) {
    const before = Array.from({ length: random(40) }, sample);
    const after = before.slice();
    const edits = random(12);
    for (let j = 0; j < edits; j++) {
      after.splice(random(after.length + 1), random(4), ...Array.from({ length: random(4) }, sample));
    }
    // A nonempty extra line without LF models EOF without introducing a phantom empty line.
    if (random(2)) before.push("end");
    if (random(2)) after.push("end");
    const patch = renderUnifiedDiff(before.join(""), after.join(""));
    expect(applyHunks(before, patch)).toBe(after.join(""));
    expect(patch.split("\n").filter((line) => /^[+-]/.test(line)).length).toBe(editDistance(before, after));
  }
});

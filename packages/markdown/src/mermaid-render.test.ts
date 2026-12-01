import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { categoricalPalette, compactDecisions, diagramHeader, finalizeSvg, polishSvg } from "./diagram-svg.js";
import { flattenColor, type DiagramTheme } from "./diagram-theme.js";

const theme: DiagramTheme = {
  background: "#fffdf9", foreground: "#29251f", line: "#625b51", accent: "#c73920", muted: "#756d62",
  surface: "#f8f6f1", border: "#d9d2c7", font: "system-ui, sans-serif", dark: false,
};

/**
 * ELK (inside beautiful-mermaid) inspects and patches globals when it first loads, and other
 * test files leave DOM shims behind; real rendering therefore runs in a clean Bun process,
 * with a `document` stub like the browser main thread it targets.
 */
function renderInCleanProcess(): Record<string, unknown> {
  const module = fileURLToPath(new URL("./mermaid-render.ts", import.meta.url));
  const script = `
    globalThis.document = {};
    const { renderDiagram } = await import(${JSON.stringify(module)});
    const theme = ${JSON.stringify(theme)};
    const flow = await renderDiagram("graph LR\\n  CLI[CLI / TUI] --> RT[Runtime]\\n  RT --> PH[插件宿主]", theme);
    const decision = await renderDiagram("flowchart LR\\n  A[开始] --> B{找到同一轮的 turn.completed?}\\n  B -->|找到| C[结束]\\n  B -->|没找到| D[恢复]", theme);
    const sequence = await renderDiagram("sequenceDiagram\\n  桌面端->>Runtime: 发送\\n  Runtime-->>桌面端: 回复", theme);
    let pie;
    try { await renderDiagram('pie title 占比\\n  "A": 1', theme); pie = "rendered"; } catch (error) { pie = error.message; }
    console.log(JSON.stringify({ flow: { engine: flow.engine, width: flow.width, head: flow.svg.slice(0, 80), label: flow.svg.includes("插件宿主"),
      remote: /@import|fonts\\.googleapis\\.com/.test(flow.svg), rounded: flow.svg.includes('rx="8"'), background: /background:/.test(flow.svg.slice(0, 400)) },
      decision: { height: decision.height, dashed: decision.svg.includes('stroke-dasharray="4 3"'), diamond: decision.svg.includes('data-shape="diamond"'), pill: decision.svg.includes('rx="10" ry="10"') },
      sequence: sequence.engine, pie }));`;
  const result = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as Record<string, unknown>;
}

test("renders flowcharts and sequences natively with Chinese labels and no remote fonts", () => {
  const result = renderInCleanProcess();
  expect(result.flow).toMatchObject({ engine: "beautiful", label: true, remote: false, rounded: true, background: false });
  // A decision is a dashed rounded box, so the chart stays about as tall as its text.
  expect(result.decision).toMatchObject({ dashed: true, diamond: false, pill: true });
  expect((result.decision as { height: number }).height).toBeLessThan(200);
  expect((result.flow as { width: number }).width).toBeGreaterThan(100);
  expect((result.flow as { head: string }).head).toMatch(/^<svg[^>]*width="\d/);
  expect(result.sequence).toBe("beautiful");
  // Kinds only the official renderer knows need a real document to measure text.
  expect(result.pie).toContain("界面");
});

test("reads the header after comments and sizes official SVG from its viewBox", () => {
  expect(diagramHeader("%% note\n\n  graph TD\nA-->B")).toBe("graph TD");
  const sized = finalizeSvg('<svg id="m" width="100%" style="max-width: 300px" viewBox="0 0 300 120"><style>@import url("https://x");</style></svg>', "mermaid");
  expect(sized).toMatchObject({ width: 300, height: 120 });
  expect(sized.svg).toStartWith('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="120" id="m"');
  expect(sized.svg).not.toContain("@import");
});

test("translucent theme tokens are flattened onto the background", () => {
  expect(flattenColor("rgba(55, 40, 24, 0.14)", "rgb(255, 255, 255)")).toBe("#e3e1df");
  expect(flattenColor("rgb(55 40 24 / 14%)", "rgb(255, 255, 255)")).toBe("#e3e1df");
  expect(flattenColor("rgba(255, 248, 238, 0.14)", "rgb(16, 16, 15)")).toBe("#31302e");
  expect(flattenColor("rgb(41, 37, 31)", "rgb(255, 255, 255)")).toBe("#29251f");
});

test("series colours differ between light and dark themes", () => {
  expect(categoricalPalette(theme)).toHaveLength(12);
  expect(categoricalPalette({ ...theme, dark: true })[0]).not.toBe(categoricalPalette(theme)[0]);
});

test("decisions in flowcharts become rounded boxes, leaving hexagons, metadata and comments alone", () => {
  const { source, decisions } = compactDecisions([
    "flowchart TD",
    "  A[开始] --> B{是否命中?}",
    '  B -->|是| C{"已有租约 (lease)?"}',
    "  C --> D{{六边形}}",
    "  %% E{注释}",
    "  F@{ shape: diamond }",
    "  G-->H{紧挨箭头}",
  ].join("\n"));
  expect([...decisions]).toEqual(["B", "C", "H"]);
  expect(source).toContain('B("是否命中?")');
  expect(source).toContain('C("已有租约 (lease)?")');
  expect(source).toContain("D{{六边形}}");
  expect(source).toContain("%% E{注释}");
  expect(source).toContain("F@{ shape: diamond }");
  expect(source).toContain('G-->H("紧挨箭头")');
  expect(compactDecisions("sequenceDiagram\n  A->>B: x{y}").decisions.size).toBe(0);
});

test("polish rounds boxes, dashes decisions, turns edge labels into pills and opens group headers", () => {
  const svg = [
    '<g class="subgraph" data-id="g" data-label="宿主层">',
    '  <rect x="0" y="0" width="100" height="80" rx="0" ry="0" fill="var(--_group-fill)" stroke="var(--_node-stroke)" stroke-width="1" />',
    '  <rect x="0" y="0" width="100" height="28" rx="0" ry="0" fill="var(--_group-hdr)" stroke="var(--_node-stroke)" stroke-width="1" />',
    "</g>",
    '<g class="edge-label" data-from="B" data-to="C" data-label="找到">',
    '  <rect x="10" y="40" width="41.41" height="30.3" rx="2" ry="2" fill="var(--bg)" />',
    "</g>",
    '<g class="node" data-id="A" data-label="a &gt; b" data-shape="rectangle">',
    '  <rect x="0" y="0" width="80" height="36" rx="0" ry="0" fill="var(--_node-fill)" />',
    "</g>",
    '<g class="node" data-id="B" data-label="b" data-shape="rounded">',
    '  <rect x="0" y="0" width="80" height="36" rx="6" ry="6" fill="var(--_node-fill)" />',
    "</g>",
  ].join("\n");
  const polished = polishSvg(svg, new Set(["B"]));
  expect(polished).toContain('<rect x="0" y="0" width="80" height="36" rx="8" ry="8" fill="var(--_node-fill)" />');
  expect(polished).toContain('rx="8" ry="8" fill="var(--_node-fill)" stroke-dasharray="4 3" />');
  expect(polished).toContain('<rect x="10" y="45.15" width="41.41" height="20" rx="10" ry="10" fill="var(--bg)" />');
  expect(polished).toContain('height="80" rx="10" ry="10" fill="var(--_group-fill)"');
  expect(polished).toContain('height="28" rx="0" ry="0" fill="none" stroke="none" stroke-width="1" />');
});

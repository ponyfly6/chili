import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { categoricalPalette, diagramHeader, finalizeSvg } from "./diagram-svg.js";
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
    const sequence = await renderDiagram("sequenceDiagram\\n  桌面端->>Runtime: 发送\\n  Runtime-->>桌面端: 回复", theme);
    let pie;
    try { await renderDiagram('pie title 占比\\n  "A": 1', theme); pie = "rendered"; } catch (error) { pie = error.message; }
    console.log(JSON.stringify({ flow: { engine: flow.engine, width: flow.width, head: flow.svg.slice(0, 80), label: flow.svg.includes("插件宿主"),
      remote: /@import|fonts\\.googleapis\\.com/.test(flow.svg) }, sequence: sequence.engine, pie }));`;
  const result = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as Record<string, unknown>;
}

test("renders flowcharts and sequences natively with Chinese labels and no remote fonts", () => {
  const result = renderInCleanProcess();
  expect(result.flow).toMatchObject({ engine: "beautiful", label: true, remote: false });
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

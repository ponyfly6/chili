import { beforeAll, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown, MarkdownHostProvider, preloadMarkdownFeatures } from "./index.js";

const render = (text: string, options: { streaming?: boolean; headingOffset?: 0 | 1 | 2; openFile?: boolean } = {}) =>
  renderToStaticMarkup(<MarkdownHostProvider value={options.openFile ? { openFile: () => undefined } : {}}>
    <Markdown text={text} {...(options.streaming ? { streaming: true } : {})} {...(options.headingOffset ? { headingOffset: options.headingOffset } : {})} />
  </MarkdownHostProvider>);

beforeAll(async () => { await preloadMarkdownFeatures(); });

describe("details and summary", () => {
  test("renders a GitHub-style collapsible answer with Markdown inside", () => {
    const html = render("<details><summary>参考答案</summary>\n\n**B**，因为 `x`\n\n</details>");
    expect(html).toContain("<details><summary>参考答案</summary>");
    expect(html).toContain("<strong>B</strong>");
    expect(html).toContain("<code>x</code>");
    expect(html).not.toContain("&lt;details");
  });

  test("parses Markdown inside details even without the blank lines CommonMark needs", () => {
    const html = render("<details>\n<summary>参考答案</summary>\n**B** 是对的\n</details>");
    expect(html).toContain("<summary>参考答案</summary>");
    expect(html).toContain("<strong>B</strong>");
    expect(html).not.toContain("**B**");
  });

  test("keeps the open attribute but drops event handlers", () => {
    const html = render('<details open ontoggle="alert(1)"><summary>x</summary>\n\ny\n\n</details>');
    expect(html).toContain("<details open=\"\">");
    expect(html).not.toContain("ontoggle");
    expect(html).not.toContain("alert");
  });
});

describe("HTML outside the allowlist", () => {
  test("is shown literally instead of being swallowed", () => {
    const html = render("返回 Array<string>，标签 <custom-tag>hi</custom-tag> 结束");
    expect(html).toContain("Array&lt;string&gt;");
    expect(html).toContain("&lt;custom-tag&gt;hi&lt;/custom-tag&gt;");
  });

  test("never becomes script, iframe or style elements", () => {
    const html = render("<script>alert(1)</script>\n\n<iframe src=\"https://x.test\"></iframe>\n\n<style>body{}</style>");
    expect(html).not.toMatch(/<(script|iframe|style)\b/);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;iframe");
  });

  test("escapes unknown tags inside allowed HTML", () => {
    const html = render("<details><summary>A <T> B</summary>\n\nbody\n\n</details>");
    expect(html).toContain("<summary>A &lt;T&gt; B</summary>");
  });

  test("hides HTML comments like GitHub", () => {
    expect(render("visible <!-- hidden --> text")).not.toContain("hidden");
  });
});

describe("links and images", () => {
  test("opens only safe external links, in a new window", () => {
    const html = render("[ok](https://example.com/a) [bad](javascript:alert(1)) [data](data:text/html,x)");
    expect(html).toContain('<a href="https://example.com/a" target="_blank" rel="noreferrer noopener"');
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).toContain('<span class="md-link-text">bad</span>');
  });

  test("turns remote images into link chips instead of loading them", () => {
    const html = render("![架构图](https://example.com/a.png) ![x](javascript:1)");
    expect(html).toContain('class="md-image-link" href="https://example.com/a.png"');
    expect(html).toContain("图片：架构图");
    expect(html).not.toMatch(/<img[^>]+https:/);
  });

  test("makes file references clickable only when the host can open them", () => {
    const text = "改了 `packages/core/src/plugin-host.ts:42` 和 src/app.tsx，参见 https://github.com/a/b.ts";
    const opened = render(text, { openFile: true });
    expect(opened).toContain('class="md-file-link"');
    expect(opened).toContain("<code>packages/core/src/plugin-host.ts:42</code>");
    expect(opened).toContain("在文件面板打开 src/app.tsx");
    expect(opened).toContain('href="https://github.com/a/b.ts"');
    const plain = render(text);
    expect(plain).not.toContain("md-file-link");
    expect(plain).toContain('<span class="md-file-ref"><code>packages/core/src/plugin-host.ts:42</code></span>');
  });

  test("a file link with its own words shows a file-type badge; a path in code does not", () => {
    const html = render("见 [恢复调度](packages/core/src/runtime-service.ts:314) 和 `src/app.tsx:3`，还有 [说明](docs/notes.txt)", { openFile: true });
    expect(html).toContain('data-named=""');
    expect(html).toContain('<span class="md-file-badge" aria-hidden="true">TS</span>恢复调度</a>');
    expect(html).toMatch(/<a href="#" class="md-file-link" title="在文件面板打开 src\/app.tsx:3"><code>/);
    expect(html).toContain('<span class="md-file-badge md-file-badge-generic" aria-hidden="true"></span>说明');
  });
});

describe("GitHub-flavoured Markdown", () => {
  test("handles CJK punctuation next to emphasis", () => {
    expect(render("**参考答案：**后面是解析")).toContain("<strong>参考答案：</strong>后面是解析");
  });

  test("renders nested lists, task lists, strikethrough and tables", () => {
    const html = render("- [x] 完成\n- [ ] 待办\n  - 嵌套 ~~删掉~~\n\n| 模块 | 职责 |\n| --- | --- |\n| Runtime | 调度 |");
    expect(html).toContain('<input type="checkbox" disabled="" readOnly="" checked=""/>');
    expect(html).toMatch(/<ul>\s*<li>嵌套 <del>删掉<\/del><\/li>/);
    expect(html).toContain('<div class="md-table-wrap"><table>');
    expect(html).toContain("<td>Runtime</td>");
  });

  test("keeps single newlines as line breaks", () => {
    expect(render("第一行\n第二行")).toContain("第一行<br/>");
  });

  test("shifts headings for a chat transcript", () => {
    expect(render("# 标题", { headingOffset: 1 })).toContain("<h2>标题</h2>");
  });

  test("renders GitHub alerts as labelled callouts", () => {
    const html = render("> [!WARNING]\n> 单个插件失败不影响其他插件");
    expect(html).toContain('class="md-callout md-callout-warning"');
    expect(html).toContain("警告");
    expect(html).toContain("单个插件失败不影响其他插件");
    expect(html).not.toContain("[!WARNING]");
  });
});

describe("code, math and diagrams", () => {
  test("highlights code with classes and offers copy", () => {
    const html = render("```ts\nconst ready: boolean = true;\n```");
    expect(html).toContain('<span class="md-code-lang">ts</span>');
    expect(html).toContain("hljs-keyword");
    expect(html).toContain('aria-label="复制"');
    expect(html).not.toContain("style=");
  });

  test("collapses long finished code but not code that is still streaming", () => {
    const long = `\`\`\`py\n${Array.from({ length: 40 }, (_, index) => `x = ${index}`).join("\n")}\n\`\`\``;
    expect(render(long)).toContain('data-collapsed=""');
    expect(render(long)).toContain("展开全部 40 行");
    expect(render(long.slice(0, -3), { streaming: true })).not.toContain('data-collapsed=""');
  });

  test("typesets $$ math but leaves single dollars alone", () => {
    const html = render("设 $$x^2$$，再看 $PATH 和 $5\n\n$$\n\\frac{a}{b}\n$$\n\n以及 \\(y\\)");
    expect(html).toContain("md-math-inline");
    expect(html).toContain("md-math-display");
    expect(html).toContain("katex");
    expect(html).toContain("$PATH 和 $5");
  });

  test("a complete diagram that is still rendering holds a box instead of its source; a streaming one shows its source", () => {
    const html = render("```mermaid\ngraph LR\n  A --> B\n```");
    expect(html).toContain('class="md-diagram"');
    expect(html).toContain("md-diagram-placeholder");
    expect(html).not.toContain("graph LR");
    expect(html).toContain('aria-label="复制源码"');
    const streaming = render("```mermaid\ngraph LR\n  A --> B", { streaming: true });
    expect(streaming).toContain("图表生成中");
    expect(streaming).toContain("graph LR");
    expect(streaming).not.toContain("md-diagram-placeholder");
  });
});

describe("streaming", () => {
  test("closes dangling emphasis in the block still arriving", () => {
    expect(render("答案是 **重要", { streaming: true })).toContain("<strong>重要</strong>");
    expect(render("答案是 **重要")).toContain("**重要");
  });

  test("does not show a half-written tag", () => {
    expect(render("看这里 <deta", { streaming: true })).not.toContain("&lt;deta");
  });
});

describe("diagram sizing", () => {
  test("diagrams fit the column and tall ones shrink, but never below a readable scale", async () => {
    const { diagramWidth } = await import("./MermaidBlock.js");
    expect(diagramWidth(930, 161).width).toBe("clamp(698px, 100%, 930px)");
    expect(diagramWidth(657, 1092).width).toBe("clamp(493px, min(100%, 385px), 657px)");
    expect(diagramWidth(300, 120, { aspectRatio: "300 / 120" })).toEqual({ aspectRatio: "300 / 120", width: "clamp(225px, 100%, 300px)" });
  });
});

import { beforeAll, describe, expect, test } from "bun:test";
import { preloadMarkdownFeatures } from "@chili/markdown";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageText } from "./MessageText.js";

function render(text: string): string {
  return renderToStaticMarkup(<MessageText text={text} />);
}

/** Highlighting wraps code tokens in spans; compare the escaped text itself. */
const textOf = (html: string) => html.replace(/<[^>]+>/g, "");

beforeAll(async () => { await preloadMarkdownFeatures(); });

describe("message text", () => {
  test("keeps paragraphs and single line breaks readable", () => {
    const html = render("第一行\r\n第二行\r\n\r\n另一段 & 内容");
    expect(html).toBe('<div class="md message-content"><p>第一行<br/>\n第二行</p><p>另一段 &amp; 内容</p></div>');
    expect(render("")).toBe('<div class="md message-content"></div>');
  });

  test("renders headings, nested lists, bold and inline code", () => {
    const html = render("# 一\n## 二\n### 三\n\n- **重点**\n  - 子项\n- `const x = 1`\n\n3. 第三项\n4. 第四项\n\n正文 **含 `code`**。");
    expect(html).toMatch(/<h1>一<\/h1>\s*<h2>二<\/h2>\s*<h3>三<\/h3>/);
    expect(html).toMatch(/<li><strong>重点<\/strong>\s*<ul>\s*<li>子项<\/li>/);
    expect(html).toContain("<code>const x = 1</code>");
    expect(html).toContain('<ol start="3">');
    expect(html).toContain("<strong>含 <code>code</code></strong>");
  });

  test("fenced code preserves text without rendering formatting or resources", () => {
    const html = render("```html\n<img src=https://example.com/pixel>\n**literal** [link](https://example.com)\n```\n\n结束");
    expect(html).toContain('<span class="md-code-lang">html</span>');
    expect(textOf(html)).toContain("&lt;img src=https://example.com/pixel&gt;");
    expect(html).toContain("**literal** [link](https://example.com)");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("<strong>");
    expect(html).toContain("<p>结束</p>");
  });

  test("code fences close only with a matching marker of sufficient length", () => {
    const html = render("````text\n```\n~~~\n````\n\n~~~js\nlet a = 1;\n~~~~");
    expect(html.match(/<pre>/g)).toHaveLength(2);
    expect(textOf(html)).toContain("```\n~~~");
    expect(textOf(html)).toContain("let a = 1;");
  });

  test("an unfinished fence keeps the rest as code, never as markup", () => {
    const html = render("开头\n\n```js\n# still code\n**still literal**\n<script>alert(1)</script>");
    expect(html).not.toContain("<h1>");
    expect(html).not.toContain("<strong>");
    expect(html).not.toContain("<script");
    expect(html).toContain("# still code");
    expect(html).toContain("**still literal**");
    expect(textOf(html)).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  test("unmatched inline syntax stays visible", () => {
    const html = render("**unfinished `unfinished [unfinished](");
    expect(html).toContain("**unfinished `unfinished [unfinished](");
    expect(html).not.toContain("<strong>");
    expect(html).not.toContain("<a ");
  });

  test("raw HTML cannot run script, load resources or handle events", () => {
    const html = render('<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n**<svg onload=alert(1)>**\n\n![pixel](https://example.com/track.png)\n\n<a href="javascript:alert(1)">click</a>');
    expect(html).not.toMatch(/<(?:script|img|svg)[ >]/);
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("<strong>&lt;svg onload=alert(1)&gt;</strong>");
    expect(html).toContain('<span class="md-link-text">click</span>');
    // Remote images are never fetched: they become an explicit link chip.
    expect(html).toContain('class="md-image-link" href="https://example.com/track.png"');
  });

  test("Markdown on lines inside an HTML block stays literal, as on GitHub", () => {
    const html = render('<img src=x onerror="alert(1)">\n**not bold**');
    expect(html).not.toContain("onerror");
    expect(html).toContain("**not bold**");
  });

  test("renders a reference answer folded", () => {
    const html = render("<details><summary>参考答案</summary>\n**B**\n</details>");
    expect(html).toContain("<details><summary>参考答案</summary>");
    expect(html).toContain("<strong>B</strong>");
  });

  test("safe links use only absolute HTTP and HTTPS with external navigation protections", () => {
    const html = render("[**站点**](HTTPS://example.com/path?q=a&b=c) 和 [文档](http://example.com/a%20b)");
    expect(html).toContain('<a href="https://example.com/path?q=a&amp;b=c" target="_blank" rel="noreferrer noopener" title="https://example.com/path?q=a&amp;b=c"><strong>站点</strong></a>');
    expect(html).toContain('<a href="http://example.com/a%20b" target="_blank" rel="noreferrer noopener"');
  });

  test("unsafe, ambiguous or credential-bearing URLs are never linked", () => {
    const unsafeUrls = [
      "javascript:alert", "data:text/html,script", "ftp://example.com", "//example.com", "/relative",
      "https://user:password@example.com", "https://user@example.com", "https://@example.com",
      "https://example.com/a\tb", "https://example.com/a\nb", "https://example.com/a\rb",
      "https://example.com/\u0000", "https://example.com/\u007f", "https://example.com/\u0085",
      "https://example.com/%0A", "https://example.com/%00", "https://example.com/%7f",
      "https://example.com/%E2%80%A8", "https://example.com/\\path", "https://example.com/%invalid",
    ];
    for (const url of unsafeUrls) {
      const html = render(`[可疑]( ${url}) [可疑](${url})`);
      expect(html).toContain("可疑");
      // A bare https prefix may be autolinked, but only as exactly the text it shows.
      for (const anchor of html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)) {
        expect(anchor[2]).toBe(anchor[1]!.replace(/\/$/, anchor[2]!.endsWith("/") ? "/" : ""));
        expect(anchor[1]).toMatch(/^https?:\/\/[^@\s]+$/);
      }
      expect(html).not.toMatch(/href="(?!https?:)/);
    }
  });

  test("a maximum-length unfinished message stays intact", () => {
    const text = "[".repeat(32_768);
    const started = performance.now();
    expect(render(text)).toBe(`<div class="md message-content"><p>${text}</p></div>`);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

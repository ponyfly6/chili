import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectFilesPanel } from "./ProjectFilesPanel.js";
import type { ControlTransport } from "./transport.js";

const transport = {
  listProjectDirectory: async () => ({ path: "", entries: [], truncated: false }),
  readResult: async () => ({ status: "unavailable", reason: "missing" }),
  diff: async () => ({ scope: "workspace", text: "", truncated: false }),
} as unknown as ControlTransport;

test("the files view opens with a filter, a tree toggle and the project root in its path", () => {
  const html = renderToStaticMarkup(<ProjectFilesPanel transport={transport} sessionId="s" projectName="chili" />);
  expect(html).toContain('aria-label="筛选文件"');
  expect(html).toContain('aria-label="隐藏文件树"');
  expect(html).toContain('<nav class="project-files-crumbs" aria-label="文件路径"><span>chili</span></nav>');
  expect(html).toContain("从左侧选择一个文件查看");
  expect(html).not.toContain("project-files-tabs");
});

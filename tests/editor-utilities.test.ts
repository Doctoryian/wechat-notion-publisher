import test from "node:test";
import assert from "node:assert/strict";
import { documentOutline, findLiteral, writingStats } from "../src/lib/editor-utilities";

test("编辑器目录按真实行号定位，跳过围栏代码和非标题", () => {
  const body = "# 开始\r\n\r\n~~~js\r\n## 代码中\r\n~~~\r\n### 第二节 ###\r\n#无空格";
  assert.deepEqual(documentOutline(body, "markdown"), [
    { line: 1, level: 1, title: "开始" }, { line: 6, level: 3, title: "第二节" },
  ]);
  assert.deepEqual(documentOutline("<h1>起点</h1>\n<h3><b>测试</b></h3>", "html"),
    [{ line: 1, level: 1, title: "起点" }, { line: 2, level: 3, title: "测试" }]);
});

test("查找按 CodeMirror 的 LF 坐标，视特殊字符为字面量，支持中英文与 emoji", () => {
  assert.deepEqual(findLiteral("🙂\r\n[A*]\n[a*]", "[a*]", false), [{ from: 3, to: 7 }, { from: 8, to: 12 }]);
  assert.deepEqual(findLiteral("🙂\r\n[A*]\n[a*]", "[a*]", true), [{ from: 8, to: 12 }]);
  assert.deepEqual(findLiteral("你好你好", "", false), []);
  assert.deepEqual(findLiteral("甲乙甲乙", "甲乙", true), [{ from: 0, to: 2 }, { from: 2, to: 4 }]);
});

test("字数统计排除 Markdown 和 HTML 的链接目标、标签与图片地址", () => {
  assert.equal(writingStats("# 标题\n[内容](https://example.invalid) **hello** world ![图](asset://asset_000)", "markdown").words, 6);
  assert.equal(writingStats('<h2>标题</h2><p>中文 hello world</p><img src="asset://abc">', "html").words, 6);
  assert.equal(writingStats("", "markdown").words, 0);
});

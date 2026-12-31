/**
 * Invoked via verify-a1-browser.mjs in creator, local-writing or local-snippets mode. Reuse the isolated Next,
 * temporary Chrome profile, mock services and external-request block from A1.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

export async function verifyCreator({ cdp, baseUrl, seeded, mock, outDir, dataDir, localOnly, snippetsOnly, failNextThemeSample }) {
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(path.dirname(fs.realpathSync(dataDir)), fs.realpathSync(os.tmpdir()));
  assert.match(path.basename(dataDir), /^wx-pub-a1-data-/);
  const run = (expr) => cdp.evalJs(expr);
  const wait = (expr, label) => cdp.waitFor(expr, 10000, label);
  const q = JSON.stringify;
  const el = (selector) => "document.querySelector(" + q(selector) + ")";
  const txt = (value) => "document.body.innerText.includes(" + q(value) + ")";
  const visible = (node) => "(" + node + ")?.getClientRects().length";
  const button = (name, scope = "") => "[...document.querySelectorAll(" + q((scope + " button").trim()) +
    ")].find(b=>b.getClientRects().length && b.textContent.trim()===" + q(name) + ")";
  const clickNode = async (node) => {
    await wait(visible(node) + " && !(" + node + ").disabled", "enabled " + node);
    await run("(" + node + ").click()");
  };
  const click = (selector) => clickNode(el(selector));
  const press = (name, scope) => clickNode(button(name, scope));
  const set = async (selector, value) => {
    await wait(visible(el(selector)) + " && !" + el(selector) + ".matches(':disabled')");
    await run("((x,v)=>{const s=x instanceof HTMLSelectElement; " +
      "Object.getOwnPropertyDescriptor(Object.getPrototypeOf(x),'value').set.call(x,v);" +
      "x.dispatchEvent(new Event(s?'change':'input',{bubbles:true}))})(" + el(selector) + "," + q(value) + ")");
  };
  const goto = async (route) => {
    await cdp.goto(baseUrl + route);
    await wait("location.pathname === " + q(route.split(/[?#]/)[0]));
  };
  const api = async (url, data) => {
    const response = await fetch(baseUrl + url, data === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json", "x-workbench-csrf": seeded.csrf },
      body: JSON.stringify(data),
    });
    assert.ok(response.ok, url + " returned " + response.status + " for " + (data?.action ?? "fixture"));
    return response.json();
  };
  const action = (name, body = {}) => api("/api/drafts", { action: name, ...body });
  const getDraft = async (id) => (await api("/api/drafts/" + id)).draft;
  const recent = () => action("list_summaries", { recent: true, pageSize: 6 });
  const shots = [[1440, 900], [1024, 768], [390, 844]];
  const snapshots = [];
  const screenshot = async (name) => {
    for (const [w, h] of shots) {
      await cdp.setViewport(w, h);
      if (w < 960 && ["proofread", "local-theme", "motifs", "snippets"].includes(name)) {
        await click('[data-testid="narrow-tab-tools"]');
        await wait(visible(el(".editor-pane-drawer")));
      }
      await delay(240);
      const geometry = await run(`(() => {
        const nav = [...document.querySelectorAll(".studio-nav a")].map(a => a.getAttribute("href"));
        const headings = [...document.querySelectorAll("h1,h2")].filter(h=>h.getClientRects().length).map(h => h.innerText);
        const inner = document.querySelector(".creator-rows")?.getBoundingClientRect();
        const rows = [...document.querySelectorAll("[data-draft-id]")];
        const fullyVisible = rows.filter(r => {
          const rect=r.getBoundingClientRect();
          return rect.top>=Math.max(0,inner?.top??0) && rect.bottom<=Math.min(innerHeight,inner?.bottom??innerHeight);
        }).length;
        return { width:document.documentElement.scrollWidth, view:innerWidth, headings, nav,
          height:document.documentElement.scrollHeight, viewport:innerHeight, items:rows.length, fullyVisible,
          focus:document.activeElement?.tagName, selected:document.querySelector(".studio-nav [aria-current=page]")?.innerText,
          controls:[...document.querySelectorAll("input,button,select")].filter(x=>x.getClientRects().length)
            .map(x=>x.getAttribute("aria-label")||x.getAttribute("title")||x.textContent.trim().slice(0,36)) };
      })()`);
      if (name==="home" || name==="library") {
        assert.deepEqual(geometry.nav, ["/", "/drafts", "/settings"]);
        assert.ok(geometry.fullyVisible>0 && geometry.items===(name==="home"?6:10));
      }
      snapshots.push({ name, ...geometry });
      if (name.startsWith("library")) assert.ok(geometry.height <= h + 1, "unexpected page-level scroll at " + w);
      assert.ok(geometry.width <= geometry.view + 1, name + " horizontal overflow: " + JSON.stringify(geometry));
      if (name === "motifs" || name === "local-home") {
        const primary = name === "motifs" ? '[data-testid="insert-static-motif"]' : '[data-tool="export"]';
        const inView = await run(`(() => {
          const target=document.querySelector(${q(primary)});
          const r=target.getBoundingClientRect();
          return r.width>0 && r.top>=0 && r.bottom<=innerHeight &&
            target.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
        })()`);
        assert.equal(inView, true, name + " primary action outside the viewport at " + w);
      }
      await cdp.screenshot(path.join(outDir, name + "-" + w + ".png"));
    }
    await cdp.setViewport(...shots[0]);
  };
  const cm = el('[data-testid="cm6-markdown-editor"]') + "?.__cm6Inspect?.()";
  const ready = () => wait("location.pathname.startsWith('/editor/') && " + cm);
  const saved = () => wait(el('[data-testid="save-status"]') + "?.innerText.includes('已保存到本机')");
  const back = () => click('.editor-cmdbar a[href="/drafts"]');
  const rows = ".creator-list-open";
  const list = (total) => wait(el(".creator-list-bar label") + "?.innerText.includes(" + q("· " + total + " 篇") + ")");
  const management = (name) => click('[aria-label="管理文章 ' + name + '"]');
  const result = [];
  const errors = [];
  async function check(name, test) {
    await cdp.setViewport(...shots[0]);
    try {
      await test();
      console.log("  ✔ " + name);
      result.push(name);
    } catch (err) {
      errors.push(err);
      console.error("  ✘ " + name + ": " + err.message);
      await cdp.screenshot(path.join(outDir, "failure-" + errors.length + ".png"));
      await cdp.pressEscape();
    }
  }

  if (localOnly) {
    assert.equal((await api("/api/session")).isolatedTestMode, true);
    const initial = await api("/api/settings");
    for (const key of ["aiProviders", "wechatAccounts", "notionSources"]) assert.deepEqual(initial[key], []);
    assert.equal((await recent()).total, 0);
    const remoteRoutes = [];
    const samples = [];
    cdp.on("Network.requestWillBeSent", ({ request }) => {
      const url = new URL(request.url);
      if (/^\/api\/(ai|notion|wechat)(\/|$)/.test(url.pathname)) remoteRoutes.push(url.pathname);
      if (url.pathname === "/api/render" && request.postData?.includes("主题样稿标题")) {
        samples.push(JSON.parse(request.postData).themeId);
      }
    });
    const test = (id) => '[data-testid="' + id + '"]';
    const key = async (name, code, modifiers = 0) => {
      for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", {
        type, key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers,
      });
    };
    const media = (value) => cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value }],
    });
    const assertReduced = async () => {
      const unexpected = await run(`(() => {
        const nodes = document.querySelectorAll(".studio,.studio *,dialog,dialog *");
        return [...nodes].filter(n => [null,"::before","::after"].some(pseudo => {
          const style=getComputedStyle(n,pseudo);
          return style.animationName !== "none" || style.transitionDuration !== "0s";
        })).map(n => n.tagName + "." + n.getAttribute("class")).slice(0,5);
      })()`);
      assert.deepEqual(unexpected, []);
    };
    const localCheck = async (name, callback) => {
      await check(name, callback);
      if (errors.length) throw errors[0]; // Remaining checks depend on the exact same article.
    };
    if (snippetsOnly) {
      const source = "第一段  \r\n\r\n第二段";
      const header = "> 本期导读\n沿桥走到河边";
      const footer = "---\n下次见。";
      const combined = "> 本期导读\r\n沿桥走到河边\r\n\r\n第一段  \r\n\r\n第二段\r\n\r\n---\r\n下次见。";
      const { draft } = await api("/api/drafts", { title: "本机片段测试", markdown: source });
      const route = "/editor/" + draft.id;
      const personaRoute = "/api/ai/personas";
      const headerButton = test("ai-insert-header-snippet");
      const footerButton = test("ai-insert-footer-snippet");
      let selected;
      await localCheck("常用片段按需读取，本机读取失败可重试且原稿不变", async () => {
        await goto(route);
        await ready();
        await click(test("tool-trigger-proof"));
        await wait(visible(el(test("local-article-audit"))));
        assert.deepEqual(remoteRoutes, []);
        await click(test("tool-tab-snippets"));
        await wait(txt("未能读取本机片段"));
        await press("重新读取", test("local-snippets"));
        await wait(visible(el(test("ai-persona-manage-btn"))));
        assert.deepEqual(remoteRoutes, [personaRoute, personaRoute]);
        assert.equal((await getDraft(draft.id)).revision, draft.revision);
        assert.equal(await cdp.getMarkdownDoc(), source);
      });
      await localCheck("无模型、无提示词保存文首文末，选择不自动改稿", async () => {
        await click(test("ai-persona-manage-btn"));
        await set(test("persona-name-input"), "河岸手记");
        await click(test("persona-save-btn"));
        await wait(txt("请填写文首或文末片段"));
        assert.deepEqual(remoteRoutes, [personaRoute, personaRoute]);
        await set(test("persona-header-input"), header);
        await set(test("persona-footer-input"), footer);
        assert.equal(await run(el(test("persona-prompt-input")) + ".value"), "");
        await click(test("persona-save-btn"));
        await wait(txt("已保存片段「河岸手记」"));
        await click('dialog[open] button[aria-label="关闭对话框"]');
        await wait(visible(el(headerButton)) + " && " + visible(el(footerButton)));
        selected = await run(el(test("ai-persona-select")) + ".value");
        assert.match(selected, /^persona_/);
        assert.equal((await getDraft(draft.id)).revision, draft.revision);
        assert.equal(await cdp.getMarkdownDoc(), source);
        await screenshot("snippets");
      });
      await localCheck("手动插入首尾，CRLF 与行尾空格、片段和正文重开保真", async () => {
        await click(headerButton);
        await wait(cm + ".fullDoc===" + q("> 本期导读\r\n沿桥走到河边\r\n\r\n" + source));
        await click(footerButton);
        await wait(cm + ".fullDoc===" + q(combined));
        await saved();
        assert.equal((await getDraft(draft.id)).markdown, combined);
        await goto(route);
        await ready();
        assert.equal(await cdp.getMarkdownDoc(), combined);
        await click(test("tool-trigger-proof"));
        await click(test("tool-tab-snippets"));
        await wait(el(test("ai-persona-select")) + "?.options.length > 1");
        await set(test("ai-persona-select"), selected);
        await wait(visible(el(headerButton)));
        assert.equal(await cdp.getMarkdownDoc(), combined);
        await press("HTML 精修", ".editor-cmdbar .studio-segmented");
        await wait(el(headerButton) + "?.disabled && " + el(footerButton) + "?.disabled");
        await saved();
        const final = await getDraft(draft.id);
        assert.equal(final.activeMode, "html");
        assert.equal(final.markdown, combined);
        assert.deepEqual(remoteRoutes, Array(4).fill(personaRoute), "only local persona CRUD may be used");
        for (const [name, count] of Object.entries(mock.stats)) assert.equal(count, 0, name);
      });
      fs.writeFileSync(path.join(outDir, "creator-dom.json"), JSON.stringify(snapshots, null, 2));
      return result.length;
    }
    const draftTitle = "纸上山河 · 不连接模型也能写";
    const body = "## 沿河而行\n早春的水声，落在桥上。  \n\n必须转发这篇文章。\n\n";
    let id, finalDoc;
    const copyButton = 'button[aria-label="复制富文本（手工补图）"]';
    const stubClipboard = () => run(`(() => {
      const state = window.__copyTest = { renders: 0, rich: 0, plain: 0 };
      const original = window.fetch;
      const pause = () => new Promise(resolve => { state.resume = () => { delete state.resume; resolve(); }; });
      window.fetch = async (url,init) => {
        const result = await original(url,init);
        if (String(url).endsWith("/api/render") && init?.body?.includes('"copy_richtext"')) {
          state.renders++;
          if (state.delay === 'render') await pause();
        }
        return result;
      };
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
        async write(items) {
          state.rich++;
          if (state.deny) throw new DOMException("synthetic denial", "NotAllowedError");
          state.html = await (await items[0].getType("text/html")).text();
          state.body = await (await items[0].getType("text/plain")).text();
          if (state.delay === 'write') await pause();
        },
        async writeText(text) { state.plain++; state.body = text; }
      }});
      state.restore = () => { window.fetch=original; delete navigator.clipboard; delete window.__copyTest; };
    })()`);
    await localCheck("空库零配置、三视口键盘焦点、有限动效与减少动态效果", async () => {
      await media("no-preference");
      await goto("/");
      await wait(txt("还没有本地稿件") + " && " + txt("无需 AI"));
      const motion = await run(`(() => { const s=getComputedStyle(document.querySelector(".creator-signature"));
        return [s.animationName,s.animationIterationCount]; })()`);
      assert.deepEqual(motion, ["studio-ink", "1"]);
      await media("reduce");
      await screenshot("first-run");
      for (const [w, h] of shots) {
        await cdp.setViewport(w, h);
        await assertReduced();
        await run("document.querySelector('.studio-home-link').focus()");
        await key("Tab", 9);
        assert.equal(await run("document.activeElement.matches('.studio-nav-link:focus-visible') && " +
          "getComputedStyle(document.activeElement).outlineStyle !== 'none'"), true);
      }
    });
    async function dropDraftFiles(files) {
      await wait(visible(el("dialog .creator-import-zone")));
      const accepted = await run("(() => { const dataTransfer=new DataTransfer();" +
        "for (const [name,body] of " + q(files) + ") dataTransfer.items.add(new File([body], name));" +
        "const zone = document.querySelector('dialog .creator-import-zone');" +
        "return !zone.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer})); })()");
      assert.equal(accepted, true, "the editor must not navigate to a dropped file");
    }
    await localCheck("空库提纲只预览；备份失败与空列表分开，重试可恢复；取消导入零写入", async () => {
      assert.equal(await run("document.querySelectorAll('.creator-template').length"), 3);
      await click(".creator-template");
      await press("实用教程", "dialog");
      await wait(txt("## 操作步骤"));
      await press("取消", "dialog");
      await wait("!document.querySelector('dialog[open]')");
      await run(`(() => {
        const original=window.fetch;
        window.fetch=(url,init)=>{
          if (String(url).endsWith("/api/drafts") && init?.body?.includes('"backup_list"')) {
            window.fetch=original;
            return Promise.resolve(Response.json({error:"读取失败"},{status:503}));
          }
          return original(url,init);
        };
      })()`);
      await press("从文件导入");
      await wait(txt("未能读取自动备份"));
      assert.equal(await run(txt("暂无可恢复")), false);
      await press("重新读取备份", "dialog");
      await wait(txt("暂无可恢复的自动备份"));
      await dropDraftFiles([["稿一.md", "一"], ["稿二.md", "二"]]);
      await wait(txt("请一次选择一个本地文件"));
      const literal = '<img src="https://invalid.example/never-request-this.png">\n只读文本';
      await dropDraftFiles([["原样.md", literal]]);
      await wait(visible(el(test("import-preview"))));
      assert.equal(await run(el(test("import-preview")) + ".textContent"), literal);
      assert.equal(await run("document.querySelectorAll('dialog img').length"), 0);
      await wait("document.activeElement.textContent==='原样.md'");
      await press("取消", "dialog");
      await wait("document.activeElement.matches('dialog input[type=file]')");
      await cdp.pressEscape();
      await wait("!document.querySelector('dialog[open]')");
      assert.equal((await recent()).total, 0);
    });
    await localCheck("未配置公众号、Notion、AI 时新建、写入、保存并重开", async () => {
      await press("新建本地草稿");
      await ready();
      id = await run("location.pathname.split('/').pop()");
      assert.equal(await run("!!" + el(test("publish-draft-btn"))), false);
      await wait("document.activeElement.matches('.editor-title-input')", "new blank draft should start at the title");
      assert.equal(await run("document.activeElement.dispatchEvent(new KeyboardEvent('keydown'," +
        "{key:'Enter',isComposing:true,cancelable:true,bubbles:true}))"), true);
      assert.equal(await run("document.activeElement.matches('.editor-title-input')"), true);
      assert.equal(await run(txt("添加封面（可选）")), true);
      await set('textarea[aria-label="文章标题"]', draftTitle);
      await wait(el(test("export-current-draft")) + ".disabled", "pending changes must not export an older snapshot");
      await key("Enter", 13);
      await wait("document.activeElement.matches('.cm-content')", "Enter moves from title to body");
      await cdp.send("Input.insertText", { text: body });
      await wait(cm + ".fullDoc===" + q(body), "typed body");
      await saved();
      const record = await getDraft(id);
      assert.equal(record.title, draftTitle);
      assert.equal(record.markdown, body);
      await goto("/editor/" + id);
      await ready();
      assert.equal(await cdp.getMarkdownDoc(), body);
      assert.equal(await run("!!" + el(test("tool-trigger-ai"))), false);
      await screenshot("local-editor");
    });
    await localCheck("本地文字体检定位原文、选区无 AI 干扰、检查不改稿", async () => {
      await click(test("tool-trigger-proof"));
      await wait(visible(el(test("ai-audit-jump-btn"))));
      await assertReduced();
      await screenshot("proofread");
      await click(test("ai-audit-jump-btn"));
      await wait(cm + ".selection.to > " + cm + ".selection.from", "local rule selection");
      const sel = await run(cm + ".selection");
      assert.equal(body.slice(sel.from, sel.to), "必须转发");
      assert.equal(await run("!!" + el(test("ai-selection-bar"))), false);
      await click(test("local-writing-tools") + " .creator-inline button:last-child");
      await wait(visible(el(test("publish-check-panel"))));
      assert.equal(await cdp.getMarkdownDoc(), body);
      await cdp.pressEscape();
      await wait("!" + el(test("editor-tool-drawer")) + " && !" + el("#editor-tool-pane"));
      await wait("document.activeElement.dataset.testid === 'tool-trigger-proof'", "keyboard focus restored");
      assert.equal((await getDraft(id)).markdown, body);
    });
    await localCheck("首页快捷排版、样稿失败仅重试缺失项、主题与字号同步预览", async () => {
      await goto("/");
      await wait(txt(draftTitle));
      await screenshot("local-home");
      failNextThemeSample();
      await click('[data-tool="theme"]');
      await ready();
      await wait(txt("重试样稿"));
      assert.equal(await run("location.hash"), "#theme");
      await press("重试样稿");
      await wait("document.querySelectorAll('.theme-card iframe[sandbox=\"\"]').length===12", "12 isolated cards");
      assert.equal(samples.length, 13);
      assert.equal(samples.filter((value) => value === "tech-blue").length, 2);
      assert.equal(await run("!!" + el(test("open-ai-layout"))), false);
      await click(test("theme-card-tech-blue"));
      await wait(el(test("theme-card-tech-blue")) + ".getAttribute('aria-pressed')==='true'");
      await screenshot("local-theme");
      await click(test("show-adjust"));
      await set('input[aria-label="正文字号"]', "17");
      await wait(txt("科技蓝 · 17px") + " && " + el(".wb-phone iframe") + "?.srcdoc.includes('沿河而行')", "phone preview with adjusted theme");
      await saved();
      const record = await getDraft(id);
      assert.equal(record.themeId, "tech-blue");
      assert.equal(record.themeFontSize, 17);
      assert.equal(record.markdown, body);
    });
    await localCheck("12 个本地图案、6 色、横向分隔线 PNG、仅插入光标处", async () => {
      await click(test("show-motifs"));
      await wait(visible(el(".motif-preview svg")));
      assert.equal(await run("document.querySelectorAll('.motif-grid button').length"), 12);
      assert.equal(await run("document.querySelectorAll('.motif-inks [aria-pressed]').length"), 6);
      await press("日出", ".motif-grid");
      await click('.motif-inks [aria-label="松石"]');
      await press("分隔线", ".motif-caption");
      await wait(visible(el('.motif-preview svg[aria-label="松石 · 日出分隔线预览"]')));
      await assertReduced();
      await screenshot("motifs");
      assert.equal(await cdp.getMarkdownDoc(), body);
      await run("document.querySelector('.cm-content').focus()");
      await key("End", 35, 2);
      await wait(cm + ".selection.to===" + body.length);
      await click(test("insert-static-motif"));
      await wait(cm + ".fullDoc.includes('asset://')", "local static motif insertion");
      finalDoc = await cdp.getMarkdownDoc();
      assert.equal(finalDoc.slice(0, body.length), body);
      const ref = finalDoc.slice(body.length).match(/^!\[日出分隔线\]\(asset:\/\/(asset_[a-f0-9]{20})\)$/);
      assert.ok(ref);
      const asset = await fetch(baseUrl + "/api/assets/" + ref[1]);
      assert.equal(asset.ok, true);
      assert.match(asset.headers.get("content-type"), /image\/png/);
      const png = Buffer.from(await asset.arrayBuffer());
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1080, 144]);
      await saved();
      assert.equal((await getDraft(id)).markdown, finalDoc);
    });
    await localCheck("富文本、手动副本和纯文字降级均保留分段与补图编号；原稿与焦点保留", async () => {
      const expectedText = [
        "沿河而行", "早春的水声，落在桥上。", "必须转发这篇文章。", "【请在此处手动补图 #1（日出分隔线）】",
      ].join("\n\n");
      await stubClipboard();
      try {
        await click(copyButton);
        await wait(txt("已复制富文本"));
        const payload = await run("[__copyTest.html,__copyTest.body]");
        assert.equal(payload[1], expectedText, "text/plain must retain the original paragraph boundaries");
        for (const content of payload) {
          assert.match(content, /早春的水声/);
          assert.match(content, /手动补图 #1/);
          assert.doesNotMatch(content, /asset:\/\/|\/api\/assets\/|<img\b/i);
        }
        await run("__copyTest.deny=true");
        await click(copyButton);
        const manual = 'dialog textarea[aria-label="待手动复制的纯文字"]';
        await wait(visible(el(manual)));
        assert.equal(await run(el(manual) + ".readOnly"), true);
        assert.equal(await run(el(manual) + ".value"), expectedText);
        assert.equal(await run("document.querySelector('dialog').innerText.includes('已复制')"), false);
        assert.deepEqual(await run("[__copyTest.rich, __copyTest.plain]"), [2, 0]);
        await press("全选文字", "dialog");
        assert.equal(await run("document.activeElement=== " + el(manual) +
          " && document.activeElement.selectionStart===0 && document.activeElement.selectionEnd===document.activeElement.value.length"), true);
        await screenshot("manual-copy");
        await cdp.pressEscape();
        await wait("!document.querySelector('dialog[open]') && document.activeElement===" + el(copyButton));
        await run("delete navigator.clipboard.write");
        await click(copyButton);
        await wait(txt("仅支持纯文本复制"));
        assert.deepEqual(await run("[__copyTest.rich,__copyTest.plain,__copyTest.body]"), [2, 1, expectedText]);
        assert.equal(await cdp.getMarkdownDoc(), finalDoc);
        assert.equal((await getDraft(id)).markdown, finalDoc);
      } finally {
        await run("__copyTest.restore()");
      }
    });
    await localCheck("无 AI 导出 Markdown 与含图稿件包，备份弹窗取消不写入", async () => {
      const directory = fs.mkdtempSync(path.join(outDir, "local-files-"));
      await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: directory });
      await click(test("export-current-draft"));
      await wait(visible(el(test("export-snapshot"))));
      assert.match(await run(el(test("export-snapshot")) + ".innerText"), /纸上山河.*已保存的 v\d+/);
      assert.equal(await run("!!" + el("dialog input[type=file]")), false);
      await screenshot("local-export");
      await press("仅导出 Markdown", "dialog");
      await wait(txt("已请求下载"));
      await cdp.pressEscape();
      await wait("!document.querySelector('dialog[open]')");
      await goto("/");
      await wait(txt(draftTitle));
      await click('[data-tool="export"]');
      await press("导出稿件包", "dialog");
      const downloaded = async (suffix) => {
        for (let i = 0; i < 80; i++) {
          const file = fs.readdirSync(directory).find((item) => item.endsWith(suffix));
          if (file) return fs.readFileSync(path.join(directory, file), "utf8");
          await delay(100);
        }
        throw new Error("missing export: " + suffix);
      };
      assert.equal(await downloaded(".md"), finalDoc);
      const pack = JSON.parse(await downloaded(".json"));
      for (const ext of [".md", ".json"]) {
        const name = fs.readdirSync(directory).find((file) => file.endsWith(ext));
        assert.ok(name?.includes(draftTitle), "a single article's local filename should identify it");
      }
      assert.equal(pack.articles.length, 1);
      assert.equal(pack.articles[0].markdown, finalDoc);
      assert.equal(pack.assets.length, 1);
      assert.ok(finalDoc.includes("asset://" + pack.assets[0].id));
      await cdp.pressEscape();
      await wait("!document.querySelector('dialog[open]')");
      await click('[data-tool="archive"]');
      await wait(txt("导出全部在库文章"));
      await cdp.pressEscape();
      await wait("!document.querySelector('dialog[open]')");
      assert.equal((await recent()).total, 1);
    });
    await localCheck("快捷体检、窄窗切换与刷新保真", async () => {
      await cdp.setViewport(390, 844);
      await click('[data-tool="proof"]');
      await ready();
      await wait(visible(el(test("local-writing-tools"))));
      await run("document.querySelector('.drawer-tab-btn[aria-selected=true]').focus()");
      await key("ArrowLeft", 37);
      await wait(visible(el(test("theme-card-gallery"))));
      await key("ArrowRight", 39);
      await wait(visible(el(test("local-writing-tools"))));
      await click(test("ai-audit-jump-btn"));
      await wait(visible(el(".cm-content")));
      assert.equal(await run("!!" + el(test("ai-selection-bar"))), false);
      await run("window.__beforeRefresh = true");
      await cdp.send("Page.reload");
      await wait("!window.__beforeRefresh && " + el(test("local-writing-tools")) + " && " + cm + "?.fullDoc===" + q(finalDoc));
      const record = await getDraft(id);
      assert.equal(record.markdown, finalDoc);
      assert.equal(record.themeId, "tech-blue");
      assert.equal(record.themeFontSize, 17);
    });
    await localCheck("从提纲新建及拖入文件后直达对应副本，不覆盖原稿；斜杠菜单仅接管正文", async () => {
      await goto("/");
      await press("写作模板");
      await press("实用教程", "dialog");
      await wait(txt("## 操作步骤"));
      const outline = await run(el("dialog pre") + ".textContent");
      await press("用此模板新建", "dialog");
      await ready();
      const outlineId = await run("location.pathname.split('/').pop()");
      assert.notEqual(outlineId, id);
      assert.equal((await getDraft(outlineId)).markdown, outline);
      assert.equal(await cdp.getMarkdownDoc(), outline);
      assert.equal((await recent()).total, 2);
      await goto("/");
      await click('[data-tool="archive"]');
      const imported = "## 第一篇\r\n\r\n在纸上写字。  \r\n\r\n";
      await dropDraftFiles([["自己的文章.md", imported]]);
      await wait(visible(el(test("import-preview"))));
      assert.equal((await recent()).total, 2);
      await press("确认导入为副本", "dialog");
      await wait(txt("打开副本"));
      await click('p[role="status"] a[href^="/editor/"]');
      await ready();
      const copy = await getDraft(await run("location.pathname.split('/').pop()"));
      assert.equal(copy.title, "自己的文章");
      assert.equal(copy.markdown, imported);
      assert.equal(await cdp.getMarkdownDoc(), imported);
      assert.equal((await recent()).total, 3);
      await run("document.querySelector('.cm-content').focus()");
      await key("End", 35, 2);
      await cdp.send("Input.insertText", { text: "/" });
      const menu = test("slash-command-menu");
      await wait(visible(el(menu)));
      const active = el(menu + ' [aria-selected="true"]');
      const first = await run(active + ".dataset.testid");
      await key("ArrowUp", 38);
      await wait(active + "?.dataset.testid!==" + q(first));
      await wait("(()=>{const r=" + active + ".getBoundingClientRect(),p=" + el(menu) +
        ".getBoundingClientRect();return r.top>=p.top-1 && r.bottom<=p.bottom+1})()", "selected command scrolls into view");
      await run("document.querySelector('.editor-title-input').focus()");
      await wait("!" + el(menu));
      await key("Enter", 13);
      await wait("document.activeElement.matches('.cm-content')");
      assert.equal(await cdp.getMarkdownDoc(), imported + "/");
      await saved();
      await stubClipboard();
      try {
        await run("__copyTest.delay='render'");
        await click(copyButton);
        await wait("!!__copyTest.resume");
        assert.equal(await run(el(copyButton) + ".disabled"), true);
        await run(el(copyButton) + ".click()");
        await cdp.appendMarkdownText("渲染期间继续写。");
        await run("__copyTest.resume()");
        await wait("!" + el(copyButton) + ".disabled && " + txt("重新复制"));
        assert.deepEqual(await run("[__copyTest.renders,__copyTest.rich,__copyTest.plain]"), [1,0,0]);
        await run("__copyTest.delay='write'");
        await click(copyButton);
        await wait("!!__copyTest.resume");
        await cdp.appendMarkdownText("写入期间补充。");
        await run("__copyTest.resume()");
        await wait("!" + el(copyButton) + ".disabled && " + txt("重新复制"));
        assert.equal(await run(txt("已复制富文本")), false);
        assert.deepEqual(await run("[__copyTest.rich,__copyTest.plain]"), [1,0]);
        assert.doesNotMatch(await run("__copyTest.body"), /写入期间补充/);
        await run("__copyTest.delay=null");
        await click(copyButton);
        await wait(txt("已复制富文本"));
        assert.match(await run("__copyTest.body"), /渲染期间继续写。.*写入期间补充。/s);
        await saved();
        assert.equal((await getDraft(copy.id)).markdown, await cdp.getMarkdownDoc());
      } finally {
        await run("__copyTest.restore()");
      }
      assert.equal((await getDraft(id)).markdown, finalDoc);
      await goto("/editor/" + id);
      await ready();
    });
    await localCheck("导出校验修订号，冲突后保留输入且不下载旧稿", async () => {
      const directory = fs.mkdtempSync(path.join(outDir, "conflict-"));
      await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: directory });
      const record = await getDraft(id);
      await click(test("export-current-draft"));
      await wait(visible(el(test("export-snapshot"))));
      const update = await fetch(baseUrl + "/api/drafts/" + id, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-workbench-csrf": seeded.csrf },
        body: JSON.stringify({ expectedRevision: record.revision, title: "其他窗口已更新" }),
      });
      assert.equal(update.status, 200);
      await press("导出稿件包", "dialog");
      await wait(visible(el('dialog [role="alert"]')) + " && " + txt("文章已变更"));
      await cdp.pressEscape();
      await wait("!document.querySelector('dialog[open]')");
      await cdp.appendMarkdownText("保留我的新输入");
      await click(test("save-draft-btn"));
      await wait(visible(el(test("conflict-alert"))));
      assert.equal(await run(el(test("export-current-draft")) + ".disabled"), true);
      assert.ok((await cdp.getMarkdownDoc()).endsWith("保留我的新输入"));
      assert.equal((await getDraft(id)).markdown, finalDoc);
      assert.deepEqual(fs.readdirSync(directory), []);
      assert.deepEqual(remoteRoutes, []);
      for (const [name, count] of Object.entries(mock.stats)) assert.equal(count, 0, name);
      console.log("  LOCAL_ONLY: providers=0 accounts=0 sources=0 ai/notion/wechatRoutes=0 mockCalls=0");
    });
    fs.writeFileSync(path.join(outDir, "creator-dom.json"), JSON.stringify(snapshots, null, 2));
    return result.length;
  }

  await api("/api/settings", { action: "upsert_wechat", name: "测试订阅号 B",
    appId: "wx_b_creator_synthetic", appSecret: "mock_credential_creator_b", isDefault: false });
  const settings = await api("/api/settings");
  const account = settings.wechatAccounts.find((item) => item.name === "测试订阅号 A");
  const other = settings.wechatAccounts.find((item) => item.name === "测试订阅号 B");
  assert.ok(account && other);
  for (let index = 1; index <= 25; index++) {
    await api("/api/drafts", { title: "专栏选题 " + String(index).padStart(2, "0"),
      category: "", markdown: "仅正文".repeat(1000), author: "合成作者" });
  }
  const corpus = "# 第一节\r\n正文甲  \r\n## 第二节\r\n正文甲\r\n\r\n";
  const article = (await api("/api/drafts", { title: "编辑工具实测", markdown: corpus })).draft;
  const beforeHome = await recent();
  assert.equal(beforeHome.items.length, 6);
  assert.equal(beforeHome.total, 28);
  assert.ok(!JSON.stringify(beforeHome).includes("仅正文"));
  assert.ok(beforeHome.items.every((item) => !("markdown" in item || "htmlRefined" in item)));

  await check("首页、首次引导与真正空白稿", async () => {
    await goto("/");
    await wait(txt("28 篇文章") + " && document.querySelectorAll('[data-draft-id]').length===6");
    await wait(visible(el(".creator-guide")));
    await screenshot("home");
    await goto("/drafts?tab=local");
    await wait(txt("本地文章 · 28 篇") + " && document.querySelectorAll('.creator-list-open').length === 10");
    await screenshot("library");
    await goto("/");
    await wait(txt("28 篇文章"));
    await press("新建本地草稿");
    await ready();
    const draft = await getDraft(await run("location.pathname.split('/').pop()"));
    assert.equal(draft.markdown, "");
    assert.equal(draft.title, "");
    assert.equal(await run(cm + ".fullDoc"), "");
  });

  const search = 'input[aria-label="搜索本地草稿"]';
  await check("全文不下发，搜索翻页、回到原稿与滚动位置", async () => {
    await goto("/drafts?tab=local");
    await list(29);
    await click(".creator-list-actions button");
    await wait(txt("返回在库文章"));
    await goto("/");
    await wait(txt("29 篇文章"));
    await click('a[href="/drafts?tab=local&view=all"]');
    await wait(txt("本地文章 · 29 篇") + " && !new URLSearchParams(location.search).has('view')");
    assert.equal(await run(el(search) + ".value"), "");
    assert.equal(await run(el(".creator-rows") + ".scrollTop"), 0);
    await set(search, "专栏选题");
    await list(25);
    await click('.creator-list-bar [aria-label="下一页"]');
    await wait(txt("2 / 3"));
    await screenshot("library-search");
    const position = await run("(()=>{ const d=document.querySelector('.creator-rows');d.scrollTop=120;return d.scrollTop;})()");
    assert.ok(position > 0, "list must scroll inside its own viewport");
    const chosen = await run(el(rows) + ".dataset.draftId");
    await click(rows);
    await ready();
    assert.equal(await run("location.pathname"), "/editor/" + chosen);
    await back();
    await wait(el(search) + "?.value==='专栏选题' && " + txt("2 / 3"));
    await wait(el(".creator-rows") + "?.scrollTop===" + position);
    await click(rows);
    await ready();
    await run("history.back()");
    await wait(el(search) + "?.value==='专栏选题' && " + txt("2 / 3"));
    await wait(el(".creator-rows") + "?.scrollTop===" + position);
    await set(search, "");
    await list(29);
  });

  await check("重命名、组织、置顶、复制、批量回收与恢复", async () => {
    await goto("/drafts?tab=local");
    await set(search, "专栏选题 08");
    await list(1);
    await management("专栏选题 08");
    await press("重命名", "dialog");
    await set("dialog form input[required]", "合成管理样稿");
    await click('dialog button[type="submit"]');
    await list(0);
    await set(search, "合成管理样稿");
    await list(1);
    await management("合成管理样稿");
    await press("分类与标签", "dialog");
    await set("dialog input[list]", "深度观察");
    await set("dialog input:not([list])", "故事，专栏");
    await click('dialog button[type="submit"]');
    await wait(txt("已更新分类与标签") + " && " + txt("深度观察"));
    await management("合成管理样稿");
    await press("置顶", "dialog");
    await wait(visible(el('[aria-label="已置顶"]')));
    await management("合成管理样稿");
    await press("复制", "dialog");
    await list(2);
    await click('input[aria-label="全选本页"]');
    await wait(txt("已选 2 篇"));
    await press("导出", ".creator-list-bar");
    await wait(txt("导出所选 2 篇"));
    assert.equal(await run("!!" + el("dialog input[type=file]") + " || " + txt("本机自动备份")), false);
    await cdp.pressEscape();
    await wait("!document.querySelector('dialog[open]')");
    await press("移入回收站", ".creator-list-bar");
    await press("确认移入回收站", "dialog");
    await list(0);
    await click(".creator-list-actions button");
    await list(2);
    assert.equal(await run("document.querySelectorAll('.creator-list-open:disabled').length"), 2);
    await click('input[aria-label="全选本页"]');
    await press("恢复", ".creator-list-bar");
    await list(0);
    await press("返回在库文章");
    await list(30);
    await wait(visible(el('[aria-label="已置顶"]')));
  });

  await check("读写备份文件、仅确认后导入、原件保留", async () => {
    await goto("/drafts?tab=local");
    await press("备份与导入");
    const directory = fs.mkdtempSync(path.join(outDir, "downloads-"));
    await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: directory });
    await press("导出稿件包", "dialog");
    let file;
    for (let i = 0; i < 50 && !file; i++) {
      await delay(100);
      file = fs.readdirSync(directory).find((name) => name.endsWith(".json"));
    }
    assert.ok(file, "export must reach disk");
    const serialized = fs.readFileSync(path.join(directory, file), "utf8");
    const archive = JSON.parse(serialized);
    assert.equal(archive.format, "wx-workbench-articles");
    assert.equal(archive.assets.length, 2);
    assert.equal(archive.articles.length, (await recent()).total);
    assert.doesNotMatch(serialized, /mock_credential_creator_b|ntn_mock_a1_token_only|sec_a1_synthetic_001|sourcePageId/);
    await run("(()=>{const t=new DataTransfer(); t.items.add(new File([new Uint8Array([255,254,65])],'不合法的编码.txt'));" +
      "const x=document.querySelector('dialog input[type=file]');x.files=t.files;x.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await wait(txt("文件不是有效的 UTF-8 文本"));
    assert.equal((await recent()).total, archive.articles.length);
    const text = "# 文件导入\r\n两处空格  \r\n";
    const totalBefore = (await recent()).total;
    await run("(()=>{ const transfer = new DataTransfer(); transfer.items.add(new File([" + q(text) +
      "],'文件导入.md'));const input=document.querySelector('dialog input[type=file]');input.files=transfer.files;" +
      "input.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await wait(txt("确认导入为副本"));
    assert.equal((await recent()).total, totalBefore);
    await press("确认导入为副本", "dialog");
    await wait(txt("已导入 1 篇本地文章"));
    const imported = await recent();
    assert.equal(imported.total, totalBefore + 1);
    assert.equal((await getDraft(imported.items[0].id)).markdown, text);
    await press("备份与导入");
    await wait(txt("恢复此备份"));
    await press("恢复此备份", "dialog");
    await wait(txt("确认导入为副本"));
    await press("取消", "dialog");
    assert.equal((await recent()).total, totalBefore + 1);
    await cdp.pressEscape();
  });

  await check("目录跳转、统计、查找替换、撤销重做、专注与素材库", async () => {
    await goto("/editor/" + article.id);
    await ready();
    await wait(txt("分钟阅读"));
    await press("目录", ".creator-tools");
    await wait(txt("第 3 行"));
    await click("dialog .creator-version:last-child");
    await wait(cm + ".selection.from>0");
    const key = async (letter, shift = false) => {
      const data = { key: letter, code: "Key" + letter.toUpperCase(), windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0), modifiers: shift ? 10 : 2 };
      for (const type of ["rawKeyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { ...data, type });
    };
    await key("f", true);
    await wait(visible(el('.editor-shell[data-focus="true"]')));
    await key("f");
    await set('input[aria-label="查找正文"]', "正文甲");
    await set('input[aria-label="替换为"]', "正文乙");
    await wait(txt("1 / 2"));
    await press("全部替换");
    const changed = corpus.replaceAll("正文甲", "正文乙");
    await wait(cm + ".fullDoc===" + q(changed));
    await key("z");
    await wait(cm + ".fullDoc===" + q(corpus));
    await key("y");
    await wait(cm + ".fullDoc===" + q(changed));
    await set('input[aria-label="查找正文"]', "正文乙");
    await wait(cm + ".selection.from !== " + cm + ".selection.to");
    await run("document.querySelector('.cm-content').focus()");
    await cdp.pressEscape();
    await wait("!document.querySelector('.creator-find')");
    assert.equal(await run(el(".editor-shell") + ".dataset.focus"), "true");
    await cdp.pressEscape();
    await wait(visible(el('.editor-shell[data-focus="false"]')));
    await key("s");
    await saved();
    assert.equal((await getDraft(article.id)).markdown, changed);
    await screenshot("editor");
    await press("素材库", ".creator-tools");
    await click('dialog [aria-label="插入素材 1"]');
    await wait(cm + ".fullDoc.includes('asset://')");
    await saved();
    assert.match((await getDraft(article.id)).markdown, /asset:\/\//);
  });

  await check("恢复历史和异常输入都只建独立副本", async () => {
    const current = await getDraft(article.id);
    await action("checkpoint", { draftId: article.id, session: randomUUID(), seq: 1, baseRevision: current.revision,
      content: { ...current, markdown: "模拟中断前尚未落盘的内容" } });
    await goto("/editor/" + article.id);
    await ready();
    await press("查看恢复快照");
    await wait(txt("待恢复输入"));
    await click("dialog .creator-version");
    await wait(txt("模拟中断前尚未落盘的内容"));
    await press("恢复为本地副本", "dialog");
    await wait(txt("已恢复为本地副本"));
    const restoredId = (await recent()).items[0].id;
    assert.notEqual(restoredId, article.id);
    assert.equal((await getDraft(restoredId)).markdown, "模拟中断前尚未落盘的内容");
    assert.equal((await getDraft(article.id)).markdown, current.markdown);
    await press("历史", ".creator-tools");
    await wait(visible(el("dialog .creator-version")));
    await click("dialog .creator-version:last-child");
    await wait(visible(el(".creator-preview")));
    assert.equal(await run(el(".creator-preview") + ".textContent"), corpus);
    await press("恢复为本地副本", "dialog");
    await wait("!document.querySelector('dialog[open]')");
    const versionId = (await recent()).items[0].id;
    assert.notEqual(versionId, article.id);
    assert.equal((await getDraft(versionId)).markdown, corpus);
    assert.equal((await getDraft(article.id)).revision, current.revision);
  });

  await check("另一窗口回收后，仍可救援本页正在编辑的版本", async () => {
    const { draft } = await api("/api/drafts", { title: "跨窗口回收", markdown: "原稿不变" });
    await goto("/editor/" + draft.id);
    await ready();
    await action("manage", { operation: "trash", items: [{ id: draft.id, revision: draft.revision }] });
    await run("document.querySelector('.cm-content').focus()");
    await cdp.send("Input.insertText", { text: "另一窗口回收后的新输入" });
    await wait(cm + ".fullDoc.includes('另一窗口回收后的新输入')");
    const body = await run(cm + ".fullDoc");
    await click('[data-testid="save-draft-btn"]');
    await wait(txt("其他窗口移入回收站"));
    await press("另存当前内容为新本地副本");
    await wait("location.pathname!== " + q("/editor/" + draft.id) + " && " + cm + "?.fullDoc===" + q(body));
    const copy = await getDraft(await run("location.pathname.split('/').pop()"));
    assert.equal(copy.markdown, body);
    assert.equal(copy.sourceRef, null);
    const trash = await action("list_summaries", { trash: true, query: "跨窗口回收" });
    assert.equal(trash.items[0].id, draft.id);
    await action("manage", { operation: "restore", items: trash.items });
    assert.equal((await getDraft(draft.id)).markdown, "原稿不变");
  });

  await check("专注模式进入划词 AI 后面板可见，不触发模型", async () => {
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await cdp.setViewport(width, height);
      await goto("/editor/" + seeded.primaryDraft.id);
      await ready();
      await press("专注", ".creator-tools");
      await press("查找替换", ".creator-tools");
      await set('[aria-label="查找正文"]', "多账号草稿箱");
      await click('[data-testid="ai-selection-custom"]');
      await wait(txt("当前锁定选区") + " && " + visible(el('[data-testid="ai-copilot-pane"]')));
      assert.equal(await run(el(".editor-shell") + ".dataset.focus"), "false");
      assert.equal(mock.stats.aiCalls, 0);
      await cdp.screenshot(path.join(outDir, "selection-" + width + ".png"));
    }
  });

  await check("主题收藏与搜索、AI 风格建议零模型调用", async () => {
    await goto("/editor/" + seeded.primaryDraft.id);
    await ready();
    await click('[data-testid="tool-trigger-theme"]');
    await press("收藏当前主题");
    await wait(txt("取消收藏当前主题"));
    await press("只看收藏");
    await wait("document.querySelectorAll('.theme-card-grid button').length===1");
    await set('input[aria-label="搜索主题"]', "没有这种风格");
    await wait(txt("没有匹配的主题"));
    await set('input[aria-label="搜索主题"]', "");
    await click('[data-testid="open-ai-layout"]');
    await press("实用教程");
    assert.match(await run(el('[data-testid="ai-layout-composer"] textarea') + ".value"), /步骤编号/);
    assert.equal(mock.stats.aiCalls, 0);
    assert.ok((await api("/api/settings")).creatorPreferences.favoriteThemes.includes(seeded.primaryDraft.themeId));
  });

  await check("浏览器设置地址仍为外链；切换厂商、地址或协议清空待提交密钥，同厂模型不清空", async () => {
    await goto("/settings#ai");
    const field = '[data-testid="ai-add-key"]';
    const model = 'select[aria-label="选用预设模型"]';
    await wait(visible(el(field)) + " && !" + el(field) + ".matches(':disabled')");
    const urls = await run("Array.from(document.querySelectorAll('a.settings-guide-link[target=_blank][rel~=noreferrer]'),a=>a.href)");
    for (const url of ["https://mp.weixin.qq.com/", "https://www.notion.so/profile/integrations",
      "https://platform.deepseek.com/api_keys", "https://api-docs.deepseek.com/quick_start/pricing/"]) {
      assert.ok(urls.includes(url), "missing setup address: " + url);
    }
    const before = (await api("/api/settings")).aiProviders;
    const synthetic = "local-only-typing-sample";
    await set(field, synthetic);
    const alternative = await run("Array.from(" + el(model) + ".options).find(o=>!o.selected && o.value!=='__custom__')?.value");
    assert.ok(alternative);
    await set(model, alternative);
    assert.equal(await run(el(field) + ".value.length"), synthetic.length);
    await click('[data-testid="ai-preset-custom"]');
    await wait(txt("未保存的密钥已清空") + " && !" + el(field) + ".value");
    await set(field, synthetic);
    await set('input[name="baseUrl"]', "https://local-only.invalid/v1");
    await wait("!" + el(field) + ".value");
    await set(field, synthetic);
    await set('select[name="kind"]', "gemini");
    await wait("!" + el(field) + ".value");
    assert.deepEqual((await api("/api/settings")).aiProviders, before);
    assert.equal(mock.stats.aiCalls, 0);
  });

  await check("连接向导、Notion 单条只读检查、分组切换", async () => {
    const count = (await recent()).total;
    const reads = mock.notionQuerySizes.length;
    await goto("/settings#wechat");
    await press("配置向导");
    await click("dialog .creator-guide-step:nth-of-type(2)");
    await wait("location.hash==='#notion'");
    assert.equal(mock.notionQuerySizes.length, reads);
    await press("检测读取");
    await wait(txt("已验证可读"));
    assert.deepEqual(mock.notionQuerySizes.slice(reads), [1]);
    assert.equal((await recent()).total, count);
    await press("AI 模型", ".creator-settings-nav");
    await wait("location.hash==='#ai'");
    await press("微信公众号", ".creator-settings-nav");
    await wait("location.hash==='#wechat'");
    await press("Notion 来源", ".creator-settings-nav");
    await wait(txt("已验证可读"));
  });

  await check("线上草稿不自动读取、切换目标不混用列表", async () => {
    await goto("/drafts?tab=wechat");
    await wait(txt("点击「刷新」后才会访问微信"));
    await set(".studio-target select", other.id);
    await wait(txt("测试订阅号 B"));
    assert.equal(mock.stats.draftListCalls, 0);
    await press("刷新", ".library-shell");
    await wait(txt("本页没有线上草稿"));
    assert.equal(mock.stats.draftListCalls, 1);
    await set(".studio-target select", account.id);
    await wait(txt("点击「刷新」后才会访问微信"));
    await press("Notion 导入", ".library-toolbar");
    await wait(visible(el(".notion-browser-toolbar")));
    await press("线上草稿（只读）", ".library-toolbar");
    await wait(txt("点击「刷新」后才会访问微信"));
    assert.equal(mock.stats.draftListCalls, 1);
    assert.equal(await run(el(".studio-target select") + ".value"), account.id);
  });

  await check("Notion 导入、返回保留列表、取消不写、另建不回写", async () => {
    await goto("/drafts?tab=notion");
    await press("拉取列表", ".notion-browser-toolbar");
    await click(".wb-source-row button");
    await ready();
    const id = await run("location.pathname.split('/').pop()");
    const total = (await recent()).total;
    const reads = mock.notionQuerySizes.length;
    assert.equal((await getDraft(id)).sourceType, "notion_db");
    await back();
    await wait(txt("已导入 · 查看"));
    await click(".wb-source-row button");
    await press("取消", "dialog");
    assert.equal((await recent()).total, total);
    assert.equal(mock.notionQuerySizes.length, reads);
    await click(".wb-source-row button");
    await press("导入最新版为本地副本", "dialog");
    await ready();
    const second = await run("location.pathname.split('/').pop()");
    assert.notEqual(id, second);
    assert.equal((await getDraft(second)).sourceType, "local");
    assert.equal((await recent()).total, total + 1);
    assert.equal(mock.stats.notionWritebackCalls, 0);
    await back();
    await wait(txt("已导入 · 查看"));
    const original = await getDraft(id);
    await action("manage", { operation: "trash", items: [{ id, revision: original.revision }] });
    await click(".library-toolbar .studio-segmented-items button");
    await wait(visible(el(search)));
    await press("Notion 导入", ".library-toolbar");
    await wait(txt("在回收站"));
    await click(".wb-source-row button");
    await wait(txt("原稿在回收站"));
    await press("前往回收站", "dialog");
    await list(1);
    await press("恢复", ".creator-list-row");
    await list(0);
    await press("返回在库文章");
    await wait(visible(el(".creator-list-open:not(:disabled)")));
    await press("Notion 导入", ".library-toolbar");
    await wait(txt("已导入 · 查看"));
    assert.equal(mock.notionQuerySizes.length, reads);
  });

  await check("模拟异常推稿、账号筛选与进入核对面板不重发", async () => {
    const { operation } = await api("/api/publish", {
      action: "prepare", draftId: seeded.primaryDraft.id, expectedRevision: seeded.primaryDraft.revision, accountId: account.id,
    });
    assert.ok(operation?.operationId);
    assert.equal((await api("/api/publish?view=activity")).total, 0, "unconfirmed previews are not tasks");
    // This connection is restricted to the synthetic runner directory asserted above.
    const db = new DatabaseSync(path.join(dataDir, "app.db"));
    try {
      const change = db.prepare("UPDATE publish_operations SET status='pending_verification' WHERE operation_id=? AND status='pending_confirm'")
        .run(operation.operationId);
      assert.equal(change.changes, 1);
    } finally {
      db.close();
    }
    const log = await api("/api/publish?view=activity&pending=1");
    assert.equal(log.total, 1);
    assert.equal("snapshot" in log.items[0], false);
    await goto("/drafts?tab=local");
    await press("推稿记录");
    await wait(txt("不要直接重发"));
    await click('dialog input[type="checkbox"]');
    const filter = 'select[aria-label="按推稿账号筛选"]';
    await set(filter, other.id);
    await wait(txt("没有匹配的异常记录"));
    await set(filter, account.id);
    await wait(txt("不要直接重发"));
    await screenshot("activity");
    await click(".creator-activity a");
    await ready();
    await wait("location.hash==='#publish-history' && " + visible(el('[data-testid="tool-trigger-check"][aria-expanded="true"]')));
    assert.equal(await run("location.pathname"), "/editor/" + seeded.primaryDraft.id);
    assert.equal(mock.stats.draftAddCalls, 0);

    const fixture = new DatabaseSync(path.join(dataDir, "app.db"));
    try {
      fixture.prepare(`UPDATE publish_operations SET reconciliation_action='linked_verified_draft',
        wechat_draft_id='synthetic-verified', writeback_status='failed',created_at='2000-01-01' WHERE operation_id=?`)
        .run(operation.operationId);
      const append = fixture.prepare(`INSERT INTO publish_operations
        (operation_id, draft_id,draft_revision,account_id,snapshot_json,status,created_at,updated_at)
        SELECT ?,draft_id,draft_revision,account_id,snapshot_json,'completed',updated_at,updated_at FROM publish_operations WHERE operation_id=?`);
      for (let n = 0; n < 6; n++) append.run("op_newer_" + n, operation.operationId);
    } finally {
      fixture.close();
    }
    await goto("/drafts?tab=local");
    await press("推稿记录");
    await click('dialog input[type="checkbox"]');
    await wait(txt("微信稿已确认") + " && document.querySelectorAll('.creator-activity article').length === 1");
    await click(".creator-activity a");
    await ready();
    await wait(txt("仅补回写 Notion"));
    assert.equal(mock.stats.draftAddCalls, 0);
    assert.equal(mock.stats.notionWritebackCalls, 0);
  });

  await check("桌面偏好、去标识诊断、再次打开生效", async () => {
    await goto("/settings#desktop");
    await wait(txt("本机存储可读"));
    const diagnostics = await run(el('[data-testid="local-diagnostics"]') + ".textContent");
    assert.doesNotMatch(diagnostics, /测试订阅号|mock_|127\.0\.0\.1|合成作者|专栏选题/);
    await screenshot("preferences");
    await set(".creator-preferences select", "5");
    await wait(txt("已保存到本机"));
    await click('.creator-preferences input[type="checkbox"]');
    await wait(el('.creator-preferences input[type="checkbox"]') + ".checked && !" + el(".creator-preferences fieldset") + ".disabled");
    await goto("/settings#desktop");
    await wait(el(".creator-preferences select") + "?.value==='5'");
    assert.equal(await run(el('.creator-preferences input[type="checkbox"]') + ".checked"), true);
    await goto("/drafts?tab=local");
    await set(search, "");
    await wait("document.querySelectorAll('.creator-list-open').length===5");
    await click(rows);
    await ready();
    await wait(visible(el('.editor-shell[data-focus="true"]')));
    await goto("/");
    await press("收起引导");
    await wait("!document.querySelector('.creator-guide')");
    await goto("/");
    await wait(visible(el(".creator-continue")));
    assert.equal(await run("!!document.querySelector('.creator-guide')"), false);
    assert.equal((await api("/api/settings")).creatorPreferences.guideDismissed, true);
  });

  fs.writeFileSync(path.join(outDir, "creator-dom.json"), JSON.stringify(snapshots, null, 2));
  if (errors.length) throw new AggregateError(errors, "Creator checks failed: " + errors.length + ", passed: " + result.length);
  return result.length;
}

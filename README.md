# 微信公众号创作与草稿工作台（WeChat Notion Publisher）

一款运行在 **Windows 本机回环 (`127.0.0.1`)** 的微信公众号全流程写作、排版、AI 副驾驶与受控草稿箱推送工作台。支持本地 Markdown / HTML 双模式精修、Notion 文章导入与状态回写、微信公众号 HTML 全量兼容性净化、多模型 SSE 流式 AI 写作助理 2.0，以及 Windows 独立桌面端打包。

> **安全边界**：本工作台严格坚持「**仅建草稿、绝不群发**」「**本机 DPAPI 加密存密钥、绝不回显与上传**」「**所有外连动作由用户显式触发**」。仓库仅包含源代码，不包含 `.env`、SQLite 运行库或任何真实凭据。

---

## 核心特性

### 1. 双模式编辑器与手机实时近似预览
- **CodeMirror 6 编辑器**：完整保真 LF / CRLF、中文输入法组合态（IME）、行尾双空格与代码块，支持工具栏选区级格式化、`/` 斜杠快捷块、本地图片拖拽/粘贴上传与 2.35:1 封面本地裁切/留白适配。
- **HTML 精修模式**：支持 Markdown 与 HTML 精修双向切换，提供块间格式化与源码行号级诊断定位。
- **常驻隔离手机预览**：通过 `sandbox=""` + 严格 CSP `iframe` 渲染微信公众号近似视图，预览过程零外连、不泄露外链图片请求。

### 2. 微信公众号 HTML 10 项规范兼容与主题系统
- **12 套内置编辑部主题 + 自定义 CSS 主题**：服务端自动内联全部样式（Juice + Cheerio 清洗），剔除 `<style>`、`class`/`id`、`position`/`float`/`display:grid` 等微信禁用项，统一容器为 `<section>`，行高强制带单位，字体收口至微信安全白名单，颜色统一十六进制。
- **可选「外链转文末参考链接」**：默认保持原样，开启后自动将非微信域外链转为去重编号的文末脚注，保留 `mp.weixin.qq.com` 与 `mailto:`。
- **推稿前官方硬限预检**：在上传任何素材前校验标题（≤ 64 字）、作者（≤ 16 字，含默认作者兜底）、摘要（≤ 120 字）与正文 HTML（< 20,000 字符且 < 1MB）；任意必需封面/正文图上传失败即阻断建稿（0 次 `draft/add` 调用）。

### 3. AI 写作助理 2.0（多模型流式副驾驶）
- **统一 SSE 流式引擎**：支持 OpenAI 兼容协议（DeepSeek、通义千问、智谱 GLM、Kimi、豆包、OpenAI、OpenRouter 等）与 Google Gemini（API Key 仅走 `x-goog-api-key` 请求头，绝不进入 URL），支持 60s 连接超时 / 180s 总时长超时与随时中止。
- **划词局部改写（带 R05 防覆盖门禁）**：在 Markdown 中拖拽选中任意片段，编辑区底部零跳动划词栏支持一键「去 AI 味 / 扩写丰富 / 精简凝练 / 更口语 / 自定义改写」；未保存时自动落盘，应用前强制校验修订号、模式与选区 SHA-256 哈希，过期或改动返回 `409` 绝不覆盖。
- **写作人设与文首/文末片段库**：内置 4 套只读专栏风格模板，支持自定义人设增删改与默认切换，一键在正文开头/末尾手动插入导语或互动引导。
- **按草稿隔离的多轮流式对话**：每篇草稿独立持久化历史对话（删除草稿原子级联清理），支持一键「插入光标处」与「复制」，失败或中途取消不写入脏记录。
- **两段式发前合规与 AI 腔体检**：
  - **第一阶段（本地零外连即时扫描）**：自动检出微信诱导分享词、广告法极限词、高频 AI 模板腔与超长段落（遵循 CommonMark 围栏代码块跳过规则），点击「定位到第 N 行」高亮跳转编辑器精确位置。
  - **第二阶段（可选手动 AI 语义深审）**：显式点击后对已保存版本做语境级逻辑、事实与合规审查，并返回可定位行号的结构化建议。
- **传统单项任务与排版方案完整保留**：支持整篇润色、5 组备选标题与摘要、自然语言改排版 HTML、2.35:1 封面生图与锚定段落插图。

### 4. 新手友好配置、Notion 联动与桌面端
- **设置页低门槛引导**：内置国内外 8 家主流模型一键预设（自动填充 Base URL、推荐模型与任务分组，填入 API Key 即可使用）；支持 Notion 数据库链接自动提取 Database ID（自动忽略 `?v=` 视图 ID）与可选建稿后状态回写；公众号凭据采用三态只读检测（不强刷令牌、不上传素材、不创建草稿）。
- **Windows 桌面端支持**：提供受管回环窗口、系统托盘控制、完整工作台与凭据隔离双模式策略，以及 Ed25519 签名更新清单 + Authenticode 校验链路。
- **OpenCode / 本地脚本 API（`/api/v1/*`）**：仅绑定 `127.0.0.1`，通过 `Authorization: Bearer` 鉴权（禁止 URL 传令牌），完整复用草稿确认、图片硬门槛与防重放状态机。

---

## 环境要求

- **操作系统**：Windows 10 / 11（使用系统原生 DPAPI 加密本机密钥库；其他平台仅用于纯源码测试）
- **Node.js**：`v22.15+` 或 `v24+`（需内置 `node:sqlite`）
- **包管理器**：npm（随 Node.js 附带）

---

## 快速开始

### 1. 安装依赖

```powershell
npm ci
```

### 2. 启动本机工作台

**方式 A：Windows 一键启动器（推荐）**

```cmd
start.bat
```

支持自检模式（不启动服务，仅校验 Node 版本、依赖、端口与构建状态）：

```cmd
set PORT=3191
start.bat --check-only
```

**方式 B：开发 / 生产模式手动运行**

```powershell
# 开发模式（监听 http://127.0.0.1:3000）
npm run dev

# 生产构建与启动
npm run build
npm run start
```

打开浏览器访问 `http://127.0.0.1:3000`，前往「连接设置」按向导配置 AI 模型、微信公众号或 Notion 来源（不配置外部账号也可纯本地写稿、排版与发前体检）。

---

## 常用校验与测试命令

所有测试默认在隔离临时目录运行，不会触碰工作区真实 `data/app.db` 或 `.env`，并由测试守卫阻断未放行的外部网络请求：

```powershell
# TypeScript 类型检查
npm run typecheck

# ESLint 零警告校验
npm run lint -- --max-warnings=0

# Web / API / 合规 / AI 写作助理 2.0 单元测试（82 项）
npm run test

# 桌面端策略与签名更新单元测试（23 项）
node --test desktop/*.test.cjs

# 隔离浏览器端到端验证（自动使用本机 Chrome/Edge + 本地回环 Mock 服务）
node scripts/verify-ai-v2-browser.mjs
node scripts/verify-a1-browser.mjs
node scripts/verify-a2-browser.mjs
node scripts/verify-a3-browser.mjs
```

---

## 目录结构

```text
├── src/
│   ├── app/
│   │   ├── api/              # 本机工作台 API（drafts / render / publish / ai/* / settings / v1/*）
│   │   ├── components/       # 编辑器、预览、工具抽屉、AI 副驾驶 2.0、桌面端控制等 UI 组件
│   │   ├── drafts/           # 文章库页面
│   │   ├── editor/[id]/      # 独立草稿写作页
│   │   └── settings/         # 连接设置与 AI 一键预设页面
│   └── lib/                  # SQLite 持久化、DPAPI 密钥库、微信/Notion 客户端、AI 路由、合规引擎、渲染净化器
├── desktop/                  # Electron Windows 桌面端壳、托盘控制、受管窗口与签名更新校验
├── scripts/                  # 启动器、桌面端打包脚本与隔离浏览器 E2E 验证脚本
├── tests/                    # 单元与集成回归测试套件
├── start.bat                 # Windows 一键启动与自检脚本
├── .env.example              # 可选环境变量示例（不含真实密钥）
└── CHANGELOG.md              # 版本变更记录
```

---

## 桌面端离线打包（可选）

```powershell
npm run desktop:package
```

打包产物与临时构建目录默认输出至 `.gitignore` 忽略的 `out/` 与 `desktop/dist/`，不会混入源码仓库。

---

## 安全与隐私说明

- 公众号 AppSecret、Notion Token、AI API Key 及本地 API 令牌均经 Windows DPAPI 加密后保存在本机 `data/` 目录，不在界面、日志或错误响应中回显。
- 环境变量 `.env` 仅作可选兼容读取，已在 `.gitignore` 中忽略；请勿向任何公开或私有远程仓库提交 `.env`、`data/`、`*.db` 或签名私钥文件。
- 详细版本变更请参阅 [CHANGELOG.md](CHANGELOG.md)。

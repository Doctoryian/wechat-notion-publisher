# 更新日志（Changelog）

本项目版本变更记录遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 风格，版本号遵循语义化版本规范。

---

## [v0.4.2](https://github.com/Doctoryian/wechat-notion-publisher/releases/tag/v0.4.2) · Windows x64（未签名）

- **无需配置 AI 即可写稿。** 工作台增加写作模板和常用入口；编辑器支持专注模式、查找替换、本机素材库和本地检查。修复备用纯文本复制时段落合并、列表与表格换行、代码缩进和图片占位问题。
- **管理与恢复稿件。** 文章库支持分类、标签、置顶、批量操作、回收站和历史恢复。可导出含本地图片的稿件包、导入为副本，或开启本机自动备份。稿件包未加密，请妥善保存。
- **Notion 列表按页读取。** 失败可重试当前页；已导入的文章可查看原稿或重新导入为独立副本。新增推稿记录，便于核对结果，仍仅创建草稿、不群发。
- **改进安装和卸载向导。** 首次安装可选择位置和桌面快捷方式。升级沿用原路径，卸载明确说明保留的资料。仅清理能按大小和摘要确认归属的旧版安装器缓存。
- **更新仍需手动安装。** 修复版本提醒与跳过操作错配。已在隔离环境验证 v0.2.1、v0.3.0、v0.3.1 原位升级。先保存、完全退出并[备份本机资料](README.md)，再核对 SHA-256 并安装。

## [v0.3.1](https://github.com/Doctoryian/wechat-notion-publisher/releases/tag/v0.3.1) · Windows 正式发行（未签名）

- 修复 Windows 文件属性显示 Electron 版本的问题。主程序和安装器现在显示工作台名称和对应版本，程序、安装向导、快捷方式与托盘沿用同一绿色写作图标。
- 保留原安装标识、目录、数据与更新策略。仍为未签名包，不会自动下载安装；GitHub 上的 v0.3.0 安装包继续保留。

## [v0.3.0](https://github.com/Doctoryian/wechat-notion-publisher/releases/tag/v0.3.0) · Windows 正式发行（未签名）

- 当前用户安装改为中文向导。首次安装提供默认位置和自选文件夹，升级沿用已登记的位置；卸载保留稿件、图片、加密凭据和桌面偏好。升级前先退出托盘并[备份本机数据](README.md)。
- 安装前核对目录归属、程序清单、版本与占用状态；拒绝降级、目录链接、额外文件和运行中覆盖。卸载按清单移除程序文件，不递归清空所选目录。桌面服务不再将页面缓存写进安装目录。
- 关闭窗口与最小化可以分别设置。支持记住选择、托盘恢复、二次启动唤回、窗口位置与大小恢复、可选的登录启动，以及打开数据目录和 Windows 卸载设置。
- 「关于与更新」增加手动检查、经用户开启的定期检查、更新说明、托盘提醒、稍后、跳过和恢复提醒。旧版隐藏的默认开关不视为联网授权。
- **未签名，仅提示和手动下载。** 应用内下载安装仍限单独的签名通道。安装包已上传 GitHub Releases；SHA-256 校验值随 `SHA256.txt` 发布。
- **Windows Sandbox 生命周期验收已通过（7/7，exit 0）**：覆盖访客隔离、v0.2.1 默认安装与合成稿件/图片/DPAPI 写入、原位升级保留数据和偏好、运行中拒绝升级、异常目录拒绝、中文空格路径重装、同版静默重装与卸载保留数据。真实公众号、Notion、AI 平台仍未联调。

## [v0.2.1](https://github.com/Doctoryian/wechat-notion-publisher/releases/tag/v0.2.1) - 2026-12-14

- Windows x64 完整工作台支持在「连接设置 → 关于与更新」查看当前版本，并用默认浏览器打开 GitHub 发行页。
- 桌面包直接读取本机图片，不再附带未用的 Sharp/libvips 和安装提权助手；随包附上第三方声明。
- 修复签名更新流程中 GitHub 仓库名称大小写不一致的处理，增加对提交、产品、发布者、时间戳与安装包摘要的预检。
- **本版未签名，仅支持手动安装。** v0.2.0 不会收到自动更新提醒。请先保存、退出并备份数据，再按 [安装说明](README.md) 升级。

## [v0.2.0] - 2026-12-08

### 新增（Added）
- **AI 写作助理 2.0（方案 A）**
  - 新增统一 SSE 流式接口 `POST /api/ai/stream`，同时支持 OpenAI 兼容协议与 Google Gemini（密钥仅走 `x-goog-api-key` 请求头），兼容忽略 `stream: true` 返回 JSON 的中转接口，支持 60s 连接超时 / 180s 总超时与客户端中止即刻取消上游请求。
  - 新增 **划词局部改写（`selection_rewrite`）**：Markdown 编辑器底部零跳动划词快捷栏（去 AI 味 / 扩写丰富 / 精简凝练 / 更口语 / 自定义改写），触发前自动保存草稿并在冲突时拦截；服务端与客户端双重 R05 防覆盖门禁（校验修订号、Markdown 模式、UTF-16 精确选区范围与 SHA-256 内容哈希），多行替换自动对齐原稿 CRLF / LF。
  - 新增 **写作人设与文首/文末片段库**（`ai_personas` 表 + `/api/ai/personas`）：内置 4 套只读专栏风格模板，支持复制为自定义、增删改与默认人设切换，以及手动一键插入文首导语 / 文末引导。
  - 新增 **按草稿隔离的多轮流式对话**（`ai_chat_messages` 表 + `/api/ai/chat`）：删除草稿原子级联清理记录，失败或中止绝不写入脏消息，支持 4 组快捷开场词、一键「插入光标处」与「复制」。
  - 新增 **两段式发前合规与 AI 腔体检**（`src/lib/compliance-check.ts` + `POST /api/ai/audit`）：第一阶段本机零外连即时扫描微信诱导分享、广告法极限词、高频 AI 腔与超长段落（严格遵循 CommonMark 围栏代码块跳过规则），点击直接定位高亮到编辑器精确行号；第二阶段显式手动触发 AI 语义深审（先保存未落盘编辑，范围与 6000 字披露严格一致）。
- **Windows 桌面端完整工作台与签名更新体系**
  - 新增 Electron 托盘控制（`desktop/desktop-controls.cjs`、`desktop/tray-icon.png`）、受管 `preload.cjs` 与完整工作台 / 凭据隔离双模式策略（`src/lib/desktop-mode.ts`、`src/lib/desktop-request-policy.ts`）。
  - 新增发行版签名更新清单校验（Ed25519 + Windows Authenticode + SHA-256）及 R1 沙盒升级验证脚本（`desktop/release-update.cjs`、`desktop/verify-release-candidate.cjs`、`scripts/verify-desktop-product.mjs`）。
- **微信公众号 HTML 10 项规范兼容与新手配置升级**
  - 全量主题内联渲染与 HTML 精修净化严格对齐微信编辑器规则（禁止 `<style>`/`class`/`id`/`<div>`、单位行高、窄字体白名单、十六进制颜色、图片样式与空白压缩）。
  - 新增推稿前作者 ≤ 16 字（含默认作者兜底）与正文 HTML 20,000 字符 / 1MB 官方上限预检；新增可选「外链转文末参考链接」开关。
  - 设置页新增国内外 8 家主流 AI 模型一键预设与 Notion 数据库链接自动提取 Database ID（自动忽略 `?v=` 视图 ID）。
- **新增项目文档与验收脚本**
  - 新增根目录 `README.md`、`CHANGELOG.md` 与 AI 写作助理 2.0 隔离浏览器 E2E 验证脚本 `scripts/verify-ai-v2-browser.mjs`。

### 修复（Fixed）
- 修复 CRLF 草稿在 CodeMirror 6 中选区偏移与 JS 字符串索引不一致导致的 `selection_rewrite` 误报 `409` 问题，以及多行改写混入孤立 LF 的问题。
- 修复跨 TCP 分片拆分 `\r\n\r | \n` 边界时的 SSE 帧丢失问题，并为流式关闭补充 `ERR_INVALID_STATE` 保护与 `reader.releaseLock()` 释放。
- 修复流式 OpenAI 请求未复用官方 GPT-6 / Kimi K3 `shouldUseProviderTemperature` 策略的问题，并补充 Gemini `AIza...` 密钥脱敏。
- 修复主工作区 `tsconfig.json` 未排除 `out/` 历史桌面构建目录导致的本地 `typecheck`/`build` 干扰。

### 验证摘要（Verified）
- `npm run typecheck`、`npm run lint -- --max-warnings=0`、`npm run build` 全绿通过。
- Web / API / AI 2.0 单测 **82 / 82** 通过；桌面端策略与更新单测 **23 / 23** 通过。
- 隔离浏览器 E2E（CDP 阻断全部站外请求，`externalRequests=0`）：AI 2.0 `7/7`、A1 `18/18`、A2 `9/9`、A3 `7/7` 全部通过。

---

## [v0.1.0] - 2026-12-01

### 初始基线（Initial Baseline）
- 导入公众号写作工作台隔离源码基线（`7e03c39`）：包含本地 SQLite 草稿库、Windows DPAPI 密钥存储、CodeMirror 6 Markdown / HTML 双模式编辑器、12 套内置与自定义 CSS 主题、Notion 导入与回写、受控微信公众号草稿箱推送（R01–R08 硬保障）、第一版 AI 副驾驶与 OpenCode 本地 `/api/v1/*` API。

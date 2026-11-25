# Chili Desktop

Chili Desktop 是本地优先的 Electron 控制端，通过可替换 transport 驱动 React renderer，复用 protocol、core、server、store、SDK、tools，以及基于 Session 和持久输入队列的 Agent runtime。

## 开发运行

先在仓库根目录安装依赖：

```bash
bun install
bun run desktop
```

macOS 开发启动时会自动将 Dock 图标设为 Chili；通过 `bun run desktop` 重启也会保留这一品牌图标。

`electron-vite` 会启动 renderer dev server；Electron main 随所选工作区启动 Bun sidecar。首次进入应用后选择项目并创建 session。也可以用环境变量直接指定开发工作区和 fake model：

```bash
CHILI_DESKTOP_WORKSPACE="$PWD" CHILI_DESKTOP_MODEL=fake bun run desktop
```

使用本机已有 MiniMax 配置试用新版界面：

```bash
CHILI_DESKTOP_WORKSPACE="$PWD" CHILI_DESKTOP_MODEL=minimax bun run desktop
```

常用验证命令：

```bash
bun run --cwd apps/desktop typecheck
bun test apps/desktop/src
bun run desktop:build
bun run test:e2e:desktop
bun run desktop:package:dir
bun run smoke:desktop
```

`test:e2e:desktop` 仅支持 macOS；它会先构建真实 Electron 应用和 sidecar，再点击完成 New Task、自动审查、人工审批卡片、输入、连续补充、撤回、Stop、发送后恢复、rename/search、归档后立即隐藏、删除取消与确认、刷新和重启后删除持久化、多项目后台运行、队列与草稿隔离、重启后项目恢复，并检查原生 1440/820/390 宽度。删除验收还会检查工作区交付文件仍保留。已经构建时可用 `CHILI_DESKTOP_E2E_SKIP_BUILD=1 bun run test:e2e:desktop` 跳过重复构建。

`smoke:desktop` 在每轮 `mkdtemp` 目录中独立构建 sidecar、桌面与手机页面，以及当前主机架构的 macOS `.app`，不读写共享 `apps/desktop/release`、`out` 或 `resources` 构建产物。它核验签名、完整 Electron 42 fuse wire、最小 ASAR 与其 header integrity，再实际启动应用内的 `Contents/Resources/chili-sidecar`。它会用同一个隔离 user-data 连续启动两次，通过 preload 创建 session、发送 fake-model 消息并等待 SSE assistant/idle 事件，并走原生 `app.quit()` 路径；两个正常启动都拒绝 forced stage、stderr、源码路径或秘密 canary 泄漏。blocked-Git fixture 通过仓库本地 `include.path` FIFO 阻塞 Git，并验证退出会中止 diff、清理登记的 Git process group。另有独立 fixture 会对 Electron 父进程发送 `SIGKILL`，验证 hard-crash containment。每个场景结束后都会检查 sidecar、登记的 Git/tool process group、继承子进程和 Electron helper 全部消失。

smoke 进程审计以本轮 `spawn` 返回的 PID、直接父进程和启动时间开始登记，再通过已观测父子链与进程组连续性追踪后代；每次发信号前重新核验。可执行文件和 user-data 路径只分类已经登记的进程，不会认领其它 Chili 实例。成功、失败和 `SIGINT`/`SIGTERM` 都清理本轮临时目录。`bun test scripts/desktop-smoke-isolation.test.ts` 用真实子进程验证同可执行文件哨兵不受影响、共享 release 的内容/权限/文件修改时间不变、父进程退出后独立子进程组可清理，以及并发两轮互不干扰。

本地检查用 DMG/ZIP：

```bash
bun run desktop:package
```

本轮最终验收与 `smoke:desktop` 产物固定使用完整 ad-hoc 签名，避免 fuses 修改后产生无效 bundle 签名。它是本地 MVP 验证物，**不可直接作为正式分发包**；当前配置明确拒绝 non-ad-hoc identity，未来独立的发布 pipeline 才会支持 Developer ID 签名与 notarization。正式 DMG/ZIP 发布与升级链路也明确不在本轮范围内。开发运行与本地 ad-hoc 包使用 Chromium mock Keychain，避免每次重签后触发 macOS Keychain ACL 对话；Chili 不在 Chromium storage 中保存 provider 密钥。未来使用稳定身份签名的发布包仍应使用系统 Keychain。

## 本地 Preview

在已提交的干净 checkout 执行：

```bash
bun run desktop:preview
```

默认在 `~/Downloads/Chili Previews/` 创建唯一版本目录，保留 `release/mac-arm64/Chili Preview.app`（Intel Mac 为 `release/mac/`）与 `build-manifest.json`。也可用 `bun run desktop:preview --output /absolute/parent-directory` 选择仓库外的父目录。清单记录完整 Git revision、构建时间、架构、相对应用位置及 executable/ASAR/sidecar 的 SHA-256。构建前后检查 Git revision 与源码状态；构建失败只清理本轮独有目录，成功不自动启动。

Preview 的应用标识为 `dev.chili.control.preview`，默认桌面配置目录为 `~/Library/Application Support/Chili Preview`，在获取单实例锁之前与普通 Chili 分开。窗口品牌区域显示 `Preview · <12 位 Git revision>`，用来确认打开的是哪次构建。它不会复制旧版的工作区选择与远控配置；首次打开需选择工作区。原有项目数据仍在所选工作区，provider 配置仍遵循 Chili runtime 的配置规则，Preview 并非独立复制的项目/runtime 数据库。需要隔离测试时选择专用工作区并设置专用 `CHILI_HOME`。

Preview 使用本地 ad-hoc 签名，不是已公证的正式发布包。打包器不会覆盖共享 `apps/desktop/release`、替换旧应用、修改系统信任或发布产物。

## 产品表面

- **设置 → 通用** 提供跟随系统 / 浅色 / 深色模式，以及雾白、暖纸、鼠尾草、浅海四套柔和配色，每套均适配深浅色。字体提供系统、圆润、人文三种风格（使用本机字体并自动回退），对话和输入区字号可选 13 / 14 / 16，代码保持等宽。切换即时预览，由主进程原子保存到当前应用配置目录的 `appearance-settings.json`，跨任务、刷新和重启保留；旧版仅包含主题的设置文件会补齐默认值。启动时先恢复原生窗口外观，再渲染界面；外观独立于工作区与 TUI 配置。
- 左侧 **目录 +** 添加本地目录，侧边栏按项目展示任务及后台运行/待处理数量；点击项目或其任务切换。已打开项目各自保留 runtime，切换不会中断会话运行或消息队列。当前窗口内记住各项目选中的任务与未发送草稿。
- 窗口只有一行标题栏：面包屑显示目录与当前会话标题，右侧是 **进展**、**交付文件**、**改动 N** 与会话设置。侧边栏通过旋转图标显示运行状态，不显示“处理中”文字；图标保留无障碍状态说明，并遵循系统的减少动态效果设置。
- 每个目录可通过名称前的箭头独立收起，当前目录也可点击名称折叠。展开时默认显示最近 5 条会话，“展开更多会话”每次增加 5 条，“收起更多会话”恢复精简列表；正在查看的较早会话也会保留在这 5 条中。搜索涵盖整个目录，切换目录或新建会话会展开对应列表。
- **新建会话**（`⌘N`）只打开空白输入界面，发送第一条消息时才创建会话，未发送的新会话不会留在侧边栏。侧边栏顶部的搜索框常驻，聚焦后可切换“会话 / 已归档”，Esc 清空搜索；会话行右侧显示相对时间。
- 搜索 active/archived task，创建、重新载入或继续未归档 task，并对 active task 执行 rename/archive。归档后会话立即从当前列表和正在查看的对话中隐藏；需要回看时，通过 **搜索会话 → 已归档** 打开历史。active/archived task 的操作菜单均提供 **删除会话**，确认后永久移除会话记录，保留工作区文件。具有 Agent 身份的子会话在 Agent 层级中展示，也不支持 unarchive。
- **设置** 按通用、模型与账号、权限与协作、工具与技能、偏好与记忆、手机连接分类；模型、思考深度与响应速度按模型能力展示，权限设置只修改个人默认（以后新建的根会话），风险分类器的开关与影子报告入口也在这里，协作方式属于当前会话。工具设置读取 MCP 状态并支持重新加载；不支持显式 tier 的模型使用 provider default，Desktop 不会提交伪造 tier。
- 侧栏底部将设置入口与本机工作空间状态合为一行，整行可点击，`⌘ ,` 仍可打开设置。
- 输入框底栏直接切换模型、思考深度与权限模式：模型按钮打开可搜索的模型面板，面板底部是思考深度分段选择；权限按钮在请求批准、帮我批准与完全访问之间切换，仅适用于当前会话；机器没有可用的沙箱后端时，输入框提示「Bash 已停用」并建议切换到完全访问。新会话的选择在发送第一条消息时一并提交。
- 会话、审查与高级任务共用可搜索的模型面板。当前选择置顶，其余模型按供应商分组，同名模型可按来源区分。不可用模型默认收起。支持方向键、Enter 和 Esc，中文输入法组词时会把 Esc 留给输入法。
- 在对话中实时查看消息、执行步骤、工具结果和审批状态。工具步骤直接列在对话里：运行中展开，当前命令下方显示最后几行实时输出；结束后折叠为“已完成 · N 步 · 耗时”一行，可随时展开。修改了文件的任务结束后显示 **改动了 N 个文件 +A −D** 卡片，点击打开改动面板；改动面板以文件列表切换，补丁从第一个 hunk 开始，不显示 git 原始头。
- 一个发送入口；运行中补充会立即保存，在下一次任务模型请求中按序读取，不中断正在执行的工具或压缩。尚未接入执行的消息可从消息菜单撤回。
- 发送与停止共用输入框右侧的主按钮：运行中且输入框为空时显示停止，输入补充内容后变回发送；在输入框中按 Esc 同样停止当前 session。
- 权限提供请求批准、帮我批准与完全访问三档。前两档在沙箱内的操作直接执行，越界动作才送审：请求批准档在对话中显示审批卡片（仅本次、本会话内同一命令同一权限不再询问、拒绝、拒绝并说明怎么改），帮我批准档由独立模型判断，被模型拒绝的步骤可用「批准这个动作一次」纠正。「进程」面板列出后台进程及其授权，例如「本次 · 可连接 localhost:3000」。详见[工具执行、沙箱与审批](../../docs/tool-execution-review.md)。
- 展示并提交 `request_user_input` 请求。
- 窗口失焦或后台项目发生输入请求和 turn 完成时发原生通知，点击后切到对应项目并聚焦窗口。

## 新会话与高级任务

打开目录后可直接在输入区描述需求；**新会话** 或 `⌘ N` 创建空会话并聚焦输入，不显示向导。首次发送自动以需求的第一行命名。`Enter` 发送、`Shift + Enter` 换行，中文输入法确认候选词不会触发发送。忙碌时可继续发送补充，停止是独立操作。已保存和已进入请求是不同状态；送达未确认时保留原提交 ID 供重试，重启不会自动补发。

输入 `/` 或点击 **更多** 打开可搜索的命令菜单，支持方向键、Enter、Escape。`/settings`、`/model`、`/permissions`、`/mcp`、`/skills`、`/memory` 打开对应设置；`/review` 和 `/help` 填入待发送的需求。`⌘ ,` 随时打开设置。

回复保留在对话中，可以持续追问并查看历史消息。会话引用本地成果后可切换 **成果 / 对话 / 并排**；窄窗口收为单栏。工作过程默认折叠；通用设置中的“默认展开工作过程”和“完成后自动打开成果”由主进程原子保存到客户端的 `reading-settings.json`。点选页面元素修改及附件上传尚未接入。

实时与历史使用同一条消息时间线。首屏读取最近 20 条消息，向上加载更早内容；分页使用稳定消息游标，每页最多 50 条。单条消息的内容块按 32 条分页，预览合计最多 8000 UTF-8 字节；全文和工具详情点开后按 32768 字节分段读取，子调用每页最多 50 条。打开父会话仅加载子任务的有界摘要；点击任务行才读取该子会话的历史，详情内可返回任务列表。

成果来自助手回复中的本地 Markdown 链接、图片路径和已成功写入/编辑的文件引用。预览按当前目录读取文件，支持 UTF-8 文本、Markdown、代码、HTML 和 PNG/JPEG/GIF/WebP；文本上限 512 KB，图片上限 4 MB。无法读取或已删除的引用会说明原因；刷新读取最新文件，“继续修改”把当前文件带回输入区。HTML 使用独立协议与无权限 sandbox 展示静态页面，保留内嵌样式及当前目录中的 CSS/栅格图片；脚本、外部资源、字体、表单提交、弹窗和页面导航均停用。可随时切换源码。此处不提供虚构版本历史、元素点选或运行中网页应用。

同一任务的工具、思考和上下文整理默认合并为一个可展开过程，补充消息、进展文字和最终回答保留在主对话中。工具显示动作、对象和真实结局，大参数和输出按需读取。子任务列表直接展示任务目的、用时、当前动作或结果；完成、失败、停止与待安排分别依据持久化工作结局，不能从 Agent 的 idle 生命周期推断。历史子任务失败不会覆盖后来主任务的成功结局。

模型账号继续使用已有本机配置；设置显示真实模型可用性，不在网页收集密钥。技能和目录说明通过明确标注的“在会话中查看”入口填入需求，不模拟连接或记忆管理。Runtime 已支持个人与目录记忆，桌面可通过会话查看和管理；`AGENTS.md` 继续用于目录说明与工作约定。

`/advanced` 按需打开高级任务对话框，一次配置标题、需求、model、模型能力允许的 reasoning/service tier、permission 和 delegation，配置完成后提交一次普通 prompt。没有公开 service tiers 的模型显示 provider default，并省略显式 tier。

创建结果区分 `not_started`、`started` 和 `unknown`。创建 session 时一并保存权限档位。后续配置失败会保留可恢复的 session；最终启动请求若可能已经提交但确认丢失，则返回 `unknown`，不擅自 archive session 或改变一个可能正在运行的 task。

输入框的权限选择只作用于当前根会话，恢复会话时沿用已保存的档位。设置页把个人默认写入当前 Chili profile 的 `review-settings.json`，供以后新建的根会话使用。三档都可设为默认，切换至完全访问时需要确认。

## 停止、继续、恢复、归档与删除

- Stop 会中断当前 turn 并暂停持久化输入队列；待处理消息仍保留。停止后发送新消息即可继续原任务，也可点击 **继续处理**。重复提交旧消息不会撤销后来执行的 Stop。
- 旧客户端与 Agent API 的 Queue／Steer 语义继续保留，桌面普通发送使用 `followup`，不会隐式中断。
- 暂停后发送的新消息进入待处理队列。点击 **继续处理** 先恢复原来已中断的输入，再处理待处理消息，沿用原 Session 和 inputId。session、事件和输入队列由 runtime/store 持久化；Desktop 或 sidecar 重启后，未完成的执行保持暂停，需显式恢复。
- 归档后保持在未归档会话列表，立即隐藏该会话；归档当前对话时切换到其他可用会话，或回到空白输入界面。归档在当前 Desktop 中是单向操作：没有 unarchive；busy task 必须先 Stop。通过 **搜索会话 → 已归档** 查看保留的历史；archived task 只读，不能 Resume、发送或改配置。
- **删除会话** 适用于未归档或已归档会话，需在确认对话框中再次确认；取消会保留会话和草稿。删除后记录无法恢复，当前会话的草稿和预览状态一并清理，刷新或重启不会重新出现；工作区中的源码、交付文件和其他本地文件继续保留。正在运行的会话需先停止。

MCP 面板读取当前 session scope 的 server 状态与汇总，并提供 reload。Desktop 当前不暴露 add/remove/auth 配置流程；这些仍由现有 CLI/TUI/runtime 配置完成。

## 多项目与对话验收

对话按消息分页，默认每次 20 条，游标使用消息创建顺序和 ID，不依赖事件体积或时间戳去重。页面只返回有界正文摘要和工具状态；单条消息有超过 32 个片段时可继续加载，长正文和工具详情按 UTF-8 字节游标读取，每段最多 32 KiB。超大工具输出不会截断更早消息的分页入口。

顶部滚动或“加载更早的消息”会接入更早记录并保留阅读位置；断线恢复会补齐新增消息跨过的页面。工具参数、结果与嵌套调用只在展开时读取，子 Agent 的独立历史在“进展 → 查看 Agent 对话”选择后加载。主会话恢复只读取控制状态和消息摘要，不预读所有子会话。此显示接口与模型使用的完整 messages/model-request 路径独立。

`bun run test:e2e:desktop` 使用真实 Electron、编译后的 sidecar 与本地 fake model，覆盖主题持久化、多项目切换、持久输入恢复、自动审查/提问、人工审批卡片点击、任务操作，以及委派任务的对话结果、权限和模型设置、目录折叠和会话分页。

`bun run smoke:desktop-projects` 是独立的 macOS 多项目进程门禁：三个项目同时运行，反复切换、分别 Stop，并验证正常退出和强制终止 Electron 后的 sidecar、工具及 Git 进程回收。测试只管理本次启动并确认身份的进程，保留无关进程；成功或失败均留下性能与进程证据。CI 已构建当前源码时可设置 `CHILI_DESKTOP_PROJECTS_SKIP_BUILD=1`。

## 安全约束

- `sandbox=true`、`contextIsolation=true`、`nodeIntegration=false`；打包态关闭 DevTools。
- renderer 只看到冻结的 `window.chiliDesktop.invoke/subscribe` capability。preload 和 main 都做运行时 request/response/event 校验。
- main→renderer 使用私有 READY/ACK 握手、单调 sequence 和 count+完整 envelope UTF-8 byte 双预算。state/queue 可合并，只有 transient tool output 可丢弃；任何 durable 缺口都会保留唯一 resync barrier，renderer 在恢复 `app.state → sessions.list → 当前 snapshot` 前禁用动作。ACK capability 不暴露给网页。
- IPC 要求准确的 BrowserWindow、main frame 和 `chili://app`（开发时准确 Vite origin）。
- 打包态忽略 `ELECTRON_RENDERER_URL`，因此继承或注入的开发环境变量不能把受信 renderer 替换为远端页面。
- 生产 renderer 使用 secure custom scheme 和严格 CSP：无远程连接、无 object/frame/form/base。
- sidecar 只监听 `127.0.0.1:0`，每次启动生成 256-bit bearer token。URL/token 始终留在受信的 main/sidecar 边界，只存在于两端进程内存与两者间的私有继承管道；main 在独立继承的 fd 3 上发送受 128-byte/5-second 握手限制的版本化凭据帧，随后关闭管道并清零传输 buffer，sidecar 也在启动 harness/server 前严格校验帧并清零接收 buffer。token 不进入 child 环境、argv、stdout/log、renderer state 或持久化文件；fd 0 始终只承担 parent ownership，EOF 仍表示 parent loss。
- main 先做鉴权 health gate，再发布 ready；SSE 在 durable cursor 边界定期轮转并无损重连，sidecar 进程异常退出最多退避重启三次。
- 通用 runtime HTTP 在调用 `Bun.serve` 前拒绝不安全的非回环绑定：必须同时提供至少 32 UTF-8 bytes 的 bearer token 与显式非空 TLS cert/key；SDK 也拒绝把 bearer 发往非回环明文 HTTP。当前 CLI 没有远程 token/TLS 配置入口，因此 `serve --host 0.0.0.0` 保持 fail closed，不能直接发布为远程服务。
- Prompt Queue 有 per-session/global item 与累计 UTF-8 byte 预算；pending send/stop 有独立的 per-session/global 数量上限。普通 IPC admission 以及 main→renderer outbox 各有全局 item/UTF-8 byte 预算，Stop 使用独立保留通道。MCP Streamable HTTP、legacy SSE 和 stdio 都在 JSON parse 前执行 4 MiB 单消息/frame 限制；tool/MCP 错误在持久化、SQLite、SSE 与 IPC 前归一化为最多 16 KiB 的安全正文，不复制 stack、cause 或任意对象图。
- 第一方 `write`、`edit`、`apply_patch` 拒绝根级 `.git/**`、`.chili/**` 及其 symlink/gitdir target；模型可达 Bash 还由 macOS Seatbelt 的 metadata 与 hard-link 检查保护。内部受信的 `.chili/tool-results` 存储保持独立 capability。
- Electron 42 的 `before-quit` 由 `DeferredElectronQuit` 同步拦截一次。退出会关闭新控制请求与 Git admission、中止进行中的 diff，并行收口所有已打开项目的 sidecar 及各自 main-owned detached Git process group；Git 使用 `SIGTERM`→`SIGKILL`，所有进程组都必须确认消失。sidecar 正常退出由 main 发送显式 ASCII shutdown frame，stdin EOF 永远表示 parent loss；ownership EOF 与 parent PID 检查为 Electron hard-kill 提供双重兜底。完成 containment 后用 `process.reallyExit` 物理退出，缺失时仅对 Electron main 的准确 PID 发送 `SIGKILL`；12 秒 outer watchdog/forced stage 只处理无法有界收口的异常。
- POSIX 工作区 Git 由独立 supervisor 持有进程组，专用父进程管道关闭时会清理整组，覆盖 Electron 被强制终止的情形。打包态复用 sidecar 的独立 helper 入口，不初始化模型、凭据或 HTTP server；Git 的二进制输入输出与所有权管道分开。
- 锁屏可见的 approval 与 user-input 原生通知只显示固定泛化文案，不包含问题、路径、命令 pattern、token 或其他运行时详情。
- Electron fuses 禁止 RunAsNode、Node options、CLI inspect 和 file-protocol extra privileges，只允许从带完整性校验的 ASAR 加载应用。

`desktop-state.json` 以 0600 权限原子保存项目 ID、规范化目录路径及当前项目；旧版单工作区配置自动迁移。重启后恢复项目列表，仅启动当前项目，其他项目在首次点击时启动并加载历史任务。未发送草稿只保存在当前进程内，已接受的输入队列由 runtime/store 持久化。`appearance-settings.json` 和 `reading-settings.json` 分别以 0600 权限保存主题及阅读偏好。单独的 `remote-control-settings.json` 以 0600 权限保存本机绑定地址、端口及用户通过原生对话框选择的 TLS 文件引用；不复制证书或私钥内容。provider key、OAuth token、sidecar token、手机授权及启用状态均不写入这些文件。

更完整的模块与 transport 设计见 [../../docs/desktop-architecture.md](../../docs/desktop-architecture.md)。

## 私网手机控制 Alpha

通过 **设置 → 手机连接** 开启配有可信 TLS 的私网端点，生成短期一次性配对码并在本地确认设备。手机只控制当前工作区的既有顶层任务（列表、有限消息、Queue / Steer / Stop），与桌面窗口共享同一个 `DesktopControlService`。远控默认关闭；关闭、切换工作区或重启会使旧授权失效。手机刷新需重新配对，审批与提问只能回桌面处理。

Phone 面板可选择本机私网地址与端口，依次在原生文件对话框选择证书和私钥并保存。保存不会开启监听；每次开启都重新检查地址仍可用、证书 SAN/有效期及密钥匹配。证书路径和 PEM 留在主进程，不跨越 renderer IPC。修改配置前须关闭远控；取消文件选择保留旧配置。完整的既有 `CHILI_REMOTE_*` 启动环境仍优先且在面板只读，部分环境配置会报错，不与保存值混用。

证书与私网准备、环境启动兼容方式、3–5 分钟真机清单及测试边界见 [手机 Alpha 验收指南](../../docs/private-mobile-alpha-acceptance.md)。远程真实浏览器门禁：`bun run test:e2e:remote`。它不会修改系统信任、VPN 或防火墙；窄屏浏览器测试不等于 iPhone/Android 真机验收。

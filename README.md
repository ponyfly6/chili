# Chili 辣椒🌶️

> 一个以终端为先、真正面向代码库工作的 coding agent。

🚧 **开发中**  
这是一个实验性项目。API、行为和架构都可能频繁变化。

---

## 这是什么？

**Chili** 是一个本地运行的 coding agent runtime 和 CLI。

它主要关注：

- 仓库探索
- 结构化工具调用
- 文件编辑和 patch 应用
- shell 命令执行
- 权限审批和恢复流程
- 可恢复的 coding session

产品方向是一个终端优先、面向真实代码库执行的本地 coding agent。

---

## 为什么叫 Chili？

Chili 是“辣椒🌶️”。

这个名字来自九紫离火的意象：火代表行动、速度和持续燃烧的能量。这个项目希望做的不是只会给建议的聊天工具，而是一个能进入代码库、调用工具、推进任务、把事情做热起来的 coding agent。

“辣椒”也有一点直接、醒神、不拖泥带水的意思。它适合一个终端里的 agent：反应快，能执行，敢推进，同时保持本地、可控、可恢复。

---

## 安装 CLI

支持 macOS Apple Silicon 和 Linux glibc 2.28+（arm64/x64），无需预装 Bun 或 Node.js：

```sh
curl -fsSL https://usechili.com/install.sh | sh
```

已安装 Node.js 20+ 的开发者也可以通过 npm 安装：

```sh
npm install -g usechili
```

包名是 `usechili`，安装后的命令是 `chili`，支持的平台与独立安装包相同。

安装后重新打开终端，在项目目录中运行：

```sh
export MINIMAX_API_KEY="你的 API Key"
chili "总结这个仓库"
```

默认安装到 `~/.local/bin/chili`，安装器校验 SHA-256 后替换旧版本。用
`CHILI_INSTALL_DIR` 指定其他安装目录，`CHILI_VERSION` 固定版本。
`chili --version` 查看版本；`chili --model fake "hello"` 可不联网验证安装。
直接运行 `chili` 进入连续对话。模型调用由你选择的服务商计费。

[安装、手动下载、更新和卸载](https://usechili.com/download) ·
[GitHub Releases](https://github.com/ponyfly6/chili/releases)

CLI 开发预览不包含 Electron 桌面端和独立 TUI；Intel Mac、Windows 和 Alpine/musl 暂不支持。
下面的 `bun run` 命令用于源码开发。

## 使用

运行 CLI：

```bash
bun run chili -- "总结这个仓库"
```

权限分三档，只作用于当前会话：

- **帮我批准**（默认）：读文件、改工作区代码、暂存提交和离线测试都在系统沙箱里直接执行。需要联网、访问本机服务或写工作区外文件时，由独立的审批模型判断是否放行。
- **请求批准**：沙箱规则相同，但越界动作会暂停并弹出审批卡片，写明要运行的命令、访问的目标和理由，由你选择「仅本次」「本会话内同一命令、同一权限不再询问」「拒绝」或「拒绝并说明怎么改」。卡片在桌面端、TUI 或终端里的连续对话中显示；一次性运行 `chili "…"` 时无人审批，这类动作会被拒绝。
- **完全访问**：关闭沙箱和所有审批，按你当前的系统权限直接执行。

```bash
bun run chili -- --permission-mode request-approval "运行集成测试"
bun run chili -- --yes "读取 package.json"   # 本次会话使用完全访问，不改个人默认
```

沙箱目前支持 macOS 和 Linux；没有可用沙箱时，前两档会停用 Bash，可切换到完全访问。详见[工具执行、沙箱与审批](docs/tool-execution-review.md)。

查看 session：

```bash
bun run chili -- sessions
```

恢复 session：

```bash
bun run chili -- --resume <session-id> "继续"
```

### 桌面控制端

CLI 和 Electron 桌面端通过 [`@chili/host`](packages/host/README.md) 装配同一套运行能力，TUI 通过 HTTP/SSE 接入。桌面通过受限 preload bridge 控制本地 Bun sidecar；renderer 不接触 Node、sidecar URL 或 bearer token。当前统一的是公共业务装配，跨进程发现和连接同一个 Host 实例仍在迁移中。

开发运行：

```bash
bun run desktop
```

构建、生成 macOS `.app` 目录并执行完整打包烟测：

```bash
bun run desktop:build
bun run desktop:package:dir
bun run smoke:desktop
```

需要保留一个可与旧版同时运行的本地试用包时，在已提交、干净的 checkout 执行 `bun run desktop:preview`。它在 `~/Downloads/Chili Previews/` 新建带 Git 版本的独立目录，保留 `Chili Preview.app` 与校验清单。Preview 使用独立桌面配置目录，窗口显示构建版本；此命令不会自动启动应用。详情见 [Preview 打包说明](apps/desktop/README.md#本地-preview)。

桌面端支持选择工作区、创建/恢复 session、实时 timeline、Queue/Steer/Stop、Agent 层级与输入回执、Agent 暂停/恢复、审批、用户输入和 turn/workspace diff。详细运行说明与安全边界见 [apps/desktop/README.md](apps/desktop/README.md)，架构说明见 [docs/desktop-architecture.md](docs/desktop-architecture.md)。

私网手机 Alpha 使用独立的 `apps/control-web` 页面，以及共享该界面的 [Chili 手机 App](apps/mobile/README.md)。两者通过受信任的私网 HTTPS、HostBridge 和桌面窗口共用的 `DesktopControlService` 操作真实 sidecar/runtime。远控默认关闭；在桌面开启后，手机使用短期一次性配对码申请授权，再由桌面本地确认。手机能查看当前工作区已有的顶层任务及有限消息，执行 Queue、Steer、Stop，并回答当前任务里可远程展示的普通模型提问；任务创建、工作区选择、MCP 表单和权限设置仍在桌面完成。关闭远控、撤销设备、切换工作区或重启桌面会使对应授权失效。

在桌面 Phone 面板选择本机私网地址和端口，再通过原生对话框选择证书及私钥；保存后单独开启，无需启动环境变量。App 将恢复身份保存在手机安全存储中，在本次桌面授权的有效期内，关闭后重开会建立新的加密会话；不延长授权有效期，也不自动重发结果未知的命令。普通网页的连接凭据仍只保存在内存，刷新须重新配对；未确认命令的最小核对提醒会保留。网络与证书配置见 [私网手机 Alpha 验收指南](docs/private-mobile-alpha-acceptance.md)；App 构建与更新后的验收边界见 [手机 App 说明](apps/mobile/README.md)。**模拟器及浏览器验证不等于 iPhone / Android 真机验收。** 此 Alpha 不包含公网 relay、账号、系统推送或后台 daemon。

运行时会话使用 `session-id` 标识；旧的 `--thread` 参数不再支持。`--resume` 只接受已存在且活跃的交互式 session。每个 Agent 的 `agentId` 就是其会话身份，`inputId` 标识提交给它的一次持久输入；消息、等待和恢复都沿用这套身份。

会话 ID 不包含目录或环境信息，关闭和恢复后保持不变。`--resume <session-id>` 只查当前工作区的 `.chili/chili.sqlite`，不存在就失败；cwd 和创建时的环境元数据独立保存，不因历史环境哈希不同而拒绝继续。工作区范围由启动目录（或 `--cwd`）确定，不向上查找 Git 根目录，也不跨项目搜索。

同一项目可以在多个终端或桌面 Host 中运行不同根会话。创建或首次修改会话、显式 open/`--resume` 会取得该根会话及全部后代的归属，直到 Host 关闭并清理完资源；另一 Host 打开同一会话会失败，即使当前没有 turn。启动维护、列表和历史查看不会占用未打开的会话，也不提供跨 Host 控制。原 Host 异常退出后，须等待其外部进程清理完才能恢复原 ID。首次从旧版的全库 Host 独占格式升级时，请先关闭旧 Host 一次。

Agent 管理统一使用六个操作：`agent_spawn` 创建、`agent_list` 查看层级与状态、`agent_send` 提交输入、`agent_wait` 等待输入结果、`agent_stop` 暂停、`agent_resume` 恢复。`agent_spawn({ name, prompt, cwd? })` 异步返回 `{ agentId, inputId }`；`agent_send` 同样返回输入回执。`agent_wait` 按 `agentId + inputId` 等待具体输入，超时只结束本次等待。`agent_stop` 持久暂停调度并取消当前执行，保留队列和历史；`agent_resume` 恢复原 Agent 身份。[参数与生命周期说明](packages/tools/AGENT_TOOLS.md)。

同一根会话下的 Agent 可以互相发送输入和等待结果，列表包含根 Agent 与调用者自身；暂停和恢复仅控制调用者的后代。消息携带发送 Agent 的可信身份，不能冒充用户指令。

所有 Agent 默认可使用 Code Mode，六个 Agent 操作也可在脚本中组合调用。创建多个 Agent 可用 `Promise.all` 并行调用单个 `agent_spawn`。每次工具调用仍检查当前 Agent 的工具权限、资源范围和审批要求，Code Mode 与创建子 Agent 都不会扩大权限。

默认 delegation 策略为 `proactive`：对能改善速度或质量的独立工作主动分工，并遵守用户明确指定的分工、范围和限制。

会话父子关系只由 `agent.parentSessionId` 表达。数据库直接使用当前 Session、Input 和 Run 模型，不再兼容旧 Team/Task 数据库；使用新库启动。

工作目标和完成标准由对话表达，Agent 自行判断如何推进及何时结束。运行时不维护独立 Goal 状态机，也不会在一轮完成后自动注入续跑指令；后续工作通过同一输入队列交给原 Agent。

通过配置中的 `[agents]` 设置 `max_children`（每个 Agent 的直接子 Agent 数量）、`max_depth`（主 Agent 为第 0 层的最大深度）和 `max_concurrent`（共享并发数量），控制横向与纵向扩展。[配置示例](packages/host/AGENT_CONFIG.md)。

使用 fake model 做本地 smoke test：

```bash
bun run chili -- --model fake "read package"
```

查看 prompt 分层和当前注入的上下文：

```bash
bun run chili -- prompt-debug --cwd .
bun run chili -- prompt-debug --cwd . --text 'use $reviewer' --content
```

Skills 可以用 `$skill` 显式激活，也可以在 CLI/TUI 中启用或禁用：

```bash
bun run chili -- skills
bun run chili -- skills disable reviewer
bun run chili -- skills enable --user reviewer
```

TUI 中执行 `/skills` 会打开 `$` skill picker，`/skills enable|disable <name>` 会更新 skill 配置。

默认模型是 `minimax`。它会加载自研 `@chili/providers` 里的 MiniMax router：

```bash
MINIMAX_API_KEY=... bun run chili -- "总结这个仓库"
```

MiniMax 配置优先使用这些环境变量：

```bash
MINIMAX_API_KEY=...
MINIMAX_BASE_URL=https://api.minimax.cn/v1
MINIMAX_MODEL=MiniMax-M3.1-Flash-Preview
```

MiniMax 只读取 `MINIMAX_*`；曾使用 `ANTHROPIC_*` 配置 MiniMax 的用户需要迁移变量名，`ANTHROPIC_*` 现在专用于 Anthropic。默认通过 Responses 接入 `MiniMax-M3.1-Flash-Preview`（M Plan／MiniMax Code），支持图片、1M 上下文和 `low|medium|high|xhigh|max` 推理强度。

DeepSeek V4 默认使用 Responses 接入：

```bash
DEEPSEEK_API_KEY=... bun run chili -- --model deepseek "总结这个仓库"
```

DeepSeek 配置优先使用这些环境变量：

```bash
DEEPSEEK_API_KEY=
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-v4-pro
```

可选模型为 `deepseek-v4-pro`（0813 版本）和 `deepseek-flash`（V4.1 Flash，支持图片）；旧名 `deepseek-v4-flash` 继续可用，官方会路由到 V4.1 Flash。两者均为 1,048,576 context、393,216 最大输出，支持 `off|low|high|max` reasoning；兼容输入的 `medium|xhigh` 会映射到 `high`。官方 Anthropic 格式端点为 `https://api.deepseek.com/anthropic`，当前 CLI 默认使用 `/responses`。

Kimi K3 使用月之暗面 Responses 接入，默认模型为 `kimi-k3`：

```bash
MOONSHOT_API_KEY=... bun run chili -- --model kimi "总结这个仓库"
```

Kimi 配置优先使用这些环境变量：

```bash
MOONSHOT_API_KEY=
MOONSHOT_BASE_URL=https://api.moonshot.cn/v1
MOONSHOT_MODEL=kimi-k3
```

也兼容 `KIMI_API_KEY`、`KIMI_BASE_URL`、`KIMI_MODEL` 命名。K3 为固定 thinking 模型，支持 `low|high|max` effort，1,048,576 context；CLI 使用 `max_output_tokens=131072` 作为请求默认值。

Z.ai 默认使用最新 `glm-5.3`：

```bash
ZAI_API_KEY=... bun run chili -- --model zai "总结这个仓库"
```

```bash
ZAI_API_KEY=
ZAI_BASE_URL=https://api.z.ai/api/paas/v4
ZAI_MODEL=glm-5.3
```

GLM-5.3 为固定 thinking 模型，支持 `low|high|max` effort，1M context、131,072 最大输出。新增 `glm-5.3-flash` 和 `glm-5.3-flashx`，同样为 1M context、131,072 最大输出，并支持图片。FlashX 当前不在 Coding Plan 中。目录同时保留官方 Coding Plan Anthropic 协议名 `glm-5.3[1m]`；它是同一代模型的协议 alias，不是旧模型。

xAI 使用 Responses，默认模型为 `grok-4.7`：

```bash
XAI_API_KEY=... bun run chili -- --model grok "总结这个仓库"
```

```bash
XAI_API_KEY=
XAI_BASE_URL=https://api.x.ai/v1
XAI_MODEL=grok-4.7
```

`grok`、`xai` 和 `x.ai` 都可作为 provider alias。Grok 4.7 支持 text/image、500k context 与 `low|medium|high|xhigh` reasoning；reasoning 不能关闭。Responses 未显式设置时使用 128,000 的可见输出默认值（不含思考和工具调用）。

新增接入也可直接通过 provider 选择：

| 厂商 / 连接 | 选择方式 | API key 环境变量 | 接入说明 |
| --- | --- | --- | --- |
| 智谱国内 | `--model zhipu` | `ZHIPU_API_KEY` 或 `BIGMODEL_API_KEY` | [国内接口与套餐地址](packages/providers/src/vendors/zhipu/domestic.md) |
| 阿里通义千问 | `--model alibaba` 或 `--model qwen` | `DASHSCOPE_API_KEY` 或 `ALIBABA_API_KEY` | [地区与模型说明](packages/providers/src/vendors/alibaba/README.md) |
| 火山豆包 | `--model doubao` | `ARK_API_KEY` 或 `DOUBAO_API_KEY` | [模型与自定义接入点](packages/providers/src/vendors/doubao/README.md) |
| Anthropic | `--model anthropic` 或 `--model claude` | `ANTHROPIC_API_KEY` | [Claude API 说明](packages/providers/src/vendors/anthropic/README.md) |
| OpenAI 官方 API | `--model openai` | `OPENAI_API_KEY` | [Responses API 说明](packages/providers/src/vendors/openai/README.md) |

智谱国内 `zhipu` 和国际 `zai` 使用独立凭据及地址；显式选择相应 provider。
阿里默认北京区，豆包默认北京 Ark API。API key 的地区、模型开通和套餐权限需与
所选 endpoint 对应。`--model doubao/ep-你的接入点` 可指定自定义部署；未知 ID
默认只声明文本能力、使用保守输出额度，不自动猜测底层模型的思考和图片能力。
高级用法见对应厂商文档。模型目录中的“已配置”表示存在凭据，不等于已核验套餐权限。

支持的厂商和模型默认优先使用 Responses：OpenAI 三种连接、MiniMax、DeepSeek 已知模型、Kimi K3、阿里和豆包目录模型、xAI。Anthropic 使用原生 Messages；未确认支持 Responses 的 DeepSeek／Kimi 自定义模型，保留 Chat Completions。智谱／Z.ai 可通过各自官方 `/api/v1` 地址或完整 `/responses` 地址显式启用 Responses，使用前请核对账号及套餐限制，详见厂商文档。请求失败不会自动切换协议重试。

MiniMax 的旧 `MINIMAX_ANTHROPIC_BASE_URL` 需要改为 `MINIMAX_BASE_URL`，国内地址改为 `https://api.minimax.cn/v1`（国际账号使用 `https://api.minimax.io/v1`）；不保留旧变量回退。

以上目录于 2026-10-07 核对；官方来源、计价条件与接入限制见 [模型目录维护记录](packages/providers/README.md#model-catalog-verification-2026-10-07)。

OpenAI 有三条独立的连接，通过 provider 明确区分：

- `openai`：使用 `OPENAI_API_KEY`，默认连接 OpenAI 官方 Responses API。

- `openai-codex`：使用 ChatGPT 订阅的 OAuth 凭据，只连接 ChatGPT Codex 后端。
- `codex-api`：使用 API key 和自定义 base URL，连接第三方 OpenAI Responses-compatible API。

三者不会互相回退或混用凭据。ChatGPT OAuth token 不会发往 `codex-api` 的自定义 endpoint，第三方 API key 也不会被 `openai-codex` 使用。

### OpenAI 官方 API (`openai`)

```bash
OPENAI_API_KEY=... bun run chili -- --model openai/gpt-6.2-sol "总结这个仓库"
```

默认 endpoint 为 `https://api.openai.com/v1`；可通过 `OPENAI_BASE_URL`、
`OPENAI_MODEL` 配置。裸 `gpt-*` 仍按已有行为选择 ChatGPT；使用官方 API 时显式
选择 `openai`。官方 API 接入、模型来源和验证方式见
[OpenAI 厂商说明](packages/providers/src/vendors/openai/README.md)。

### ChatGPT OAuth (`openai-codex`)

ChatGPT 订阅里的 Codex 可以通过 TUI 斜杠命令登录：

```bash
bun run chili -- serve --provider openai-codex --model gpt-6.2-sol
bun run tui
```

在 TUI 里执行 `/auth login`，浏览器完成 ChatGPT 登录后，Chili 会把 OAuth 凭据保存到 `~/.chili/auth.json`。这个文件包含 access/refresh token，应按密码处理。`openai-codex` 的默认模型为 `gpt-6.2-sol`：

```bash
bun run chili -- --model openai-codex/gpt-6.2-sol "总结这个仓库"
```

OpenAI API、ChatGPT 和 Codex API 均默认使用 `gpt-6.2-sol`，也可选择 `gpt-6.2-astra` 或 `gpt-6-luna`。Chili 为这三个模型设置的默认上下文分别为 500,000、272,000 和 1,050,000 token。目录中仅 GPT-6 Luna 标注了 128,000 token 的最大输出。升级后，读取旧版 Sol 或 Astra 的已保存选择时，Chili 会使用同一连接的默认模型。用 `--model` 显式指定已停用的型号时，CLI 会列出支持的型号。

GPT-6.2 Sol 和 Astra 的推理档位从 `low` 开始，旧配置中的 `off` 和 `minimal` 会转换为 `low`。GPT-6 Luna 支持 `off`（发送 `reasoning.effort=none`），最高支持 `max`。两款 GPT-6.2 模型均可选择 `ultra`，请求时转换为 `max`。开启推理时不会发送 `temperature`。实际模型访问权限取决于 ChatGPT 账号或 API 服务商。参见 [OpenAI 模型目录](https://developers.openai.com/api/docs/models)和 [API 价格](https://developers.openai.com/api/docs/pricing)。

也可以用 `/auth` 查看 OAuth 状态，或用 `/logout` 删除本地 ChatGPT Codex 凭据。`openai-codex` 是 OAuth-only provider，不从 API key 或自定义 base URL 取凭据。

### 第三方 Responses API (`codex-api`)

第三方 Responses-compatible 网关使用专用的 `CODEX_API_*` 环境变量：

```bash
CODEX_API_KEY=...
CODEX_API_BASE_URL=https://gateway.example/v1
CODEX_API_MODEL=gpt-6.2-sol
```

选择该 provider 时，Chili 才会使用这组 API 配置：

```bash
bun run chili -- --model codex-api/gpt-6.2-sol "总结这个仓库"
```

为了平滑迁移，以下旧变量仍作为 `codex-api` 的兼容别名：

```text
OPENAI_CODEX_ACCESS_TOKEN -> CODEX_API_KEY
OPENAI_CODEX_BASE_URL     -> CODEX_API_BASE_URL
OPENAI_CODEX_MODEL        -> CODEX_API_MODEL
```

新配置应优先使用 `CODEX_API_*`。这些旧变量只配置 `codex-api`，不会改变 `openai-codex` 的 OAuth 连接。

### 选择与检查连接

模型选择器分别显示 OpenAI、ChatGPT 和 Api；实际 provider ID 是 `openai`、`openai-codex` 和 `codex-api`。

在 TUI 中可以显式选择连接：

```text
/model openai/gpt-6.2-sol
/model openai-codex/gpt-6.2-sol
/model codex-api/gpt-6.2-sol
/status
```

`/status` 会同时显示当前 `model`、`connection`、`auth` 和脱敏后的 `endpoint`，可用来确认请求实际走的厂商、连接和身份。

TUI 在输入框上方固定一行显示当前进度、耗时和停止提示；思考过程不插入聊天正文，正常的进度说明和最终回答保留。按 `Ctrl+T` 查看完整思考与工具记录，再按 `Ctrl+T` 或 `Esc` 返回聊天并保留原来的输入和滚动位置；详情页中的 `Esc` 不会中断执行，`Ctrl+X` 可显式中断。`/thinking traces show|hide` 也可打开详情或返回聊天。显示方式不改变模型的思考强度。

---

## 开发

```bash
bun run typecheck
bun test
bun run smoke:all
bun run test:index
bun run scripts/probe-minimax.ts --mock
```

`bun run smoke:all` 是跨平台 CLI/runtime 的完整 fake-model smoke 入口，不需要 API key 或外网访问。Electron 的 macOS 打包与实机生命周期门禁独立运行 `bun run smoke:desktop`；发布或修改桌面代码时两者都必须通过。

`smoke:desktop` 在每轮独立临时目录中构建并清理桌面、sidecar 与手机页面，不覆盖共享 release，也只清理本轮启动的进程及其后代。隔离回归入口为 `bun test scripts/desktop-smoke-isolation.test.ts`。远程浏览器全链路使用 `bun run test:e2e:remote`，所需 Firefox、NSS `certutil` 与证书验证说明见上述 Alpha 验收指南。

局部开发验证可单独运行 `smoke`、`smoke:cli`、`smoke:p0p1` 或统一 Agent 验证入口 `smoke:agents`。`smoke:p0` 是 `smoke` 的别名。`bun run smoke` 会在系统临时目录创建 fixture workspace，覆盖 CLI fake model 基础工具循环、`--resume`、runtime `read`/`glob`/`grep`/`edit`/`apply_patch`/`bash` 工具面，以及最小 context compaction 路径。通过的 fixture 会清理；失败的 fixture 会保留并打印路径。需要保留全部 fixture 时可设置 `CHILI_SMOKE_KEEP_WORKSPACE=1`。

`smoke:agents` 通过真实 Host、HTTP 服务和 SDK 验证每次输入的独立结果、暂停后的 Host 重建与恢复、身份额度不变、同根通信、跨根隔离、Code Mode 嵌套和共享并发限制，并确认旧 Team/Task 路由不可执行。

`bun run test:index` 会输出当前 smoke 脚本和按 workspace 分组的 `*.test.ts` 清单，便于后续 worker 快速选择验证范围。

配置好 `MINIMAX_API_KEY` 和所属地区的 `MINIMAX_BASE_URL` 后，可以运行 `bun run probe:minimax` 验证 `MiniMax-M3.1-Flash-Preview` 的 Responses 接入。探针使用最低推理强度并限制输出预算；加上 `--mock` 可在本地验证请求和流式响应。

Prompt、memory/project context 和 skills 的维护说明见 [docs/prompt-skills.md](docs/prompt-skills.md)。

---

## 当前状态

- 早期开发中
- 还没有稳定公开 API
- Bun + TypeScript workspace
- 终端优先，本地优先

---

## 🥚 彩蛋

> 青椒记忆在线 🌶️  
> 祝你假期愉快 🎉

---

## License

Apache-2.0. See [LICENSE](LICENSE).

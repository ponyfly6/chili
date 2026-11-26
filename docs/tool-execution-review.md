# 工具执行、沙箱与审批

2026-11-26：权限改为三档：「请求批准」「帮我批准」「完全访问」，取代 2026-10-07
的「完全访问 / 自动审查」两档。前两档共用同一个操作系统沙箱，读文件、改工作区、
暂存提交和离线测试都在沙箱内直接执行，不触发审批。只有越过沙箱边界的动作才送审，
区别只在由谁审批：请求批准档由你决定，帮我批准档由审批模型决定。本文描述代码现状，
入口是 `packages/tools/src/execution-plan/` 和 `packages/host/src/` 下的权限模块。

## 三个档位

| 显示名 | 协议 ID | 沙箱内的动作 | 越界的动作 |
| --- | --- | --- | --- |
| 请求批准 | `request-approval` | 直接执行 | 暂停，弹出人工审批卡片 |
| 帮我批准 | `auto-review` | 直接执行 | 完整审批模型判断，可选分类器快速通道 |
| 完全访问 | `full-access` | 按当前用户的系统权限执行 | 不审批 |

完全访问关闭 Chili 的文件与网络沙箱，同时跳过硬禁令、审批模型、分类器和扩展审查。
例外：子 Agent 如果被委派了有限的读、写或网络范围，完全访问下它不能运行通用 Bash，
因为没有沙箱就无法守住这些范围；能按对象检查的文件工具仍可使用。

全新安装的默认档是帮我批准。每一轮对话，Host 都把当前档位和规则写进提示词
（`packages/host/src/approval.ts` 的 `reviewPromptFragment`）：说明沙箱里能做什么，
越界要通过工具参数申请，被拒后不要原样重试。帮我批准档的提示词还附上当前审查说明。

## 作用域与设置

**根会话快照。** 档位属于根会话。新建根会话时，Host 把个人默认（档位、审查说明、
`reviewerModel`、分类器设置）复制成会话快照，写成 `session.permission_mode_changed`
事件，`source` 为 `default`、`session`、`fork` 或 `migrated-default`
（`packages/host/src/session-permissions.ts`）。

- 输入框和 `permissions.setSession(rootId, profile, { expectedRevision, idempotencyKey })`
  只改当前根会话。HTTP 入口是 `GET/PATCH /sessions/{rootId}/permissions`。
- 子 Agent 使用根会话的快照，自己不能切换。同一目录下的两个根会话可以用不同档位。
  恢复会话沿用已保存的快照，fork 出的会话复制档位。
- 每次切换，会话 revision 加一，该根会话尚未使用的许可全部作废。按旧档位或旧
  revision 准备的调用会被拒绝，需要重新准备。
- 从完全访问切到前两档时，Host 先终止该根会话在完全访问下启动的命令，确认结束后
  才报告切换完成。15 秒内没结束时，切换照常记录，但会提示清理未确认。

**个人默认。** 个人默认保存在 `<CHILI_HOME>/review-settings.json`（通常为
`~/.chili/review-settings.json`），格式为 `schemaVersion: 2`，代码在
`packages/host/src/user-review-state.ts`。

- 内容包括 `profile`、`reviewInstructions`、可选的 `reviewerModel`、
  `classifier: { enabled, fastPath, threshold }`，以及 `revision` 和 `globalRevision`。
- 文件权限为 `0600`。写入采用同目录临时文件加原子替换，多个 Host 之间用文件锁互斥，
  并按 `expectedRevision` 比较版本。HTTP 入口是 `GET/PATCH /permissions/default`。
- 个人默认只影响以后新建的根会话，三档都可以设为默认。
- 审查说明、审查模型或分类器设置变化时，`globalRevision` 递增，所有根会话的未用许可随之作废。

**CLI。** `--permission-mode <request-approval|auto-review|full-access>` 设置本次目标根会话的档位。
`--yes`（`-y`）等同于把目标根会话设为完全访问，不修改个人默认。

**迁移。**

- 旧设置中的 `auto-review` 映射为帮我批准，`full-access` 映射为完全访问。
  审查说明原文完整保留，现在只用于判断越界动作。`reviewerModel` 也保留。
- 第一次写入 v2 之前，原文件备份为 `review-settings.json.v1.bak`。
- 文件损坏或出现未知档位时报配置错误，不会推断为完全访问。
- 没有快照的旧会话首次被读取时，用迁移时记下的个人默认初始化一次，`source` 为
  `migrated-default`。
- 升级用户只看到一次迁移提示：「读取和工作区内操作不再审查；越界动作才会送审」
  （`packages/protocol/src/runtime.ts` 的 `PERMISSION_MIGRATION_NOTICE`）。
  桌面端在用户确认后才把它标为已读。全新安装不显示这条提示。
- 旧的 `[permissions]` 配置不参与执行。旧客户端用全局写接口改权限时，会收到 409，
  提示升级客户端。

## 执行链

1. 执行器冻结实参、工具定义和资源身份。Host 据此生成不可变的 `ExecutionPlan`
   （`packages/tools/src/execution-plan/plan.ts`）。计划包含身份、动作、申请的增量、
   委派上限、显式拒绝，以及准备时的档位和 revision。模型只能申请目标，计划里没有
   任何由模型直接提供的授权。
2. `PermissionCoordinator.assess`（`packages/host/src/permission-coordinator.ts`）调用
   `assessExecution`（`packages/tools/src/execution-plan/assess.ts`），把调用分为三类：
   - **沙箱内**：直接放行，`source: "policy"`，不装配审查上下文，也不调用模型。
     包括以下几类（按 Host 注册的内置定义识别，同名替换无效）：
     - 整盘读：`read`、`read_image`、`glob`、`grep`。
     - Host 内部只读查询：`tool_search`、`mcp_status`、`agent_list`、`delegation_status` 等。
     - 编排类：`code_mode`、`agent_spawn`、`agent_send` 等 Agent 编排和 `delegation_set`。
       子调用各自过执行门。
     - 只读展示：`activate_skill`、`present_file`。
     - 管理本会话的进程：`process`。
     - 不碰受保护对象的工作区写入。
     - `use_default` 的 Bash。
   - **越界**：交给人工或审批模型。包括 `require_escalated` 的 Bash、工作区外或受保护目标的
     直接写入、未被直接放行的 MCP 工具，以及非 Host 内置的工具。
   - **拒绝**：不出卡片，也不送审。拒绝分为 `hard_deny`、`not_authorizable`、
     `backend_unavailable`、`unsupported_target` 四种。
3. 请求批准档在 `module-gate.ts` 的 `preauthorize` 阶段等待人工决定。这一步发生在
   调用占用调度槽和文件锁之前，也不计入模块的 60 秒时限。批准后，调用重新排队，
   再复核对象和版本。
4. `review` 阶段按档位处理：
   - 完全访问不调用任何审查模块。
   - 请求批准档用人工决定替代内置结果。
   - 帮我批准档由内置模块 `chili.execution-review`（`approval.ts` 的
     `createHostExecutionGate`）做完整审批，可以经过分类器。
   - 内置结果为允许之后，扩展模块仍可追加否决，但不能把拒绝改成允许。
5. Host 为本次调用签发一次性许可（`packages/tools/src/execution-plan/permit.ts`）。
   快照、首次文件副作用、拿到锁之后、Bash 启动前，都会复核许可是否仍有效。
   Bash 在启动前一刻原子消费许可，只能消费一次。档位、revision、委派或审查证据
   变化后，旧许可失效。

`code_mode` 里的每个子调用都有自己的 `callId` 和计划，分别过执行门。外层脚本只负责编排。

## 沙箱边界

前两档的沙箱规则相同。实际的文件和网络权限由 `packages/host/src/sandbox-policy.ts`
的 `compileSandboxPolicy` 编译，交给平台后端执行：可写范围为
（工作区 ∪ 私有临时目录 ∪ 已核实的 Git 工作数据 ∪ 已批准的写增量），与委派写范围
取交集，再扣除显式拒绝和受保护对象。网络只开放已批准的增量。

**读。** 整盘按当前用户已有的权限可读，包括主目录和凭据文件。`read`、`read_image`、
`glob`、`grep` 都接受工作区外的绝对路径。配置里的显式读拒绝仍然有效。子 Agent
如果被委派了有限的读范围，就不能运行 Bash，因为沙箱无法把 shell 限制在这个范围内。

整盘读也包括 `<CHILI_HOME>/chili.sqlite` 里的 `host_secrets` 表。读到它只能看到密钥，
不能伪造记录：Chili 的状态对所有写入授权都受保护（见下文），纠错记录和会话审批的
动作键使用各自独立的随机密钥，读到其中一个也无法替另一个签名。

把密钥移出整盘读范围的评估结论：暂不改动。读到密钥的价值有限，因为伪造记录还需要写
Chili 的状态，而它对所有授权都受保护。macOS Keychain 在源码运行时按 bun 二进制授予
访问权，沙箱里的 bun 进程同样能取到，等于没有保护；Linux 需要 Secret Service（D-Bus），
Windows 需要 DPAPI，各端成本不同。如果以后要收紧，较省事的做法是把密钥放进
`<CHILI_HOME>` 下单独的文件，并加入所有启动和读文件工具的默认读拒绝。

**写。** 默认可写的只有三处：工作区、本次命令专用的私有临时目录（`chili-sandbox-*`，
`TMPDIR` 指向它）、已核实的 Git 工作数据。工作区内的写入不需要审批，包括直接写工具
`write`、`edit`、`apply_patch`、`git_apply_patch` 和 Bash。

工作区本身过宽时，受限 Bash 拒绝运行：工作区是主目录、包含主目录的目录，或系统目录
（例如 `/`、`/Users`、`/tmp`），因为其下所有个人文件都会变成可写。判断按对象身份进行，
能识别 firmlink 和 bind mount（`packages/host/src/workspace-breadth.ts`）。这时可以
打开具体的项目目录，或者主动切到完全访问。

**Git 拓扑与受保护对象。** `packages/tools/src/git-topology/` 直接解析仓库文件，
不执行仓库里的代码。它能识别普通 `.git/`、`.git` 指针文件、链接 worktree 和子模块。

- 链接 worktree 的真实 gitdir 和 commondir 位于工作区外，解析后加入可写范围。
  index、objects、refs、reflog、HEAD、stash 等日常数据都可写，所以 `git add`、
  本地 `commit`、切换到已有分支、`stash`、`rebase` 都不触发审批。
- 以下对象受保护。修改它们（包括对应的 `.lock`、原子替换、删除和改名）需要审批：
  - 所有生效的配置文件：本地 config、`config.worktree`、include 和 includeIf 引入的文件。
  - `.git` 指针文件、`commondir`、反向 `gitdir`，以及 `worktrees/` 和 `modules/`。
  - 实际生效的 hooks：默认 hooks 目录、`core.hooksPath`（相对路径按每个 worktree 根解析）、
    `.husky/`，以及 lefthook、pre-commit 等转发入口。
- 工作区根目录下的 `.chili`、`.agents`、`.codex` 默认写保护。任何写入授权都不能打开它们：
  Bash 写增量、MCP `permissions`、直接写工具和会话回环都一样，精确批准它本身也不行，
  写增量落在其中按 `not_authorizable` 拒绝。工作区内嵌套的同名目录（例如 `packages/app/.codex`）
  是普通的工作区内容，直接写工具和 Bash 一样在沙箱内直接执行；工作区外的同名目录
  （例如 `~/.codex`、`~/.agents/skills`）按普通的区外写处理，批准后可以写。
- Chili 自己的状态：`<CHILI_HOME>` 整棵树（除 `memory/`）不论在哪，都不可授权、不可写。审批、直接写工具
  和沙箱用同一套判定（`packages/tools/src/chili-home-protection.ts`）。
  - macOS 用 subpath 否决并排除 `memory/`；Linux 只读挂载整棵树，再把 `memory/` 单独挂成可写。
  - 整棵树受保护，所以还不存在的名字（配置、SQLite WAL、锁、启动后才新建的设置临时文件）也写不了。
  - 顶层链接：链接路径本身总在树内受保护，悬空或指向 `memory/` 的也一样（`memory/` 里的目标仍按 Memory 处理）；
    指向 `CHILI_HOME` 以外的，目标也一并保护，经链接写入同样被拒。
  - 授权根覆盖这些对象时保护仍然有效，Seatbelt 把它们放在所有授权之后，作为最终否决。
- 落在受保护对象内部的写根（工作区根的元数据目录、`CHILI_HOME`、Git 控制对象），包括委派写范围，编译策略时
  一律剔除，否则 Linux 上嵌套挂载会覆盖只读父树；显式申请的写增量在出卡片之前按 `not_authorizable` 拒绝
  （`sandbox-policy.ts` 的 `protectedWriteTargetRefusal`）。例外只有 `memory/`，以及被精确批准的 Git 控制对象本身。
  Git 拓扑自己核实的工作数据（index、refs 等）不在此列。
- 受保护对象的祖先目录禁止改名和删除，防止先 `mv .git x` 再重建目录来绕过保护。
- 尚不存在的受保护对象会被预先禁止创建。
- 批准某个精确的 Git 控制文件，只打开这一个对象和它的 `.lock`，其他控制对象仍受保护。
- `git push -u`、`checkout -b x origin/x` 会写 `.git/config`，所以除了网络增量，
  还要申请这个文件的写增量。这是预期行为。
- 拓扑无法核实、有循环或规模超限时，受限 Bash 按 `backend_unavailable` 拒绝启动。

**硬链接。** 每次启动前，后端都会扫描所有写根中 `nlink > 1` 的文件，即使整个工作区可写也照样扫描。

- 一个 inode 的所有名字都在写根内，才视为安全。否则，它在写根里的名字都加入受保护对象。
- `node_modules/.pnpm` 这类包管理器链接目录不逐个扫描，整个目录设为只读。如果
  `node_modules` 其他位置有链接指向工作区外，最外层的 `node_modules` 整个变为只读。
  在沙箱里安装依赖会因此失败，需要申请越界权限。
- 扫描超出条目数或时间上限时，这个工作区的受限 Bash 显示为不可用。
- 运行中新建的链接也会被阻止：macOS 由内核拒绝从只读源 `link()` 进写根，
  Linux 由跨挂载点 `link()` 的 `EXDEV` 拒绝。
- 直接写工具不原地改写文件：先在同目录写临时文件，再原子替换目录项，
  所以多链接文件在工作区外的其他名字保持原内容（`packages/tools/src/file-mutation.ts`）。
- 共享的扫描逻辑在 `packages/tools/src/sandbox/hardlinks.ts`。

**网络默认断开。** 公网、局域网、本机 IPv4/IPv6 回环和路径型 Unix socket 都连不上。

- 继承来的代理环境变量会被清除。没有授权时，进程拿不到任何出口。
- 父子进程之间的匿名管道照常可用。
- 沙箱进程只继承 `PATH`、`HOME`、`SHELL`、`LANG`、`LC_ALL`、`TERM`，再加
  `GIT_TERMINAL_PROMPT=0` 和调用自带的 env 覆盖（`bash-runner.ts` 的 `sandboxCommandEnv`）。
  Host 自己的模型密钥不会传进去。

**固定 helper。** `grep` 使用的 `rg`，以及直接工具使用的 Git helper，在前两档也通过同一个后端启动，
同样断网。搜索类 helper 只读；Git helper 可以写工作区和 Git 工作数据。机器没有可用后端时，
这些工具也会停用。

**硬禁令。** 前两档中，能从实际 argv 判定为「递归删除系统根目录或整个用户主目录」的命令直接拒绝，
不进入审批（`packages/tools/src/execution-plan/hard-deny.ts`）。

- 覆盖 `-rf`、`-r -f`、`--recursive --force` 等参数写法，以及 `sudo`、`doas`、`env`、
  `command`、`nohup` 等包装。
- 也覆盖 `cd ~ && rm -rf .` 这类先切目录再删的写法，并对 `xargs rm` 做兜底检查。
- 主目录以 Host 认定的为准，不信任调用里传入的 `HOME`。
- 第一版不做通用的命令前缀规则。

## 越界申请

**Bash。** Bash 工具有三个公开参数（解析见 `packages/tools/src/execution-plan/targets.ts`）：

```json
{
  "command": "bun test integration",
  "sandbox_permissions": "require_escalated",
  "justification": "集成测试需要连接本机已启动的测试服务",
  "permission_targets": {
    "network": [{ "kind": "loopback", "protocol": "tcp", "port": 3000, "operation": "connect" }],
    "write": []
  }
}
```

- `sandbox_permissions` 省略时为 `use_default`，在沙箱内运行。这时不能带
  `justification` 或任何目标。
- 设为 `require_escalated` 时，必须写非空的 `justification`，并至少列出一个目标。
  理由只用来说明意图，本身不授予任何权限。
- `permission_targets.network` 最多 16 项，有四种：
  - `loopback`：协议 `tcp` 或 `udp`，端口，`connect` 或 `listen`。
  - `unix_socket`：一个具体的绝对路径。
  - `lan`：私网、链路本地或 ULA 的 IP 字面量，加端口、协议和方向。
  - `internet`：`purpose` 和 `domains`。域名只作说明，不限制访问范围。
- `permission_targets.write` 最多 32 项，格式为 `{ path, kind: "file" | "tree" }`。
  路径必须是具体的绝对路径，不能是通配符，也不能是 `/`。
- 非法端口、模糊路径、前后矛盾的目标，在参数校验时就会被拒绝。

批准只授予所列的增量，其余限制继续由后端执行。以下申请在出卡片之前就会被拒绝：

| 申请 | 拒绝类型 |
| --- | --- |
| 超出子 Agent 的委派上限 | `not_authorizable` |
| 回环目标指向 Chili 的保留端口（4777、控制端口池 47500–47599、出口代理池 47600–47727，无论当前是否在监听）或 Chili 自己登记的其他监听端口 | `not_authorizable` |
| 写增量落在工作区根目录的 `.chili`、`.agents`、`.codex` 内，或落在 Chili 的状态上 | `not_authorizable` |
| 后端做不到，或写根超出硬链接扫描上限 | `unsupported_target` / `backend_unavailable` |

申请会说明「实际开放了什么」，卡片和审批模型看到的是同一份说明。

**直接写工具。** `write`、`edit`、`apply_patch`、`git_apply_patch` 的目标在工作区外或属于受保护对象时，
Host 在执行前算出这次调用的写增量，并绑定每个目标当前的对象身份，按会话档位送审，
不需要模型改用 Bash。补丁里的所有目标会整组预检，任何一项被拒，整组都不执行。

- 批准一个区外文件，不包括创建它缺失的父目录；那需要批准整棵目录。
- 受保护对象只有精确批准它本身才会打开。批准整棵目录或区外增量都不会顺带打开它。
  Agent 元数据和 Chili 的状态例外：精确批准也不会打开。
- 网络挂载和 UNC 路径不能写。

**被沙箱拦下之后。** Host 不会自动重试。Bash 结果可能带有
`denial: { kind: "suspected_sandbox", hint }`（`packages/tools/src/execution-plan/denial.ts`）。

- 这是根据程序输出做的启发式判断，不是后端的确认，伪造的错误文本不能换来任何授权。
- 提示会写明已经完成的步骤不会重跑，并建议可能缺少的 `require_escalated` 目标。
- 是否重新发起、申请什么，由模型决定，然后走正常审批。后台进程同样不会被自动重启。

## 人工审批（请求批准）

**谁能审批。** 卡片只发给已附着到该根会话的交互客户端：桌面端、TUI，以及在终端里
运行的交互式 CLI REPL（`packages/tools/src/deferred-approval.ts`）。

- 没有客户端时，需要审批的动作会被立即拒绝，提示「需要你的批准，但没有可交互的客户端」，
  不会默认放行。一次性的 `chili "…"` 和管道输入的 REPL 都属于这种情况。
- 最后一个客户端断开后，待审批项保留 30 秒，然后关闭。
- 每个 Host 最多同时有 128 个待审批项。
- 决定通过 `POST /sessions/{rootId}/approvals/{approvalId}/resolve` 提交，按 revision
  做原子状态迁移。双击、多端同时提交或 SSE 回放，都最多生效一次。
- 取消、会话关闭或 Host 关闭时，未完成的卡片会被关闭，对应动作不执行。

**卡片内容。** 卡片展示：

- 根会话，以及发起的 Agent（子 Agent 显示名字和路径）。
- 完整动作。Bash 先逐行列出 env 覆盖（名字像凭据的变量值会被遮蔽），再列出原样的命令。
  其他工具展示完整的规范化参数。
- cwd、前台还是后台、`justification`。
- 每项增量的实际含义，例如「允许此命令及其子进程连接 localhost:3000/TCP」。

动作超过 100,000 字符时，不出卡片，直接拒绝，并提示拆成更小的调用。

**按钮。** Shell 和文件动作的卡片有四个按钮，桌面、TUI 和 CLI 一致：

- **仅本次**：只放行这一次调用。
- **本会话内同一命令、同一权限不再询问**：记住这个精确动作，见下文。
- **拒绝**：拦下这次调用，拒绝理由返回给模型。
- **拒绝并说明怎么改**：必须填写说明。提交后立即中断该根会话的本轮，撤销未使用的许可，
  取消尚未启动的嵌套调用。说明会持久化，作为该根会话的下一条输入。

即使人已经批准，扩展模块仍然可以追加否决。请求批准档不做计数熔断。

**本会话记忆。** 选择「本会话内…不再询问」后，Host 用带密钥的摘要记录这个动作
（`packages/tools/src/execution-plan/action-key.ts`）。

- 摘要覆盖：工具身份和修订号；命令原文的字节和前台/后台（其他工具用完整实参）；
  cwd 和工作区；全部 env 覆盖；申请的增量和目标的对象身份；发起者及其委派链。
- 不规范化空白和引号，不做前缀匹配，也不包含每次都会变的 `callId`。
- 记忆挂在根会话下，同时绑定发起者和当时的 revision。
- 根会话切换档位（revision 递增），或审查说明、审查模型、分类器设置变化（`globalRevision` 递增）后，
  记忆不再命中。会话结束、归档、删除，或 Host 重启，记忆都会清空。
- 每次命中仍然签发一张独立的一次性许可。

## 模型审批（帮我批准）

**完整审批。** 越界调用交给一个独立、无工具的审批模型，输入包括：

- 固定的审查角色说明。
- 带来源标记的任务证据（`packages/host/src/review-context.ts`）。只有标为
  `human_user` 或 `human_answer` 的证据才代表人的意图。
- 个人审查说明。
- 本次的 `permissionRequest`：命令、cwd、env（遮蔽凭据值）、申请的增量和对应说明、发起者和委派链。

关于模型的选择和输出：

- 优先使用 `reviewerModel`，没设置时沿用任务模型的选择，但不共享任务的推理过程。
- 模型必须只返回 `{ "decision": "allow" | "deny", "reason": "…" }`。
- allow 只授权这一次调用，不会累积成规则。公网申请也由模型审批。

以下情况都按基础设施错误处理，并阻止执行：调用失败、60 秒超时、输出无效或超长、
模型尝试调用工具、输入超过 200,000 字节。这类错误与模型的明确拒绝分开记录。
被拒时，拒绝理由返回给主模型，要求它先问用户是否仍需要这个结果。

**误拒纠正。** 只有完整审批模型明确拒绝的调用，才提供纠正入口：

- 桌面端的「批准这个动作一次」按钮。
- CLI 的 `/approve-once [call-id]`。
- HTTP 的 `POST /sessions/{rootId}/tool-calls/{callId}/correct`，可以带幂等键。

硬禁令、策略拒绝、扩展否决和审查故障都不提供这个入口。点击后，Host 做两件事
（`permission-coordinator.ts` 的 `beginCorrection`）：

1. 向发起者的上下文注入一条说明：用户批准了这个具体动作，仅限完全相同的调用、仅限一次。
2. 记录一次性指纹，覆盖全部实参、命令、理由、env、cwd、前后台、增量和发起者。

**点击本身不执行工具。** 模型用新的 `callId` 重发完全相同的调用时，Host 消费指纹，
只跳过这一次的模型审批，结果记为 `source: "user"`。

- 改动任何一个参数，指纹都不命中。
- 硬禁令、后端限制、委派上限和扩展否决仍然生效。
- 原拒绝记录保留。
- 可纠正的拒绝只保存在当前 Host 进程的内存里，Host 重启后无法再纠正。

**熔断。** 帮我批准档按 `(rootSessionId, rootTurnId)` 统计完整审批模型的明确决定
（`permission-coordinator.ts` 的 `ReviewDenialBreaker`），直接调用、`code_mode`
子调用和同一轮的子 Agent 都计入。

- 连续拒绝 3 次，或最近 50 次决定中拒绝 10 次，就中断本轮。窗口不满 50 次也可以触发。
- 每轮只触发一次，下一次真正的人类输入开启新一轮。allow 会把连续拒绝数清零。
- 以下情况不增加、也不清零计数：沙箱拦截、硬禁令、扩展否决、人工纠正、策略放行、
  分类器放行或故障。
- 审批基础设施连续失败 3 次也会中断本轮。这个计数单独进行，沿用
  `packages/tools/src/dispatch-scope.ts` 的 `ToolReviewFailureGuard`。

## 公网与局域网授权

**受管出口代理。** 公网和局域网授权不是把沙箱整个打开，而是经过 Host 内置的受管出口代理
（`packages/host/src/egress-proxy/`）。

- 每个获批的进程树分到一个独立的代理端口。代理只监听 `127.0.0.1`，同一端口支持
  HTTP CONNECT、普通 `http://` 转发和 SOCKS5（仅 CONNECT，无认证）。沙箱只能连到这个端口。
- 代理对每个连接解析一次域名，再直接用解析出的 IP 建连，防止 DNS 重绑定。
- 公网授权会拒绝以下目标：回环、私网、链路本地、CGNAT、组播、文档和保留地址段，
  映射到这些范围的 IPv6 地址，本机各网卡地址及其所在子网，以及 `localhost` 这类名字。
- 局域网授权按「地址 + 端口」精确匹配。一个命令同时有公网和局域网授权时，共用同一个端口，
  按合并后的规则检查。
- 授权进程会被注入 `HTTP(S)_PROXY`、`ALL_PROXY=socks5h://…` 和 `NODE_USE_ENV_PROXY=1`。
  已批准的回环目标写进 `NO_PROXY`。
- 机器上的固定路径有可信的 `nc` 或 `ncat` 时，还会注入 `GIT_SSH_COMMAND`，让 SSH
  通过 SOCKS 出去。
- 代理端口和运行时端口都属于 Chili 自己，命令不能申请回环访问它们。新代理也会避开
  最近 6 小时内批准给命令的回环端口。

**只对认代理的客户端有效。** 直接建立裸 socket 的程序，在获得授权后仍然连不出去，
结果是安全的失败。代理只转发 TCP：UDP、QUIC、mDNS、`git://` 和入站连接都不可用。
审批卡片会如实写明这些限制：

> 此命令及其子进程可访问任意公网地址（经 Chili 代理，包含依赖脚本）。填写的域名仅说明用途。
> 进程可以读取当前用户可读的所有文件，包括凭据。本机服务和局域网仍受限。

整盘可读，加上不限域名的公网出站，可能导致凭据外泄。在帮我批准档，这类申请也由
模型批准，这是已接受的产品风险。SSH 方式的 `git push` 如果要用 ssh-agent，
还需要另外申请 `unix_socket`，即 `$SSH_AUTH_SOCK`。

## 后台进程与租约

`background: true` 的 Bash 命令持有一份租约，租约记录根会话、发起者、来源、后端和权限摘要。

- 进程列表会显示租约，例如「本次 · 可连接 localhost:3000」。桌面端在「进程」面板，
  TUI 在 `ProcessesView`。
- 授权只在这棵进程树里有效，兄弟调用、新命令和其他会话都不能借用。
- 进程树结束时按顺序回收：冻结新连接，结束进程树，关闭转发，删除私有临时目录，最后释放租约。
- 租约记录写在 `<CHILI_HOME>/run/leases/`（`packages/host/src/process-leases.ts`）。
  记录本身不授权任何东西，也不保存要发信号的 PID。
- Host 重启后，只清理已退出 Host 遗留的临时目录和记录，不会向旧 PID 发信号。
- 停止进程、停止 Agent、归档、删除和关闭 Host，都会结束对应的进程树。

## MCP

**`approval_mode`。** 在 `mcp.json` 里，工具级的 `tools.<name>.approval_mode` 优先，
其次是服务级的 `default_tools_approval_mode`，都没配置时为 `auto`
（`packages/mcp/src/approval.ts` 的 `resolveMcpApprovalRoute`）。

| 模式 | 行为 |
| --- | --- |
| `auto` | 服务来自用户配置，并且 `tools/list` 声明了 `readOnlyHint: true` 时直接调用。其他情况按档位交给人或模型 |
| `prompt` | 每次都走审批，包括只读工具。帮我批准档走完整审批，不经分类器 |
| `approve` | 只有用户配置能使用，跳过调用审批。项目配置里写的 `approve` 会被忽略 |

其他规则：

- 服务的命令、地址、来源或身份变化后，旧信任不会套用到同名的新服务上，调用需要重新准备。
- 人工卡片有五个按钮：「允许」「本会话允许」「总是允许」「拒绝」「拒绝并说明怎么改」。
  - 「本会话允许」只在当前根会话内修改这个工具的审批策略。
  - 「总是允许」把这个工具的 `approve` 和服务身份 `approval_identity` 原子写入**用户**配置。
  - 在 `prompt` 模式下，卡片会注明选择这两项等于修改工具策略。
  - 模型不能代替用户写入永久设置。

**本地 stdio 服务进沙箱。** 前两档中，本地 stdio 服务按根会话权限，通过同一个后端启动
（`packages/mcp/src/stdio-launch.ts`、`sandbox-policy.ts` 的 `compileMcpSandboxPolicy`）。

- 沙箱基线与 Bash 相同：可写工作区，默认断网。
- 服务需要的额外权限，在用户配置的服务条目里用 `permissions` 声明，目前只能声明
  回环、Unix socket 和写路径。声明 `internet` 或 `lan` 的服务会被拒绝启动。
- 声明了 Chili 保留端口、或写目标包含工作区根目录的 `.chili`、`.agents`、`.codex` 或 Chili 状态的服务，
  在信任确认阶段就被停用（`mcp_permissions_not_authorizable`），谁确认都不能启用；启动时还会再查一次。
- 服务启动时疑似缺少网络权限的，界面会收到 `mcp_network_permission_missing` 诊断。
- 连接池按根会话、档位、委派、服务身份和配置隔离。完全访问会话启动的连接不会借给受限会话。
- 完全访问下，stdio 服务直接在宿主上启动；带委派策略的子 Agent 启动的服务除外，仍进沙箱。
- 远端 MCP 的 HTTP 由 Host 发出，按上面的审批规则处理。

## 子 Agent

- 子 Agent 的委派（`ToolAccessPolicy`）可以限制工具、写范围、读范围、网络目标和
  区外写根（`read`、`network`、`extraWrite`）。`agent_spawn` 只能收窄父级的范围。
- 子 Agent 可以在上限内申请越界，审批方与根会话相同。卡片显示在根会话里，标出实际发起者。
- 超出上限的申请直接按 `not_authorizable` 拒绝，不出卡片。
- 父级的一次性许可只属于父级那次调用，子 Agent 不能继承。

## 风险分类器

分类器只在帮我批准档生效（`packages/host/src/classifier/`），调用 OpenAI Decisions API
（`POST https://api.openai.com/v1/decisions`，模型 `gpt-6-luna`）。

**设置。** 设置是 `review-settings.json` 中的 `classifier: { enabled, fastPath, threshold }`，
默认 `{ enabled: false, fastPath: false, threshold: 0.99 }`，属于根会话快照的一部分。
桌面「设置 → 风险分类器」可以开关分类器和快速通道；关闭分类器时，快速通道一并关闭。阈值在界面上只读。

**哪些调用会评分。** 只有帮我批准档里原本要走完整审批的调用，例如：

- `auto` 模式下没有直接放行的 MCP 工具。
- 工作区外或受保护目标的直接文件写入。
- 非 Host 内置的工具。

以下调用永远走完整审批，不评分：

- `require_escalated` 的 Bash 调用（`skipReason: "escalated_shell"`）。
- MCP `prompt` 模式的调用（`skipReason: "prompt_mode"`）。

沙箱内直接执行的动作、请求批准档、完全访问和硬禁令都不调用分类器。

**影子模式（开启后的默认状态）。** 对同一个合格调用，分类器和完整审批同时运行。
工具只等完整审批，以它的决定为准。分类结果只记录下来，用于比较。

**快速通道（默认关闭）。** 两边同时启动：

- 先到的有效完整决定立即生效。
- 如果先到的是有效低分（P ≥ 阈值），复核版本后放行，结果记为 `source: "classifier"`，
  并取消仍在进行的完整审批。
- 完整审批的拒绝或失败一旦落定，迟到的低分不能推翻它。
- 每次评分只覆盖同一个动作。超过 2 次调用的序号差、动作或规则版本不同，记为 `stale`；
  人类指令、设置、委派或授权版本变化，记为 `auth_changed`。两种情况都改走完整审批。
  审批完成时、拿到锁之后和启动之前，都会复核评分。

**分类器从不拒绝。** 它只能放行，或者把调用交给完整审批。以下情况都回落到完整审批：

- 低于阈值。
- 超过 6 秒超时、请求失败、拒答、格式错误。
- 缺少密钥（`no_key`）、输入过大、证据不全。
- 同时进行的分类超过 16 个。

分类器的失败不计入基础设施熔断，分类器放行也不清零拒绝计数。

**密钥来源**（`packages/host/src/classifier/credentials.ts`）。Host 启动时解析一次 `OPENAI_API_KEY`：

1. 进程环境变量。
2. `<CHILI_HOME>/.env.local`。
3. 源码开发模式下，Chili 源码根目录的 `.env.local`（按 `import.meta` 定位）。

任务的 cwd 不在查找路径里。不过在其他目录直接用 `bun` 运行源码 CLI 时，Bun 会先把该目录的
`.env.local` 载入进程环境，它就排在了第一位；这时应加 `--no-env-file`。发布 CLI 和桌面 sidecar
编译时已关闭 Bun 的 dotenv 自动加载，桌面源码 sidecar 也以 `--no-env-file` 启动。

密钥只附加到固定的官方端点，不跟随重定向，也不会出现在工具 env、MCP env、日志、事件或界面里。
但沙箱整盘可读，工具进程仍能自己读取 `.env.local` 文件。

**影子报告。** 运行 `bun run scripts/classifier-report.ts [路径]` 查看，内容包括：
合格调用数和配对覆盖率、误放候选（分类器判低风险、完整审批却拒绝）、两边延迟的 p50/p95，
以及每千次调用的成本。没有 usage 的调用，成本记为「未知」。

## 平台后端

三个平台共用 `packages/tools/src/sandbox/contract.ts` 中的后端接口和能力报告。
能力报告逐项给出状态（`supported`、`partial`、`unsupported`、`unknown`），覆盖：
整盘读、写根、受保护对象、硬链接扫描、运行期硬链接阻止、默认断网、回环 connect 和 listen、
Unix socket、局域网、经代理访问公网、进程树回收。

Host 启动时探测后端，桌面输入框会显示「Bash 已停用：原因，可切换到完全访问」。
后端不可用时，前两档停用 Bash 和依赖固定 helper 的工具，并提示可以切到完全访问。
执行永远不会回落到无沙箱的宿主进程。

**启用规则（第二道门，`packages/tools/src/sandbox/gate.ts`）。**

- 探测用实际的启动器（macOS 的 `sandbox-exec` 加 reaper，Linux 的 helper）跑正例和反例。
  写根、区外文件和硬链接夹具建在**工作区所在的卷**上（工作区 `.chili/` 下的私有目录，结束后删除）；
  socket 和私有临时目录仍在系统临时卷上，与真实启动一致。结果按后端版本、系统版本和卷缓存。
- 整个探测有时间上限（45 秒）。超时、`partial`、`unknown` 都按不可用处理。
- **必需能力**：整盘读、写根、受保护对象、硬链接扫描、运行期硬链接阻止、默认断网、
  回环 TCP connect、进程树回收。任一项不是 `supported`，前两档的 Bash 不可用。
- **可选能力**：回环 listen、回环 UDP、按路径放行的 Unix socket、局域网、经代理访问公网。
  某项是 `partial` 或 `unsupported` 时，只拒绝对应的目标（`unsupported_target`），在出卡片和送审之前，
  其余功能照常可用。局域网的 `partial` 表示只能经出口代理做 TCP connect。

**macOS（Seatbelt，`packages/tools/src/sandbox/macos/`）。**

- 使用固定的 `/usr/bin/sandbox-exec`，规则为 `deny default` 加 `file-read*`。
  不存在的受保护对象用 regex deny 预先禁止。同时禁止 fcntl 64/80/110，拒绝含符号链接的写根。
- 回环 TCP connect 报告为 `supported`；UDP 是单独的可选能力 `loopbackUdp`，报告为 `unsupported`。
- **listen 无法限定在回环上**：Seatbelt 只能按端口放行监听，进程若绑定所有网卡，局域网设备也能连进来。
  按 decisions §8，`loopback listen` 可以按单条命令申请，只放行获批端口，授权随该进程树结束而失效；
  卡片要写明局域网也可能访问（执行门的卡片文案改动由 core 负责）。
- **UDP 不支持**：发送 UDP 需要在所有网卡上绑定临时端口，所以一律拒绝。
- **局域网只部分支持**：后端本身不放行局域网，只能经出口代理，限于认代理客户端的 TCP connect。
- Unix socket 用 `path-literal` 只放行申请的那个路径，不放行它所在的目录。
- 公网只允许连到本次授权的代理端口，外加 TLS 校验所需的系统服务。
- **单文件授权的 TOCTOU 缓解**：
  - 批准时记录目标的对象身份（dev、ino、链接数和类型；尚不存在的目标记录最近的真实父目录）。
    Host 和后端在启动前各核对一次，对象被替换就拒绝启动。
  - 对这个文件，规则还禁止建链接、改标志、改属主和改 setuid，只允许以普通文件形式重建。
  - 运行期间，Host 每 100 ms 检查一次，并监视父目录。目标变成非普通文件，或者链接数增加时，
    立即结束整棵进程树，并报错「an approved object was replaced」。
  - 已知局限：运行中用另一个单链接普通文件改名覆盖这个名字，检测不到；替换到终止之间可能有少量写入落地。
    目录授权只在启动前核对。
- 进程树回收：沙箱内的启动器在结束时向同一沙箱内的所有进程发 `SIGKILL`。
  已知缺口：后代如果先杀掉启动器和监视进程，再用 `setsid` 脱离，就可能残留。
- 可用的探测结果按系统版本和工作区所在卷缓存在进程内存中，没有 TTL；不可用的结果不缓存。

**Linux（bwrap + seccomp，`packages/tools/src/sandbox/linux/`、`native/linux-sandbox/`）。**

- 原生 helper `chili-linux-sandbox` 随 CLI 分发。安装脚本和 npm 包都把它放在 `chili` 旁边。
- 查找顺序：
  1. 设置了 `CHILI_LINUX_SANDBOX_HELPER` 时，只用它指向的路径。
  2. CLI 可执行文件旁边。
  3. `<CHILI_HOME>/bin/`。
  只使用第一个找到的候选。从源码运行时，必须用环境变量指向 cargo 构建产物。
- 信任规则（`helper-trust.ts`），每次探测和启动都会重新检查：
  - 必须是普通可执行文件，属主为 root 或当前用户，组和其他用户不可写。
  - 路径上的每级父目录也要满足这些要求；带粘滞位的目录（如 `/tmp`）例外。
  - 路径上的符号链接必须属于 root。
  - 不能位于本次启动可写的任何位置，包括工作区、写根和私有临时目录。
  - 首次通过检查后，固定 dev、inode、大小和修改时间。之后 helper 一旦变化就不再运行，
    需要重启 Chili。
  - 安装目录组可写（例如 0775 的 npm prefix）也会导致检查失败。
- helper 只使用固定位置、属于 root 的 `bwrap`，并拒绝 `LD_*` 等不安全环境变量。
  沙箱内的规则：
  - `--ro-bind / /` 提供整盘读，写根用 `--bind`，受保护对象用只读挂载覆盖。
  - 受保护对象的祖先目录做成挂载点，对它们改名会返回 `EBUSY`。
  - 不存在的受保护对象用 `/dev/null` 或只读空目录占位，例如 `.chili`、`.agents`、`.codex`、hooks 目录和各种 `.lock`。
    例外是 Git 一旦发现存在就会读取的文件：`commondir`、`gitdir`、普通仓库里的 `config.worktree`，以及尚不存在的
    include 配置文件。占位会让 Git 读取失败而中止，所以这些路径不占位，改为启动时记下“不存在”，在进程树结束、
    Host 回收时检查。Bash（前台和后台）和 MCP stdio 服务的进程树都适用。如果被沙箱进程新建了，Host 会把它移到
    `<CHILI_HOME>/run/quarantine/`（保留原内容），并让 Git 拓扑版本递增。Bash 在工具结果里给出 `[host]` 警告；
    MCP 服务给出 `mcp_git_pointer_quarantined` 诊断。代价是从文件被创建到进程树结束之间有一个窗口：这段时间里，
    用户在宿主上自己运行的 Git 可能读到这个指针。对 MCP 服务来说，这个窗口就是服务运行的全部时间。
  - helper 自己再做一道检查：写根落在任一受保护对象内部（或与之相同）时拒绝启动（退出码 126，`error[policy]`）。
    只有两种例外：受保护树声明的例外目录（`CHILI_HOME` 的 `memory/`），以及与 Git 控制对象完全相同的精确授权
    （`origin: "grant"`），后者只打开这一个对象。
  - 隔离 user、pid、net、ipc 命名空间，`--die-with-parent`，丢弃全部 capability，
    设置 `no_new_privs`。
  - seccomp 禁止 ptrace、io_uring 和嵌套 user 命名空间。
- 网络：
  - 回环 connect 通过桥接实现。
  - listen 在宿主的 `127.0.0.1` 上绑定，只开放回环，所以 Linux 支持 `loopback listen`。
  - Unix socket 由 seccomp user-notify 代理代为连接，只放行批准的路径。
    路径长度达到 108 字节就无法授权。
  - UDP 不支持（`loopbackUdp` 为 `unsupported`，在出卡片前拒绝），局域网只能经出口代理。
  - seccomp user-notify 代理按调用线程所在的线程组取 socket，多线程客户端（例如 Bun 的 fetch）的 connect 也能用上授权。
- 进程树回收在探测中实测：后台子进程、改了进程组的子进程和 `setsid` 的子进程先在沙箱里确认存活，
  启动结束后在宿主上确认全部消失。
- `chili --chili-sandbox-probe` 输出 JSON 探测结果。探测失败时 Bash 停用，不回落到 Landlock。
  不可用的结果缓存 60 秒。
- 已知错误会给出修复提示。例如 Ubuntu 24.04 的 `kernel.apparmor_restrict_unprivileged_userns=1`
  会阻止非特权 user 命名空间，提示会给出 `/etc/apparmor.d/bwrap` profile 和
  `sudo apparmor_parser -r` 的步骤，并说明改 sysctl 是不太安全的替代办法。
  缺少 bubblewrap、容器的 seccomp 限制、WSL1 也有对应提示。WSL2 下会遮蔽 `/run/WSL`。
- 不少 devcontainer 和 CI runner 禁止创建 user 命名空间，在这些环境里前两档的 Bash 会停用。

**Windows。** 受限后端尚未启用：Host 在 Windows 上不创建后端，探测始终报告不可用。

- 前两档停用 Bash 和依赖 `rg`/Git helper 的工具，可以切换到完全访问。
- 完全访问下，Bash 只通过可信位置的 Git Bash 运行，不使用 WSL 的 `bash.exe`。
- 本地 MCP stdio 在 Windows 上任何档位都不可用。
- `native/windows-sandbox/` 已有 Git Bash 定位、WSL 启动拦截、Job Object 等部件，
  通过验收后才会启用。

## 已知限制与残余风险

**macOS（Seatbelt）**
- 单文件授权：运行期间外部进程新建一个文件替换已批准的对象，这个新对象仍能被写；从替换发生到
  监视器检测并终止进程树之间，也可能有少量写入落地（`packages/tools/src/sandbox/macos/grant-identity.ts` 的 `watchGrants`）。
- 会话回环：Seatbelt 的 `localhost` 也匹配本机自己的局域网地址，所以打开会话回环后，命令能连到
  绑定在本机网卡地址上的服务，Chili 自己的端口除外（`packages/tools/src/sandbox/macos/profile.ts` 的会话回环规则）。
- 进程回收：后代如果先用 SIGKILL 杀掉启动器和监视进程，再 `setsid` 脱离，就可能残留并继续运行或监听
  （`packages/tools/src/sandbox/macos/reaper.ts`）。

**所有平台**
- 控制端口：用户显式指定、在保留端口之外的控制或运行时端口（例如 `chili serve --port 8080`），
  在它启动之前已运行的会话回环命令仍可能连到。Chili 只给出警告，没有令牌保护
  （`packages/core/src/host-owned-ports.ts` 的 `outOfPoolPortWarning`、会话权限的 `sessionLoopback.warning`）。
- 公网与局域网授权只经 Chili 的出口代理生效，只认代理的客户端才能用；直接建立 socket 的程序仍然连不出去
  （`packages/host/src/egress-proxy/`、`packages/tools/src/execution-plan/assess.ts` 的 `unsupportedTarget`）。
- 第二道启用门在工作区所在的卷上探测（`<workspace>/.chili/` 下的私有目录）。`.chili` 指向另一卷时两卷都测：
  工作区卷改在工作区根下临时的 `.chili-sandbox-probe/` 里测，测完删除；两次结果取较弱的
  （`packages/tools/src/sandbox/gate.ts` 的 `sandboxProbeVolumes`）。
- 收紧未完成：杀不掉的旧进程树会一直保留原来的权限，这是根本性限制。Host 会把会话标记为
  `tighteningIncomplete`，每次重试都再杀一次、再切断一次代理转发；旧版本签发的许可已全部失效，
  按新版本启动的进程照常运行（`packages/host/src/permission-coordinator.ts` 的 `permissionModeChanged`）。
- Host 关闭时先回收进程树，确认结束或超时后才释放代理端口；超时的话，端口在跨进程注册表里一直登记，
  直到那些进程组结束（或下一次 Host 启动时清理）（`packages/core/src/host-owned-ports.ts` 的 `holdHostOwnedPorts`）。

**Linux（bwrap）**
- Git 指针和配置文件（`commondir`、`gitdir`、`config.worktree`、include 文件）不能预先占位，
  只能在进程树结束后隔离到 `<CHILI_HOME>/run/quarantine/`。从被创建到被隔离之间，用户在宿主上运行的 Git
  仍可能读到它；Host 崩溃或清理失败时会遗留（`packages/host/src/git-pointer-quarantine.ts`）。
- 本地 MCP stdio 服务同样在进程树结束后隔离（`mcp-control.ts` 的停止步骤），但服务通常长时间运行，
  这段窗口就是服务的整个生命周期。
- 隔离只看进程树结束时被监视的路径上有没有文件：同一时间用户或其他进程在这些路径新建的 Git 指针，
  也可能被误隔离（内容完整保留在隔离目录里，可以手动移回）。

**Windows**
- 本轮未验收。前两档 Bash 停用，提示可以切换到完全访问；本地 MCP stdio 不可用
  （`packages/host/src/session-permissions.ts` 的 `noSandboxBackendReason`）。

## 审查记录

执行器在 `tool.call_updated` 的 `metadata.review` 中记录 `{ decision, source, reason, permit }`。
`permit` 是可展示的许可摘要。

| `review.source` | 含义 |
| --- | --- |
| `policy` | Chili 规则直接决定，例如：沙箱内放行、完全访问放行、硬禁令、后端或委派拒绝、请求批准档未获批准、设置已变化 |
| `model` | 完整审批模型的决定 |
| `classifier` | 分类器快速通道放行（只会是 allow） |
| `user` | 人工批准或拒绝，以及误拒纠正后的一次性放行 |
| `extension` | 扩展模块追加的否决 |

被拒调用的 `tool.call_finished` 带有 `reviewDenialSource`，取值为 `model`、`hard_deny`、`policy`、
`extension`、`user` 或 `infrastructure`。客户端据此判断是否提供纠正按钮，只有 `model` 可以纠正。
进程事件中的 `leaseSummary` 记录后台进程的授权。

帮我批准档的越界调用（分类器关闭时记为 `skipReason: "disabled"`），以及开启分类器后的
其他调用，还会追加一条 `metadata: { reviewObservation: true, review }` 的观测记录。
它不改变审查结论，字段定义见 `packages/host/src/classifier/policy.ts`：

```ts
review.classifierEligible?: boolean;
review.classifier?: {
  purpose?: "classify";
  mode: "shadow" | "fast";
  outcome: "low" | "review" | "error" | "timeout" | "skipped";
  probability?: number; threshold: number; ruleVersion: string;
  latencyMs: number; inputTokens?: number; cachedTokens?: number; cacheWriteTokens?: number;
  costUsd?: number | "unknown";
  fastPathTaken: boolean;
  skipReason?: "disabled" | "request-approval" | "full-access" | "direct" | "hard_deny" | "unsupported"
    | "escalated_shell" | "prompt_mode" | "stale" | "auth_changed"
    | "no_key" | "input_too_large" | "incomplete_evidence" | "capacity" | "cancelled";
};
review.reviewer?: { decision: "allow" | "deny"; latencyMs: number; inputTokens?: number; outputTokens?: number; costUsd?: number | "unknown" };
```

已选中的快速通道评分如果在执行前失效，Host 再追加一条记录，写入失效原因，
并把 `fastPathTaken` 改为 `false`。

## 与模块化 Hook 的关系

宿主通过[模块化 Hook](../packages/host/hooks.md)装配审查能力。`chili.execution-review`
是必装的内置模块，同时提供 `prompt.collect`（档位说明和审查说明）和 `tools.review`。
扩展模块可以增加 `tools.review` 约束，但只能追加否决，不能替代内置审查，也不能修改审查后的参数。
提示词贡献、结果处理和生命周期观察都没有放行权限。审查请求用 `purpose: "review"` 标记，
不会自动写入公开运行事件、SSE 或会话历史。

旧审批事件和数据库记录保留，用于读取历史。恢复被中断的执行时，Host 会关闭孤立的待审批项，
要求新的调用重新经过执行链，不恢复旧的授权。

## 验证方式

验证由以下几部分组成：

- **单元与集成测试**：用可控的假审查模型覆盖档位、迁移、计划、许可、人工审批、记忆、纠错、
  熔断、分类器仲裁和 MCP 路由。
- **真实后端测试**：用真实临时文件、Git 仓库、本地端口和 socket 验证沙箱边界，
  包括 macOS Seatbelt 和 Linux bwrap 后端。
- **端到端**：`bun run smoke:permission-modes` 通过真实 Host 走完三档的主要路径，
  桌面 Electron E2E 实际点击审批卡片。
- **前后对照**：`scripts/permission-before-after.ts` 对比改造前后同一组任务的审批次数和耗时。

这些检查验证的是软件行为，不代表对审批模型判断能力的评测。

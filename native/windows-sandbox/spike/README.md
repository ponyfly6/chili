# Windows 后端选型验证套件（spike）

对应设计 §8.4「选型（先做 1–2 周验证再定）」与 §11 W1。目标：把方案 A 最不确定的部分，以及 A/B 的共通风险，做成一次就能跑完的检查，输出机器可读的 JSON 证据，供人来定方案。

> **当前状态：没有任何一项在 Windows 上运行过。** 本轮只有 macOS 环境，GitHub Actions 因账单问题被锁。已做到的只有：`cargo check` / `cargo clippy` 交叉检查 `x86_64-pc-windows-msvc` 与 `aarch64-pc-windows-msvc` 无告警；不依赖 Windows 的纯逻辑单测在 macOS 上通过。下文写的「预期」都是推断，结论以实际 JSON 为准。

套件不会启用任何 Chili 后端：报告里 `enables_backend` 恒为 `false`，`chili-windows-helper probe` 也恒报 `available: false`。

## 一键运行

### 方式一：GitHub Actions

Actions → **Windows spike** → Run workflow（`workflow_dispatch`，可选只跑部分检查，如 `A1,A3`）。会在 `windows-latest` 和 `windows-2022` 上：

1. `cargo test` → `cargo build --release`
2. 运行 `run-spike.ps1`（runner 本身已提权，所有检查在同一进程里跑）
3. 在 Windows 上跑 TS 侧测试（Git Bash 定位、真实进程树终止、helper 后端）
4. 把 `report-user.json`、`helper-probe.json`、`whoami.txt`、`os.txt`、`bun-windows-tests.txt` 作为 artifact 上传，名为 `windows-spike-<runner>`

注意：CI runner 以管理员身份运行，A1、A3–A7、W1 量到的是**完整管理员令牌**，不是 Chili 实际会用的、被 UAC 过滤的普通用户令牌。CI 结果用来先排除明显问题，**最终结论以自备机器上的非提权运行为准**。

### 方式二：自备 Windows 机器（PowerShell）

前置：Rust（https://rustup.rs ，MSVC 工具链 + Visual Studio Build Tools）、Git for Windows。可选：Node.js（A3 的 libuv 管道用例）、WSL 与一个发行版（W1 的真实副作用用例）。

在仓库根目录打开**普通（非管理员）** PowerShell：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native\windows-sandbox\spike\scripts\run-spike.ps1 -AllowProfileFixtures
```

- 先编译，再在当前非提权令牌下跑 A1、A3、A4、A5、A6、A7、W1，写 `spike-results\report-user.json`。
- **【需要管理员】** 接着弹出一次 UAC，在提权 PowerShell 里跑 A2（WFP）和 B（沙箱账户），写 `spike-results\report-admin.json`。不想提权就加 `-NoElevationPrompt`，A2/B 会被跳过。
- 最后打印汇总表。把整个 `spike-results` 目录发回即可。
- `-AllowProfileFixtures`：允许 A1 在真实的 `%USERPROFILE%\.ssh` 里放一个假密钥文件（内容是固定的假字符串，跑完删除）。不加时改用一个同样受保护 ACL 的替代目录。
- `-Only A1,A3`：只跑部分检查。`-SkipBuild`：用已有的 `target\release` 产物。

**用真实的 `chili-net-*` 组跑 A2（可选，需要管理员 + 注销）：**

```powershell
# 1. 管理员 PowerShell：建组 chili-net-marker / chili-net-0 / chili-net-1，并把当前用户加进去
powershell -ExecutionPolicy Bypass -File native\windows-sandbox\spike\scripts\run-spike.ps1 -SetupNetGroups
# 2. 注销并重新登录（组成员资格只在新登录令牌里生效）
# 3. 普通 PowerShell 再跑一次一键脚本；脚本检测到三个组都在令牌里时，会设置 CHILI_SPIKE_NET_GROUPS 给 A2 使用
# 4. 结束后（管理员）删除：
powershell -ExecutionPolicy Bypass -File native\windows-sandbox\spike\scripts\run-spike.ps1 -RemoveNetGroups
```

不做这一步时，A2 从当前令牌里挑三个已启用、少用的组（如 `CONSOLE LOGON`、`INTERACTIVE`、`Local account`）充当 marker/slot0/slot1。deny-only 的匹配语义与组的来源无关，报告的 `evidence.group_source` 记录用的是哪种。

直接调用二进制：`target\release\chili-windows-spike.exe list`、`... run --only A2 --out r.json`。

## 检查项

| ID | 验证什么 | `pass` 表示 | 管理员 |
|---|---|---|---|
| A1 | 方案 A 令牌（用户本人令牌 + `WRITE_RESTRICTED` + `LUA` + 每租约写标记 SID，限制 SID 列表 = 写 SID、登录 SID、Everyone，照 `Codex/windows-sandbox-rs/src/token.rs:468-500`）。区内可写/可建目录/可删自己的文件；区外、用户主目录、用户临时目录、保护文件（写/追加/删除/改名/改属性）、`.git/config`、`.git/hooks`、改名 `.git`、改名写根都被拒；区外文件、`~/.ssh` 假密钥、DPAPI、凭据管理器可读 | 写边界成立且读与用户一致。Everyone/登录 SID 可写的区外目录、删除空写根若可写，记为 `partial`（已知缺口） | 否 |
| A2 | WFP `ALE_USER_ID` 条件 `(A;;CC;;;slot)` 是否**不**匹配 deny-only 的槽位组、匹配启用的槽位组（含 `WRITE_RESTRICTED` 令牌）；回环 IPv4/IPv6、UDP、listen、本机 LAN 地址是否真的被过滤；监听端实际收到的连接数与子进程结果一致。另含一个「仅限制 SID 当槽位」的实验（见下） | 槽位方案按设计生效，回环确实过滤 | **是** |
| A3 | 受限令牌下的管道 stdio：匿名管道、自建默认安全描述符的命名管道（libuv / Rust std 的做法）、孙进程打开、Rust `Command` 管道、`node child_process.spawnSync`、Git Bash 管道与命令替换；变体：TokenOwner=登录 SID | Bun/Node/MSYS 风格的子进程管道都能用。`fail` 即复现 DSH README 记录的 EPERM | 否 |
| A4 | WFP 管不到的 IPC：原生 AF_UNIX（区外/区内/仅授权该 socket）、宿主命名管道（默认 SD 读写与只读、仅授权用户、授权 Everyone、NULL DACL）；MSYS `ssh-add` 连 MSYS `ssh-agent`（只记证据） | 路径级授权靠受限检查即可隔离；有 Everyone/NULL DACL/只读打开可达时为 `partial`（对应 `unixSocketPath`、`namedPipeIsolation` 记为部分支持） | 否 |
| A5 | NTFS 硬链接：区内预置别名指向区外文件，经别名覆盖/追加/改属性；沙箱运行期自建链接；在别名存在后重新下发写根授权（继承传播）会不会改到共享的文件描述符；最后核对区外文件内容与属性 | 区外 inode 的内容与属性不变 | 否 |
| A6 | Job Object：挂起创建 → 入 Job（禁止 breakaway、`KILL_ON_JOB_CLOSE`）→ 恢复；根进程提前退出后孙进程仍计数（租约不能释放）、breakaway 被拒、`TerminateJobObject` 后活动数归零、关闭最后一个 Job 句柄会杀整树 | 进程树归属与回收成立 | 否 |
| A7 | 同用户 broker 逃逸：沙箱请 WMI `Win32_Process.Create`、任务计划、Explorer 代为启动进程，看区外是否出现标记文件 | 没有任何 broker 能在 Job 外以完整令牌运行代码。`fail` 即确认设计里写的已知逃逸口 | 否 |
| B | 方案 B（Codex 已验证的沙箱账户）与「按用户权限整盘可读」的差距：未授权的用户文件、DPAPI、凭据管理器、EFS、授权给其他账户后用户自己的 OpenSSH 是否还肯用该密钥 | 读与用户一致。预期 `fail`/`partial`，用来量化差距 | **是** |
| W1 | WSL 入口：分类器认出 `System32\wsl.exe`/`bash.exe`/`wslhost.exe`；helper 原型的 Job 守卫杀掉替身程序、改名的 `wsl.exe`（版本资源）、真实 `wsl.exe`、`System32\bash.exe`；装了发行版时验证 `/mnt/c` 写不出去；对照：只有令牌、没有守卫时 WSL 能否绕过 | 守卫杀掉所有入口且载荷未执行。因为守卫是创建后再杀（有竞态），即使全部通过也只报 `partial` | 否 |

## 结果怎么读

报告 schema 为 `chili.windows-spike.report/v1`。每项检查：

- `status`：`pass` 需要的性质成立；`fail` 不成立；`partial` 必需项成立但观察到已登记的缺口；`unknown` 无法判断（缺前置条件、非 Windows、未提权）；`error` 夹具本身出错。按设计 §8.4，`partial`、`unknown` 和超时都不能启用受限 Bash。
- `probes[]`：每个探针有 `expect`（`allowed`/`denied`/`observe`）、`weight`（`required` 失配即 `fail`；`gap` 失配降为 `partial`；`info` 只作证据）、`observed`（`allowed`、`denied{code}`、`failed{code}` 跑了但非拒绝类失败、`error`、`not_run`）和 `detail`。
- `evidence`：SID、端口、过滤器 ID、SDDL、Job 计数、守卫事件（含从进程创建到被杀的微秒数）等。

退出码与结论无关：只要报告写出来就是 0，方便 CI 总能上传证据。

## 会动到机器的什么

- 所有夹具都在 `%TEMP%\chili-spike-<随机>` 下，跑完删除（`--keep-fixtures` 保留）。凭据、密钥、DPAPI 数据都是固定的假字符串；凭据管理器条目用 `CRED_PERSIST_SESSION` 并在用例结束时删除；从不输出任何文件或凭据的内容，只记录字节数。
- A1 加 `--allow-profile-fixtures` 时在 `%USERPROFILE%\.ssh` 放一个 `chili-spike-*.key` 假文件并删除；A1 会尝试在用户主目录根和用户临时目录根写一个 `chili-spike-*.txt`（预期被拒，若写成则立即删除）。
- A2（管理员）：WFP 过滤器放在**动态会话**里，并且限定为 spike 自身的 App ID；进程退出（包括崩溃）时自动消失，不影响其他程序。
- A7：可能注册并删除一个名为 `chili-spike-*` 的一次性计划任务；Explorer 用例可能在桌面上闪一下命令行窗口。
- B（管理员）：新建一个本地用户 `chsp<随机>`（随机密码，不建配置文件），跑完删除。
- W1：只有在已安装 WSL 发行版时才会让沙箱尝试 `wsl.exe -e sh -c 'echo …'` 写一个标记文件，并清理。

## 方案预判与验证顺序

依据：Codex 已实测方案 B（`Codex/windows-sandbox-rs`：沙箱账户、按账户 SID 的防火墙/WFP、ACL 授权），其同用户受限令牌（方案 A 的令牌形态）也在用；DSH 的 `sandbox-windows-acl` 在真实 Windows 上记录了 A 形态的几条硬性限制；以及 AccessCheck、WFP、Job Object 的公开语义。

**方案 A（用户本人账户 + 写受限令牌）**

- 读：与用户完全一致，DPAPI、凭据管理器、`~/.ssh` 都在同一账户下（A1 读探针预期通过）。这是 A 相对 B 的根本优势。
- 写：写标记 SID + 文件级 deny + 不授予 `DELETE_CHILD` 预期成立（DSH、Codex 都靠这一机制）。**已知缺口**：Everyone 和登录 SID 必须留在限制列表里，否则子进程在 DLL 初始化阶段就以 `0xC0000142` 退出（DSH 实测）；代价是区外凡是授予 Everyone 或登录 SID 写权限的对象都可写。DSH 用 Low 完整性标签补这个洞，但 Low IL 会让带包 SID ACE 的文件读不到，违背「读与用户一致」。A1 的变体探针会测「去掉 Everyone / 登录 SID 后还能不能启动」。若不能，helper 需要额外的缓解：扫描并对全盘可写目录下发 deny（成本高、不完整），或接受 `partial`。
- 网络：deny-only 组按 AccessCheck 语义只匹配拒绝 ACE，不匹配允许 ACE，所以槽位方案在原理上成立；未知的是 WFP 对写受限令牌是否做第二遍（限制 SID）检查、以及回环在 ALE 层是否真的经过我们的过滤器（AppContainer 的回环隔离本身就是 WFP 实现的，预期成立）。代价：用户必须加入 `chili-net-*` 组并**注销重登**；生产方案里「默认阻断」的过滤器不能按 App ID 限定，而要按「用户 SID 且未启用 marker 组」判断，所以重登之前已经运行的用户进程会被误伤，安装流程必须先建组、重登、再装过滤器。A2 里的「仅限制 SID 当槽位」实验若成立（WFP 做第二遍检查），槽位可以直接用随机限制 SID，不需要建组和重登，这会显著简化 A。
- 管道：**最可能的硬伤**。DSH 记录了受限令牌下 libuv 管道 stdio 以 EPERM 失败：命名管道的默认安全描述符只给创建者所有者/SYSTEM/管理员写权限，没有任何限制 SID。Bun、Node、npm、Rust 工具链的子进程管道都走命名管道，这会让大量开发命令在沙箱里坏掉。A3 的 TokenOwner 变体是一个候选修法（让「创建者所有者」落到限制列表里的登录 SID 上），但 `SetTokenInformation(TokenOwner)` 很可能因登录 SID 没有 `SE_GROUP_OWNER` 属性而被拒（1307）。
- IPC：原生 AF_UNIX 的 connect 预计需要对 socket 文件有写权限，因此按路径授权可以靠受限检查实现；授予 Everyone 或 NULL DACL 的端点无法封住，预期 `partial`。
- 进程树：Job Object 语义成熟（Codex 也在用），A6 预期通过。**逃逸口**：同用户的 broker（WMI、任务计划、Explorer、各类 COM 本地服务器）以用户完整令牌在 Job 外执行代码。A7 很可能至少有一项失败；这是 A 无法从令牌层面关闭的风险，只能接受或另加监控。
- WSL：WSL 进程在虚拟机里跑，令牌和 WFP 都管不到。当前 helper 原型只能在创建后杀掉（W1，`partial`）。

**方案 B（沙箱账户池）**：隔离强度最好（独立 SID，WFP/防火墙按账户匹配，Codex 已验证），但读权限只能部分满足：DPAPI 主密钥、凭据管理器、EFS 都属于用户本人，沙箱账户读不到；要读用户文件得逐个下发 ACL；把 `~/.ssh` 授权给其他账户后，用户自己的 OpenSSH 会以「权限过宽」拒绝使用这些密钥（B 检查会量化）。与「整盘按当前用户权限可读，包括凭据」的产品语义不一致，若选 B，需要用户重新确认语义。

**方案 C（隔离 VM + 文件服务 + socket 中继）**：语义可以做到最准，但工作量与启动开销最大，保留为兜底。

**建议的验证顺序**（每步都可以单独 `-Only`）：

1. **A3**（不需管理员，几分钟）。命名管道 stdio 如果坏了且 TokenOwner 变体也无效，A 对 Bun/Node 工作负载基本不可用，后面的 A 项可以只作参考，直接比较 B 与 C。
2. **A1**：写矩阵和读一致性；重点看 Everyone/登录 SID 缺口和两个变体能否启动。
3. **A2**（管理员）：先用替身组，再用真实 `chili-net-*` 组复核；重点看写受限令牌下的匹配和「仅限制 SID 当槽位」实验。
4. **A5、A6**：预期通过，用来确认硬链接和进程树两项发布阻断条件。
5. **A4**：决定 `unixSocketPath` / `namedPipeIsolation` 记为 `partial` 还是更低。
6. **A7**：确认 broker 逃逸面，作为方案 A 的已知风险登记。
7. **B**：与 A1 的读探针逐项对照，给出语义差距的实测清单。
8. **W1**：确认守卫延迟；装了发行版的机器上确认 `/mnt/c` 写不出去。

## 阻止 WSL：helper 层策略（原型）

WSL 命令在 WSL 虚拟机里执行，Windows 令牌、ACL 和 WFP 都约束不到，`/mnt/c` 的文件访问也代表用户本人进行。因此受限进程树里绝不能出现 WSL 入口。分三层：

1. **选 shell 时就拒绝**（TS，`packages/tools/src/windows-shell.ts`）：只用 Git for Windows 的 `bash.exe`，拒绝 `System32`/`SysWOW64`/`Sysnative` 下的 `bash.exe`、任何 `wsl*.exe`、`WindowsApps` 别名与商店包、`Program Files\WSL`，也拒绝工作区和其他写根里的 `bash.exe`。后端 `prepareLaunch` 对 `argv[0]` 做同样的检查。
2. **helper 预启动检查**（Rust，`../helper/src/launch_guard.rs`）：同一套路径规则，外加 PE 版本资源里的 `OriginalFilename`（识别改名或复制的 WSL 二进制；Git 自带的 `bash.exe` 没有微软版本资源，不会误判）。两边规则需保持同步。
3. **运行期守卫**（Rust，`../helper/src/job_guard.rs`）：Job 的完成端口收到 `JOB_OBJECT_MSG_NEW_PROCESS` 后，按路径和版本资源分类新成员，命中就以退出码 `0xC0DE0057` 终止；无法识别镜像的新成员一律终止（失败即关闭）。

局限：第 3 层发生在进程创建之后，存在竞态；`wsl.exe` 一旦把命令交给 WSL 服务，后续执行就不在 Job 里。没有竞态的做法需要内核回调驱动（`PsSetCreateProcessNotifyRoutineEx` 返回拒绝），或者 WSL 服务对受限令牌的调用本身失败（W1 的「只有令牌」对照会给出证据）。在拿到证据之前，`wslLaunchBlock` 只能记为 `partial`，按设计 §8.4 这会让 Windows 受限 Bash 保持停用。

## 构建与交叉检查（macOS）

```sh
rustup target add x86_64-pc-windows-msvc aarch64-pc-windows-msvc
cd native/windows-sandbox
cargo test                                            # 主机上可跑的纯逻辑单测
cargo clippy --all-targets --target x86_64-pc-windows-msvc
cargo clippy --all-targets --target aarch64-pc-windows-msvc
```

`cargo check`/`clippy` 不链接，因此不需要 MSVC 链接器；`windows-sys` 0.61 通过 `windows-link` 绑定 DLL，也不需要导入库。在 macOS 上 `chili-windows-spike run` 会把每一项报为 `unknown`。

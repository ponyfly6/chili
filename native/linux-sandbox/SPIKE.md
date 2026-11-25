# Linux 后端第一步实测记录（四件最不确定的事）

2026-11-25。脚本都在 `spike/`，可在任意装了 bwrap 的 Linux 上复跑：
`bash spike/spike1_bwrap.sh`、`bash spike/spike1b_placeholder_race.sh`、`bash spike/spike3_bridge.sh`、`bash spike/spike4_notify.sh`（需要 gcc、python3）。

## 测试环境（如实记录）

- **OrbStack machine `chili-linux`（主环境）**：`orbctl create ubuntu:noble chili-linux` 前两次在 `fetching image index` 停约 20 分钟后报 `context deadline exceeded`（宿主系统代理到 `images.orbstack.dev` 的 TLS 握手超时；没有改宿主或 OrbStack 的代理设置），第三次成功。apt 换清华镜像后装 `bubblewrap build-essential git iproute2`，rustup 用清华镜像。
  - Ubuntu 24.04.5 LTS，内核 `7.2.12-orbstack-00394-gbecdd6130068`（aarch64，clang 构建），bubblewrap 0.9.0，用户 uid 501（非 root）。
  - LSM：`capability,landlock,yama,bpf`——**没有 AppArmor**，所以不存在 `kernel.apparmor_restrict_unprivileged_userns`；`kernel.yama.ptrace_scope=1`（与 Ubuntu 默认一致）；`user.max_user_namespaces=64281`；`seccomp/actions_avail` 含 `user_notif`。
  - 下面四项 spike 全部在这台机器上跑过（输出与容器里一致，下文摘录的就是机器上的结果）；`ptrace_scope=1` 下监督进程读 `/proc/<pid>/mem`、`pidfd_getfd` 都可用（监督进程是沙箱进程的祖先）。
  - 每棵树一个 cgroup：在 `systemd-run --user --scope -p Delegate=yes` 里运行时，helper 建出 `…/run-xxx.scope/chili-sandbox-<pid>`，运行中 `cgroup.procs` 有 5 个进程（bwrap、内层 PID 1、bash、两个 sleep），退出后目录被删除；`orbctl run` 直接运行时 cgroup 是 `0::/.lxc`、未委派，helper 自动跳过。
- **机器建好之前**先在同一 OrbStack 内核上的 Ubuntu 24.04.3 容器里做了同样的实测（`--security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined`，uid 1000，`ptrace_scope=0`），结果相同。
- **Ubuntu 原生内核上的 AppArmor userns 限制未实测**（OrbStack 内核没有 AppArmor），**需在 CI/真机复测**；CI 草稿 `.github/workflows/linux-sandbox.yml` 先按原样探测（必须给出 AppArmor 修复提示），再装 bwrap 的 AppArmor profile 跑全套。
- 另外两个容器用来取“降级”证据：
  - 默认 Docker 安全配置（seccomp 默认档）：`bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.`，exit 1 → TS 探测给出 `userns_denied` + 容器修复提示，`available: false`。
  - 只放开 seccomp/AppArmor、保留 `/proc` 遮蔽：`bwrap: Can't mount proc on /newroot/proc: Operation not permitted`；探测自动改用 `--no-proc` 后 `available: true, procMounted: false`（对应 `Codex/linux-sandbox/src/linux_run_main.rs:505-515` 的退化）。这里还发现 `bwrap --disable-userns` 依赖新 `/proc`（`cannot open /proc/sys/user/max_user_namespaces: Read-only file system`），所以无 `/proc` 时不传它，改由 seccomp 拒绝 `unshare/clone(CLONE_NEWUSER)`、`clone3 → ENOSYS`。

## 1. bwrap 基本形态 + 受保护对象 + 祖先目录 EBUSY

命令（`spike/spike1_bwrap.sh`）：
```
bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /dev/shm \
  --unshare-user --unshare-pid --unshare-net --die-with-parent --new-session --cap-drop ALL \
  --bind $PRIV /tmp  --tmpfs /run <逐项 --ro-bind-try/--symlink 宿主 /run 条目> \
  --dir /run/chili --ro-bind /tmp /run/chili/host-tmp --remount-ro /run \
  --bind $WS $WS  --bind $WS/.git $WS/.git \
  --ro-bind $WS/.git/config $WS/.git/config  --ro-bind $WS/.git/hooks $WS/.git/hooks \
  --ro-bind /dev/null $WS/.chili  --perms 555 --tmpfs $WS/.agents --remount-ro $WS/.agents
```
输出要点（沙箱内）：
| 操作 | 结果 |
|---|---|
| 写工作区、写 `.git/objects` | rc=0 |
| 读区外假凭据 | rc=0 |
| 写区外 | `Read-only file system` |
| 覆盖 `.git/config` | `Read-only file system` |
| `mv -f config.tmp .git/config`（原子替换）/ `rm .git/config` | `Device or resource busy` |
| `.git/hooks` 里新建 hook | `Read-only file system` |
| **`mv .git x`** / `os.rename('.git','y')` | **`Device or resource busy`（EBUSY）** |
| `mv .git/hooks …` | EBUSY |
| 不存在的 `.chili`（`/dev/null` 占位）：`mkdir` / 其下建文件 / `rm` / `mv` / 写入 | `File exists` / `Directory nonexistent` / EBUSY / EBUSY / `Permission denied`（nodev） |
| 不存在的 `.agents`（只读空 tmpfs 占位）：其下建文件 / `rmdir` | EROFS / EBUSY |
| 私有 `/tmp` 写；宿主 `/tmp` 在 `/run/chili/host-tmp` 可读、不可写；`/run` 不可写；`/dev/shm` 私有可写 | 全部符合 |

**结论：可行。** 祖先目录 bind 到自身成为挂载点后，`rename`/`rmdir` 返回 EBUSY；`/dev/null` 或只读 tmpfs 占位能阻止创建。宿主 `/run` 是 root 所有，不能直接 `--dir /run/chili`，所以把 `/run` 重建为只读 tmpfs 再逐项绑回（WSL2 下顺手不绑 `/run/WSL`）。

两个新发现（都已在 helper 里处理）：
1. **占位会留在宿主上**：退出后宿主多出空文件 `.chili`、空目录 `.agents`（bwrap 在可写 bind 里创建挂载点）。必须清理。
2. **宿主侧删除占位会悄悄解除另一个运行中沙箱的保护**（`spike1b_placeholder_race.sh`）：沙箱 A 运行中，宿主 `rm .chili` 成功，A 里随后 `mkdir .chili SUCCEEDED (protection lost)`，A 的 mountinfo 里该挂载数为 0（Linux ≥3.18 对“其他命名空间里的挂载点”做 lazy detach）。同理，宿主上对 `.git/config` 的原子替换也会让沙箱里的只读覆盖消失。处理：
   - 占位按路径用 `flock` 计数：运行期持共享锁，结束时只有拿到独占锁才删除（`src/placeholders.rs`）。
   - **挂载看门狗**：外层轮询 `/proc/<沙箱 pid 1>/mountinfo`（POLLPRI + 1s 兜底），任何受保护挂载点消失就 SIGKILL 整棵树，stderr 报 `error[protection_lost]`（`src/outer.rs`，测试“a protected placeholder removed on the host mid-run fails closed”）。

## 2. 硬链接

同一脚本的沙箱内部分：
| 操作 | 结果 |
|---|---|
| `ln 区外文件 工作区/alias` | `Invalid cross-device link`（EXDEV） |
| `linkat('/proc/self/fd/N', 工作区, AT_SYMLINK_FOLLOW)` | EXDEV |
| `ln 工作区文件 .git/objects/…`（两个嵌套 bind 之间） | EXDEV（`mv` 会退化为复制，属正常） |
| 同一挂载内 `ln` | rc=0 |
| 启动前就存在的别名（`ws/prelinked` ↔ `outside/linked-outside`，nlink=2）：沙箱里写 `ws/prelinked` | **rc=0，宿主 `outside/linked-outside` 变成 `MODIFIED`** |

**结论：** 运行期新建跨挂载硬链接确实被 EXDEV 天然阻止；**已有别名必须启动前扫描**。helper 在启动时扫描所有写根（含私有 tmp），nlink 大于“写根内找到的链接数”的文件逐个 `--ro-bind`；指向受保护对象的链接不算“区内”；`node_modules` 下的别名按整个最上层 `node_modules` 只读（pnpm/Linux 上 Bun 的硬链接安装）；超过 4096 个挂载或 200 万目录项时拒绝启动（`src/prescan.rs`）。

## 3. 回环端口桥接（netns）

`spike/bridge_spike.py`（Python 原型）：内层在 netns 里绑定 `127.0.0.1:P`、`[::1]:P`，用 SCM_RIGHTS 把**监听 socket**交给外层后关闭自己的副本；外层在宿主 netns 里 accept 并连宿主 `127.0.0.1:P`（同 `Codex/linux-sandbox/src/proxy_routing.rs` 的做法）。反向入口：外层监听宿主 `127.0.0.1:L`，每来一个连接就向内层要一个“在 netns 里创建的” TCP socket，由外层自己 `connect(127.0.0.1:L)`（socket 的路由属于其创建时的 netns）。

输出要点：
```
connect 127.0.0.1:43100 #0..#2: ok host-v4-43100     ← 多次
connect [::1]:43100:            ok host-v6-43100
child connect 127.0.0.1:43100:  ok host-v4-43100     ← 子进程
connect 127.0.0.1:43101:        ConnectionRefusedError ← P+1 不通（宿主上 43101 有服务）
connect 10.0.0.1:80:            Network is unreachable
host -> 127.0.0.1:43200 #1/#2:  hello-from-sandbox   ← 反向入口
host -> 127.0.0.1:43200 after sandbox exit: Connection refused
```
**结论：可行，包括 listen 的反向入口。** 不需要切回宿主 netns。Rust 版（`src/bridge.rs`）用同一机制，egress 代理端口也走它。

## 4. seccomp user-notify 按路径放行 Unix socket

`spike/notify_spike.c`：内层（bwrap 内、exec 之前）装过滤器，`connect` → `SECCOMP_RET_USER_NOTIF`，`socket` 只许 `AF_UNIX`，拒绝 bind/listen/accept/sendto/ptrace/io_uring；用 `SECCOMP_FILTER_FLAG_NEW_LISTENER` 拿到 listener，经继承的 fd 3（SCM_RIGHTS）交给外层后 exec。外层：`NOTIF_RECV` → 读 `/proc/<pid>/mem` 取 sockaddr → `NOTIF_ID_VALID` 确认 pid 未被复用 → 只对批准路径由外层自己连接 → `NOTIF_SEND`。比较了两种“交回”方式：

| | in-place（`pidfd_getfd` 取调用者 socket 的副本，外层在**同一个打开文件**上 `connect`） | ADDFD（外层新建 socket 连接后 `SECCOMP_IOCTL_NOTIF_ADDFD` + `SETFD` 替换调用者 fd） |
|---|---|---|
| 批准路径 ×2、子进程 | ok allowed-server | ok allowed-server |
| 其他路径、`../` 别名（原型按字符串比较）、抽象 socket | errno=13 EACCES | 同左 |
| `socket(AF_INET/AF_INET6/AF_VSOCK)` | EPERM | EPERM |
| **先 epoll 注册再 connect 的非阻塞客户端** | `O_NONBLOCK=1 epoll_wait=1` 正常 | **`O_NONBLOCK=0 epoll_wait=0`：事件永远不来、非阻塞标志丢失** |
| 内核要求 | user_notif 5.0、`pidfd_getfd` 5.6、`openat2` 5.6 | ADDFD 5.9（`SEND` 标志 5.14） |

另一个重要发现：**无 `connect()` 的数据报旁路**。Codex Restricted 模式（`connect` 返回 EPERM，但放行 `sendmsg`）下，`socket(AF_UNIX, SOCK_DGRAM)` + 带 `msg_name` 的 `sendmsg()` 直接把数据送进宿主的数据报 socket：`dgram-send: sendmsg=18 delivered` / `[host dgram server] RECEIVED b'dgram-from-sandbox'`（三种模式都复现）。socketpair 的 DGRAM 端同样可以带地址发送（同一内核上：`a,b = socketpair(AF_UNIX, SOCK_DGRAM); a.sendto(b'via-socketpair', '/tmp/dg-test.sock')` → 服务端收到 `b'via-socketpair'`）。

**结论：可行，选 in-place。**
- 用 ADDFD 替换 fd 会让 Go、libuv 这类“先注册 epoll 再 connect”的客户端挂死，所以 helper 用 `pidfd_getfd` + 在调用者自己的 socket 上 `connect`，非阻塞语义（EINPROGRESS）、socket 选项、epoll 注册都保留。设计里“由监督进程代替沙箱执行 connect”不变，只是不再“注入新 fd”。
- **永不使用 `SECCOMP_USER_NOTIF_FLAG_CONTINUE`**：内核会重新读取调用者可改的 sockaddr，另一个线程可以在检查后把地址换成任意路径。所以 TCP 的 `connect`（到桥接端口）也由外层 in-place 完成，地址由外层按策略重新构造。
- TOCTOU：读内存后、`pidfd_open` 后各做一次 `NOTIF_ID_VALID`；外层连接的永远是**批准的宿主路径**，不是调用者给的字符串。路径匹配两种方式：与批准路径逐字相同（宿主 `/tmp` 在沙箱里是私有的，`$SSH_AUTH_SOCK=/tmp/ssh-…` 只能这样匹配），或在调用者自己的挂载视图里用 `openat2(/proc/<pid>/root, RESOLVE_IN_ROOT)` 解析后与批准 socket 的 (dev, ino) 相同（覆盖 `../`、相对路径、符号链接、`/run/chili/host-tmp/...`）。
- 与 Codex Restricted 的组合（`src/seccomp.rs`）：
  - 无网络授权：沿用 Restricted（connect/bind/listen/accept → EPERM，`socket` 只许 AF_UNIX），**另外拒绝 `AF_UNIX`+`SOCK_DGRAM` 的 `socket()` 和 `socketpair()`**，堵上上面的旁路；不必再拒绝 `sendto`（glibc 的 `send()` 在 aarch64/x86_64 上就是 `sendto`，Codex 拒绝它会误伤 socketpair 通信）。
  - 有任何授权：`connect` → USER_NOTIF；只有 listen 授权时 `bind` → USER_NOTIF、`listen/accept` 放行；有回环/出口授权时才放行 `AF_INET/AF_INET6` 的 `SOCK_STREAM`。
  - 始终拒绝 `ptrace`、`process_vm_readv/writev`、`io_uring_*`、`pidfd_getfd`、`request_key`；x86_64 拒绝整个 x32 ABI；架构不符直接 kill。
- 开销（Rust 版实测，容器内）：Unix connect 6.7 µs → 47 µs，TCP connect 15 µs → 60 µs（每个通知一个短线程）。

## 对设计的影响（无产品行为变化）

- §4.2 “Linux 上跨挂载点的 `link()` 会返回 EXDEV” ✅；启动前扫描在 Linux 也是必需的 ✅。
- §8.3 “受保护对象的祖先目录做成挂载点 → EBUSY” ✅；补充：宿主侧改动保护对象会解除挂载，需看门狗 fail-closed。
- §8.3 “seccomp user-notify 代理” ✅；实现细节由“注入 fd”改为“在调用者 socket 上就地 connect”，并补上 DGRAM 旁路。
- Ubuntu 原生内核（AppArmor `kernel.apparmor_restrict_unprivileged_userns=1`）的行为**未实测**，见 CI 草稿；`ptrace_scope=1` 已在 OrbStack machine 上验证。

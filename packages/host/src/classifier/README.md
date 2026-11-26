# Host 风险分类器接入

入口为 `./classifier/index.js`。本模块供 `chili.execution-review` 的 Host 执行门调用。完整审批、沙箱准备、执行锁和扩展否决的生命周期由执行门持有。

## 启动和路由（§9.1、§9.5）

1. Host 创建时解析一次密钥。先读进程环境中的 `OPENAI_API_KEY`，再读 Host 个人配置目录 `<CHILI_HOME>/.env.local`。源码开发模式最后尝试由 `import.meta` 定位的 Chili 源码根目录。发布 CLI 和桌面 sidecar 编译时关闭 Bun 的 dotenv 自动加载。桌面源码 sidecar 也禁用工作区 dotenv。从其他目录手动启动源码 CLI 时，使用 `bun --no-env-file /path/to/chili/apps/cli/src/index.ts`，以免 Bun 在进入 Host 之前加载该目录的环境。
2. 从根会话设置快照调用 `readClassifierSettings(snapshot)`。缺省值为 `{ enabled: false, fastPath: false, threshold: 0.99 }`。开启后，`fastPath` 选择影子或快速模式。
3. 先按执行计划处理硬禁令、后端能力、直接执行、人工审批、策略和记忆命中。剩下的完整模型审批才进入仲裁。用真实计划填充 `EligibilityInput`，包括 MCP 的有效审批模式及 Shell 的沙箱参数。仲裁器会再次调用 `classifierEligibility`。禁用、升级 Shell、MCP prompt 只执行传入的完整审批。将人工或直接执行等其他路由传给仲裁器属于接线错误。
4. 密钥句柄只传给证据构造器和 Decisions 客户端。保留进程工具、MCP stdio 的环境白名单。Host 不向工具 env、模型设置、SDK、renderer、日志和事件载荷传递启动环境、认证头或证据对象。模型请求用途在集成层标注为 `classify`，对外记录仅使用下述元数据。

## Store 适配与评分（§9.2、§9.3）

- 每个根会话共用一个 `RootCallSequence`。所有直接、嵌套和子 Agent 调用在路由之前同步取 `next()`。根会话所有者从 SQLite 原子预留 256 个序号。恢复会话时从上一次预留区间之后开始。释放根会话时回收状态。
- 为当前根会话、委派链、审查说明快照创建 `new ClassifierEvidence(rootId, reviewInstructions, maxBytes, credential, lineageId)`。规则文本改动同步更新 `RULE_VERSION`。缓存键包含根、委派链、规则、原文和分区的摘要。用实际 `cachedTokens` 衡量命中率，短前缀可能达不到 1024 tokens。
- Store 适配器沿当前委派链，按持久化的 `events.seq` 升序投影已提交事件。每个相关序号产生一个完整的 `EvidenceEvent`；一条事件内有多个部分时保留为有序 JSON 数组。消息、part 事件传入其持久 ID。以 `journal.cursor` 的序号及消息/part ID 增量调用 `append`；允许重放游标处同一条不可变记录。乱序、内容冲突或投影迭代异常会令该实例回落，可从可信 store 重建。
- 核对人类输入队列来源。真实人类任务和问答分别标为 `human_user`、`human_answer`。问答同时包含原问题。子 Agent 的 user-role 指令标为 `delegation`，内容含上级、目标、范围及来源。模型动作、工具结果、仓库内容分别标 `assistant`、`tool`、`repository`，结束的审批标 `approval`。历史审批和委派记录均只证明当时发生的事实。
- `prepare({ toolName, parameters, permissionDelta }, coverage)` 的参数来自 Host 已准备动作，保留完整命令、数据、目的地和实际新增权限。其末条只描述当前提案，历史条目只从持久事件追加。读取不全、参数缺失、必需图像或引用内容不可用时传 `{ complete: false }`。设置/说明或委派链改变时新建实例。游标、存储投影和版本应取自同一一致性快照。
- 默认预算为 200,000 个序列化输入字节。超预算时，保留最新人类指令、最新回答的全部部分、可容纳的最近条目和完整当前动作，并换分区记录遗漏序号。仅在 Host 能确定**本次判断所需全部证据**位于某序号及以后时，传入 `sufficientFromSeq`。适配器须考虑仍生效的旧限制及委派权限。未提供该证明时，有遗漏的快照自动回落；单条完整动作或必需人类证据放不下也会回落。
- 发送前捕获 `ScoreBinding`。用根 ID、唯一调用标识及完整准备计划的稳定摘要形成 `actionKey`（含参数、目标、增量与执行身份）。`reviewEvidenceVersion` 覆盖最新人类指令、回答和待处理的输入更改。设置、委派、授权各有独立版本；版本应使用不可逆标识。新授权状态即使与早先的内容看似相同也须推进版本。

## 执行门仲裁与记录（§6.3、§9.4）

以下片段中的 `readLiveReviewState`、`runFullReviewer` 和持久化队列由 Host 适配。

```ts
const winner = await reviewWithClassifier({
  eligibility,
  mode: settings.fastPath ? "fast" : "shadow",
  threshold: settings.threshold,
  parentSignal: callSignal,
  fullReview: runFullReviewer,
  classify: signal => classifyDecision({ credential, evidence, binding, signal }),
  revalidate: readLiveReviewState,
  record: patch => enqueueReviewPatch(sessionId, callId, patch),
});
```

- 两个生产者只返回结果。完整审批生产者先完成自身的有效性校验，在失败时抛原有完整审批错误。计数、许可发布及执行由调用方根据唯一 `winner` 结算。只有 `breaker === "full_review"` 的有效模型决定进入拒绝熔断计数。仲裁返回的完整审批基础设施错误进入原有失败 guard。父取消沿原取消路径处理。低风险胜出返回 `source: "classifier", breaker: "ignore"`，被取消的另一分支不会再次向调用方报告失败。
- 分类器完成审批时仲裁器调用 `revalidateScore`。取得执行锁后以及实际启动前，都调用 `revalidateScore(winner.binding, freshLiveState)`。返回 `stale` 或 `auth_changed` 时撤销分类许可，按最新计划重新路由；仍需完整模型审批时只运行完整审批。检查与启动之间保留执行门的原子授权屏障。状态读取失败同样无法使用评分。扩展否决照常执行。
- **settings revision 变化让评分过期时，计划作废，需要重新准备。** 执行计划在准备阶段绑定权限档位、根会话 revision 和全局 revision（§2.2 第 5 步）。评分因证据、授权、委派等版本变化过期时，按上一条回落为完整审批；如果过期的原因是 settings revision 变了，执行门会因计划绑定的版本不再成立，直接拒绝这次调用（「Permission settings changed after this call was prepared; prepare and request it again.」），不会在新设置下补做一次完整审批。模型需要按新设置重新发起调用。这是有意的行为，与熔断计数无关：这次拒绝来自策略，不计入模型拒绝熔断。
- 传入真实父调用的取消信号。影子工具返回后，单次分类仍受父取消、6 秒期限和 Host 进程内最多 16 个在途分类的限制。快速模式完整审批先落定时取消分类。传输单次 POST，禁重定向，无重试，响应体限制为 16 KiB。HTTP 错误仅提供类别和状态码。
- Host 按 `(sessionId, callId)` 排队追加 `tool.call_updated.payload.metadata.review`，关闭时排空写入队列。工具结束后补记的评分保留已有工具状态。`classifierEligible` 让报告能统计仍无结果的合格调用。若已选中的评分在执行前失效，Host 追加失效原因并将 `fastPathTaken` 改为 `false`。报告和 SDK 按事件顺序合并这些字段。观测记录的字段由 `ReviewMetadata` 定义。
- `inputTokens` 为 API 报告的输入总数；未命中缓存的输入按 `(inputTokens - cachedTokens) × 0.10 / 1,000,000` 美元计算。首次写入缓存的输入已经包含在总数中，`cacheWriteTokens` 用于观察写入量。缺少或不一致的 usage 记录为 `"unknown"`。分类器不会用输出 token 或 `confidence` 推算费用或低风险概率。

## 影子报告

运行 `bun scripts/classifier-report.ts [路径]`。缺省先读当前工作区的 `.chili/chili.sqlite`，再查 `<CHILI_HOME>/chili.sqlite`。路径可指向工作区、状态目录、数据库或 JSONL 导出。JSONL 每行是一个按数据库提交顺序排列的 RuntimeEvent。SQLite 以只读模式扫描 `events` 表。

报告按会话与调用 ID 合并迟到和重复记录。配对覆盖率的分子是同时具有有效概率和完整模型决定的调用数，分母包括合格但失败、超时或缺少结果的调用。候选仅列会话与调用 ID，分别给出占全部低风险和已配对低风险样本的比例。延迟取有观测值的最近秩 p50/p95。每千次调用成本分分类器、完整审批与合计；存在未知费用时同时给出未知调用数及已知样本的折算值。

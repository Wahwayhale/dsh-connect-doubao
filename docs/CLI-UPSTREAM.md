# 官方豆包 CLI 上游架构（最终清理版）

本插件的模型调用已**完全切换**到官方 `@bytedance/doubao-cli`（`doubao` 原生程序）。旧的 `/chat/completion` Cookie/UA 指纹直连、CDP 官方页面中转（`browser-relay`）、`tool_local` 工作任务本地应答、从桌面缓存发现模型 ID 的逻辑、HTTP 风控熔断/节流电路以及对应的旧测试/旧 doctor 逻辑**均已从代码中删除**。

额度卡片与每日签到按需求完整保留：它们走独立的纯 Cookie HTTP 账户层（`doubao-account-http.ts` + `doubao-quota.ts` + `doubao-checkin.ts`），**不调用聊天接口、不依赖桌面客户端、不需要调试端口、不走页面中转**。

本文中的 `~/.dsh` 是默认数据目录。`src/dsh-home.ts` 在插件加载时解析非空的 `DSH_HOME`，统一用于插件读写、内存缓存对应的文件及延迟写入。更改后需重启 DSH，旧文件不自动迁移。官方 CLI 的安装位置和账号目录不随之改变。

## 模块划分

| 模块 | 职责 |
|---|---|
| `src/doubao-types.ts` | 纯类型与错误分类（`DoubaoUpstreamError`、`ChatRequestOptions`、`classifyDoubaoFailure` 等），无网络与子进程依赖。 |
| `src/doubao-account-http.ts` | 仅用于额度与签到的 Cookie HTTP 工具：`buildHeaders` / `buildQueryUrl` / `absorbSetCookies` / `applyRenewals` / `invalidateRenewals` / `persistRenewals`（保留 msToken 滚动续期与 DPAPI 防抖落盘）及 `probeAccount`。 |
| `src/doubao-cli-upstream.ts` | 保留兼容导出和扫码登录状态机；`createCliRuntime` 组装 ACP 热池，调度文本、回退与生图。 |
| `src/doubao-cli-process.ts` / `src/doubao-cli-transport.ts` | 前者解析二进制、工作目录与环境，执行 JSON 命令、清理进程树；后者通过 stdin `-p -` 执行单轮请求，解析 stream-json 事件并处理超时和错误。 |
| `src/doubao-cli-queue.ts` / `src/doubao-turn-meter.ts` | `enqueueCliTurn` 串行调度；`runMeteredCliTurn` 为原生技能和工作流的模型调用计量。 |
| `src/doubao-cli-models.ts` / `src/doubao-catalog.ts` | 前者刷新、缓存 CLI 目录并解析模型 ID 和推理档位；后者将目录快照转换为模型信息和选择器条目。 |
| `src/doubao-adapter.ts` / `src/doubao-session.ts` / `src/doubao-acp-pool.ts` | 分别负责 pi-ai 适配与宿主会话标识、续聊前缀校验与映射、常驻 ACP 子进程复用。 |
| `src/doubao-image-budget.ts` / `src/doubao-image-input.ts` | 适配器与 shim 共用图片请求预算；校验并暂存输入图片。 |
| `src/doubao-cli-images.ts` / `src/doubao-image-delivery.ts` / `src/doubao-media-store.ts` | 分别负责生图与候选链接提取、图片校验与正文交付、限量下载与产物存储。 |
| `src/doubao-shim.ts` / `src/doubao-stream.ts` | 回环 OpenAI HTTP 服务（`127.0.0.1` 随机端口、Bearer 密钥、Host/Origin 校验）与 SSE 增量转发。插件注入 CLI 运行时和 `liveCliModels`；聊天实现按 `chatImpl` → `cliRuntime.chat` → `cliChat` 的顺序选取。对话不要求 Cookie，仅在额度预检确认耗尽且无错误时以 429 拦截。 |
| `src/doubao-quota.ts` / `src/doubao-checkin.ts` / `src/doubao-auto-checkin.ts` | 额度卡片与每日签到（含北京时间 09:00 后自动签到开关），使用 `doubao-auth.ts` 的 DPAPI Cookie 会话。 |
| `src/doubao-status.ts` / `src/index.ts` / `src/doubao-lifetime.ts` | 定义卡片路由、装配插件并管理资源生命周期。路由路径、响应类型和设置规则由 `src/shared/` 供两端共用。 |
| `src/cli-probe.ts` / `src/cli-doctor.ts` | 重写后的只读体检工具（npm bin `dsh-connect-doubao` / `dsh-connect-doubao-probe` / `dsh-connect-doubao-doctor`），只检查 CLI 登录、模型目录、Cookie 会话、额度与签到状态；旧 `--relay` / CDP 参数已移除。 |

### 运行时边界

- 每次 `apply` 创建自己的 shim、会话映射、任务跟踪器、统计和 CLI 运行时。运行时按需创建 ACP 池，动态读取技能目录和默认模式。`ResourceScope` 在卸载或初始化失败时逆序释放已登记的资源；`webServer` 路由可随注入服务单独卸载。
- 独立调用 `cliChat` 使用另一个默认运行时，`configureCliRuntimeOptions` 只影响该运行时。**这不代表多实例或账号完全隔离**：同一模块实例仍共享 CLI 队列、登录状态、模型与技能缓存、profile 覆盖值和积分账本；默认工作目录也未按挂载拆分。
- CLI 登录开始时释放热池并终止在途的模型目录查询；扫码期间模型发现只读快照，不争用 CLI 账号锁。仅在明确验证为失效会话且没有发出二维码时尝试自动注销并重试一次；网络超时或未识别的验证错误不会触发自动注销。重登、验证成功，或手机确认后验证被取消或失败时，所有存活挂载取消原账号任务、清除续聊映射、热池和统计，不清空积分账本。卸载发起扫码的挂载会取消该次登录，关闭卡片或卸载其他挂载不会。系统诊断与热池面板读取同一挂载的池状态。
- 网页登录或有效的 `profileDir` 变化只刷新网页账号缓存、目录显示及自动签到状态，不会中断 CLI 对话。目录由最后挂载的实例决定；该实例卸载后恢复上一个存活实例的当前设置。
- `syncDeleteCloudSessions` 默认关闭。开启后，`CloudSessionSync` 将 CLI 用户 ID 摘要、DSH 会话 ID 摘要和云端 ID 写入 `~/.dsh/dsh-connect-doubao.session-links.json`，不保存对话文本。该文件独立于续聊缓存。`workspace/session-deleted` 只上报已永久删除的成员；不要用 `session/disposed` 或归档事件替代。执行 `doubao delete <id> --yes` 前在 CLI 队列内重新核对开关、账号和关联；共享 ID 在最后一个关联会话删除后才删除。生图 CLI 成功创建的会话在下载图片前就建立关联。若永久删除通知先于会话 ID 到达，仍会按原账号和开关重新核对后处理。失败保留记录，供用户核对后在面板手动处理。

## 模型与生图细节

### 输出速度与流式上游（常驻 ACP 会话池 + `-p` 兜底）与速率展示

- **实测对比（2026-12-29，CLI 2.42.1）**：
  - 旧路径每轮新起 `doubao -p`：首轮进程 `system/init` 就耗时 **12.5s**，TTFT **19.1s**、整轮 **21.4s**；`--resume` 续聊 TTFT 也要 **15.3s**；文本在末尾 **0.3–0.4s 集中吐完**，且末段 delta 到 `result` 还有约 **1.9–2.35s** 收尾汇总时间。
  - 改用 **`doubao acp serve` 常驻会话池**（`src/doubao-acp-pool.ts`）：首轮进程 init + `session/new` + 模型/档位配置仅 **1.6s**（一次性），热会话首轮 TTFT 实测 **4.4–5.1s**、整轮 **6.6–8.2s**（多段 `agent_message_chunk` 流式推送，文本窗口拉长到约 1.5s 更平滑）。通过完整 shim SSE 链路 E2E 实测首轮 TTFT **4.69s / 整轮 6.59s**（比 `-p` 首字快约 4 倍、整轮快 3 倍多），第 2 轮续聊准确记住第 1 轮暗号。
- **热池设计与安全边界**：
  - 每个热会话独占一个 `doubao acp serve` 子进程。每池默认最多 **8** 个会话，满时优先淘汰最久未用的空闲会话；获取会话或读取快照时回收空闲超过 **60 分钟**的会话。模型和推理档位通过 `session/set_config_option` 按需设置，切换模型后重新核对档位。
  - **共享队列**：ACP、单次 `-p` 文本、生图、原生技能和工作流的模型调用共用 `enqueueCliTurn`，按入队顺序串行执行。等待中的请求取消后立即出队，不启动子进程；执行中的请求须等本次调用结束才让出队列。模型目录刷新、登录等命令不经过该队列。
  - **热会话复用**：shim 判定可续聊后，ACP 还要求对应进程存活且空闲、会话 ID 匹配、规范化后的技能目录及顺序不变，才只发增量。否则新建会话；冷池续聊使用 `fallbackPrompt` 重放按预算裁剪的历史和适用的工具契约，不计为缓存命中。
  - **会话 ID**：ACP 优先从 CLI 的 `db_storage.json` 读取 `session/new` 返回的 UUID 对应的数字云端 `conversationId`；无法唯一确定云端 ID 时只用 ACP 会话 ID 做本地续聊。这个临时 ID 不会写入删除关联；若稍后才解析到云端 ID，仍需校验创建时的授权。
  - **ACP 权限**：不提供客户端文件读写和终端能力，`mcpServers: []`。`session/request_permission` 可为 `Read` 类请求放行一次，用于读取暂存图片；若提供路径则校验其位于工作目录内，并非按本轮图片清单授权。其他权限请求取消，未知客户端方法返回 `-32601`。中断时可发送 `session/cancel`，失败或超时的热进程不再复用。
  - **CLI 回退**：仅当 ACP 尚未返回正文、推理、工具调用、权限请求或终态，且失败不是超时或取消时，才可改用 `-p` 新开线程（不带 `--resume`），续聊时重放 `fallbackPrompt`。计划模式保留 `--plan`，技能目录与 ACP 共用 `doubao-skill-dirs.ts` 的规范化规则。
- **增量转发与测速**：`doubao-stream.ts` 在收到上游正文或推理增量后即转发，跨片过滤工具围栏，最后单独发送结构化工具调用。只有未产生实时增量的最终回复才用兼容配速。统计区分 CLI 排队、上游执行、交付处理和首个可见分片，不将 SSE 心跳计为首字。
- **插件统计卡片展示**：卡片「响应速度」行展示纯墙钟事实 **首字 TTFT + 平均整轮耗时**；统计 API（`stats.totals.avgTps`、`lastTurn.tps`）提供按端到端总耗时 `durationMs` 计算的有效吞吐（非流式不再为 `null`，失败请求耗时不混入分母）。

### 上下文容量与 DSH ⇄ CLI 同步自动压缩

- **上下文窗口与 `memory_profile` 对齐上游**：`doubao-catalog.ts` 的 `contextWindow` 按模型下发（不再统一写死 128k），同时从本地 `menuConfV2` 菜单缓存的 `model_extra_params` 读取 `total_window_size` 与 `memory_profile`（如 `person-*` 为 `300k_230` → 服务端 230k 触发自动压缩；豆包系为 `256k` → 按同比例 `230/300` 约 196k 触发）。`doubao-adapter.ts`（`toPiModel`）与 `index.ts`（`registerModelDiscovery`）均逐模型使用 `model.contextWindow`。
- **DSH ⇄ 豆包 CLI 双向同步自动压缩（`src/doubao-compaction-sync.ts`）**：
  - **主动阈值对齐（避免 CLI 提前单独压缩与二次压缩）**：`dsh-base` 默认的 `compaction-basic` 在 `floor(min(W × 0.9, W − 32768))` 触发（256k → 223k、300k → 267k），未计入豆包 CLI 云端隐藏的 `system_prompt` + 内置工具 + 技能（约 24k）与续聊提示累积开销。插件软注入 `ctx.compaction` 与 `ctx.tokenMeter`，在 `agent/pre-step` 按 `cliAlignedCompactionThreshold`（上游 `memory_profile` 触发线扣除实测或估算的 CLI 隐藏开销，如 `300k_230` 约 206k、`256k` 约 172k）主动触发 DSH 压缩，并通过 `compactRegion` 保留热 ACP 前缀缓存（尊重用户将 `compaction-basic` 的 `auto` 设为 `false`）。
  - **DSH → CLI 同步清空上下文段**：`doubao-adapter.ts` 透传 `x-dsh-doubao-purpose: compaction`，shim 对压缩摘要请求自动关闭工具契约模拟（省去最高 ~139 KB 契约开销并避免误删摘要中的围栏示例）、冷重放时裁剪陈旧工具日志，并优先走热 ACP 线程的 KV 缓存快速生成摘要。DSH 提交 `compaction/end` 后，插件立即向同一热 ACP 会话发送 `/compact`（调用官方 CLI `startContextSection` / `/im/message/clear_context`，零 LLM 推理消耗），在同一云端会话与同一常驻进程上开启全新上下文段；下一轮携带 `<compacted-summary>` 的请求直接复用该热段并预留 CLI `carry`（≤ 12,288 字符）字节/码点余量，无需冷启动新进程或拆裂云端会话；普通分支/回退仍淘汰旧进程以防串历史，不支持 `/compact` 或失败时自动回退为淘汰重建。
  - **CLI → DSH 被动联动同步**：ACP 池与 `-p stream-json` 监听上游自动压缩信号（官方 CLI v2.42.1 的 `block_type: 10024` `MemoryEventTool` / 压缩类工具更新，以及 ACP `compaction_update` / `compaction_summary_chunk` / `usage_update`）。一旦检测到 CLI 先行自动压缩，shim 立即失效 `contractHash`（确保后续不会丢失 DSH 工具契约），并在本轮结束进入 `idle` 时（`compactNow`）或下一轮工具步 `agent/pre-step` 前立即同步压缩 DSH 上下文，随后通过 `/compact` 将两端对齐到同一干净段落。实测上游上报 `usage_update` 时，`resolveChatUsage` 直接采用真实 `totalUsed` 校准 `TokenMeter`。
- **三道物理防「爆」护栏**：
  1. **全量 prompt 双上限裁剪**（`fitPromptToByteBudget`）：CLI `-p` 的物理硬墙是 **1 MiB（1,048,576 B）stdin** 和 **262,144 Unicode 码点**；默认安全预算设为 **880,000 B 且 235,000 码点**（可用显式参数覆盖），同时按两维约束裁剪最旧轮次或截断超长单条消息头部、保留当前提问尾部——既替代了过去一刀切的 211KB 字节上限（不再把中文全量重发砍到 ~7 万字），又在物理上远离两堵硬墙。
  2. **前缀指纹防误续旧线程**：适配器通过 `x-dsh-doubao-session` 传递 DSH 会话 ID 的摘要，shim 据此查找候选线程；缺少有效标识时才回退到首条用户消息摘要。仅在消息数增加，且此前已交付的完整消息前缀摘要与 `SessionState.prefixHash` 一致时续接。压缩、回退或改写历史后改开新线程。
  3. **溢出错误归类 `context_overflow`**：CLI 返回长度/上下文超限时归类为 `CONTEXT_WINDOW_EXCEEDED`，驱动 DSH 官方溢出恢复压缩重试。

### 对话框工具栏积分余额显示

- `conversation.input.right` 槽位由 `DoubaoComposerPointsControl`（`src/client/DoubaoPointsControl.tsx`）占据，替代原先的 `DoubaoComposerRateControl` 倍率胶囊。
- 当前模型属于豆包 provider 时显示 `积分 {余额}`（英文 `Points {value}`）。`/quota` 成功时优先取 `remainingPoints`，再回退到 `available` 和各点数窗口剩余之和；无数据时显示 `积分 --`。低余额提醒阈值默认 10%，可通过 `lowPointsThresholdPercent` 调整。
- 点击胶囊弹出明细层（portal 到 body）：可用积分总额、剩余百分比与进度条、套餐名、各套餐/赠送额度窗口的剩余/已用/总量与到期或「开始使用后计时」说明，以及「刷新」按钮（`POST /quota` 带 `x-dsh-doubao-write: 1` 强制刷新）。挂载与窗口存活期间每 5 分钟自动静默刷新一次；共享模块 store 去重并发请求。
- 模型下拉选项行（`conversation.input.model.label`）仍保留菜单原始倍率小标签，方便选择模型时参考；对话框工具栏不再显示倍率。

### 对话、生图、原生技能与工作流的积分记录

- **实测依据**：上游 `quota/summary` 原始响应带有官方字段 `quota_remaining_amount`（剩余积分总额，如 `"489"`）与 `quota_blance_usage`（按「赠送」等分类的用量）。实测跑一轮极小 CLI 对话（回复「好的」）后，账户 `used_amount` 立即从 `6,010` 变为 `6,011`、`quota_remaining_amount` 从 `490` 变为 `489`——**积分按整数实时扣减入账**，CLI `result` 事件本身不含扣费字段，因此插件用同一账号、同一口径的调用前后余额差估算消耗，并非上游逐笔账单。
- **解析增强**：`doubao-quota.ts` 解析 `remainingPoints`（`quota_remaining_amount`）与 `balanceUsage`（`quota_blance_usage`）；`/quota` 视图增加 `remainingPoints`，前端积分胶囊与弹层主数字优先使用官方 `remainingPoints`。
- **账本与结算**：普通对话和生图复用额度预检，在 HTTP 回复后异步结算。原生技能与计划、目标的模型调用通过 `runMeteredCliTurn` 在出队时开始计量，CLI 成功后结算，不等待产物下载。仅控制状态的收起计划、终止目标不算推理轮次。余额缺失、账号变化或无法区分并发消耗时记录未知，不计入总积分。账本最多保留 7 天内的 300 条记录。
- **可比性**：优先比较两次官方余额；两次均缺失时只允许完整、互不重叠的窗口余额求和。分类和窗口各自按身份匹配，与返回顺序无关，不能唯一匹配则放弃计量。总额、套餐或周期变化，余额增加，计数器回退，或已用增量与余额差矛盾时，成功调用仍保留，`points: null`。排队期间有其他调用结算，也须通过同样的比较才能沿用新基线。稳定读数没有整数扣减才记 `0`。同账号的其他设备消费或延迟入账仍可能影响估算。
- **路由**：`GET/POST /plugins/dsh-connect-doubao/points-usage`（与 `/quota` 同一 `guard` 回环/来源/写头校验；GET 读账本，POST `{action:'reset'}` 清空账本），在 `index.ts` 的 `ctx.inject(['webServer'])` 中随其他路由一起挂载与释放。
- **前端展示（`DoubaoPointsControl.tsx`）**：今日、全部及各模型分别展示已测合计与未测次数。全未测时不展示零分，单笔未知显示 `--`；`measuredCount` 不含未知项。首次读账本失败不冒充空账本，清空失败保留原记录，清空成功后忽略此前发起的旧查询。弹层打开期间每 5 秒轮询本地账本，不请求上游额度接口；点顶部「刷新」同时刷新余额与消耗列表。

### 自动签到核查与加固（2026-12-29）

当前行为：手动或自动签到收到 `710010702`（`client_required`）时，按北京时间停止当天自动重试，卡片引导前往豆包官方客户端。完成后刷新状态即可同步已签到结果。调度器按签到账号分别保存当日尝试次数和结果，账号摘要不进入卡片响应。

- **只读实机核查**：活动 `pc_incentive_task_mvp_v3` 仍有效，签到/详情纯 Cookie HTTP（aid `497858` web 身份）正常；用户本地 `settings.json` 中 `autoCheckin: true` 已开启，且当天已签到（连续 2 天、累计 38 天，今日奖励 200 积分）。Windows 计划任务中无残留 `DoubaoDailySignin`（仅豆包官方升级任务）。
- **核查发现并修复的 6 个隐患**：
  1. **自动签到黑盒不可见**：原 `DayState` 只在内存、无路由暴露。现 `/checkin` GET/POST 响应附带 `auto`（`enabled/date/attempts/lastAttemptAt/done/outcome/reason`），卡片在开关下方显示真实状态（今日已由自动签到完成 / 今日已签到 / 今日尚未执行 / 已尝试 N 次待 1 小时重试 / 失败时按原因提示下一步），并新增「刷新签到状态」按钮（**不在卡片加后台轮询**，守住 `client-card-states.test.ts` 的「打开时读取、按需刷新」契约）。
  2. **重试耗尽结算 bug**：原 3 次失败后还要多等 1 小时才标 `done` 且 `outcome=null`。现第 3 次失败当场 `settle('failed', reason)`，`onSettled` 日志也附带失败原因。
  3. **手动签到后调度器整点补发**：手动 `POST {action:'signin'}` 成功后调用 `autoCheckin.markSigned(outcome)` 同步当天 `done=true`，不再到点重复打接口。
  4. **网络请求无超时**：`postCampaign` 加 `AbortSignal.timeout(15_000)`（`CAMPAIGN_TIMEOUT_MS`），`doubaoSignin` 捕获网络/超时异常返回结构化 `reason: 'network_error'`（卡片显示本地化「网络不可达」，调度器按小时重试而非卡死 `running` 5 分钟）。
  5. **登录失效码漏判**：`classify` 补认 `710012001` 为 `login_expired`（与 `doubao-quota.ts` 一致；`710022004` 保留文案判断，避免把单纯频控误判为必须人工滑块而停止当天重试）。
  6. **跨重启/热载次数清零与重复请求**：`DayState`（含 `reason`）原子持久化到 `~/.dsh/dsh-connect-doubao-autocheckin.json`（仅生产默认 `signin`/`now` 下默认开启；任何注入测试接缝默认纯内存，显式传 `stateFile` 可指定路径），重启/HMR 后保留当天尝试次数与 `done` 状态；启动后默认 3 秒（`initialDelayMs`）做一次首次补检，无需干等首分钟。

### 模型倍率（`rate`）数据管道

- **能否拿到**：可以。`doubao model list --json` 返回模型 ID、名称、默认模型标记和推理档位等信息，不含倍率，但模型菜单 `menuConfV2` 的 `tag_list` 里有官方倍率标签原文（本地 `DoubaoWork`/`Doubao` `Preferences` 的 `frontend-request-cache` → `*BriefListRequestCache*` 键，纯本地文件读取、60s memo，不发额外网络请求）。
- **解析规则（`rateFromTagList`）**：匹配 `tag_list` 中首个含 `\d+(?:\.\d+)?\s*[xX]` 的标签。纯倍率（如 `0.65x`、`0.76X` 归一化为 `0.76x`）→ `{ text, kind: 'ratio' }`；带前缀/后缀活动文案（如 `限时优惠 0.05x`、`1214 更新 0.01x`、`新上线 0.08x`、`即将下线 0.65x`）→ `{ text: 原文, kind: 'promo' }`；非倍率文案（如 `小额免费`）→ `undefined`。
- **目录挂载**：`readUpstreamMenuMeta()` 一次读取同时产出 `windowMap` 与 `rateMap`；`toCliModelInfoList` 第 3 参数接收 `rateMap` 填入 `DoubaoModelInfo.rate`；`liveCliModels()` 在命中内存缓存时也用 `hydrateModelRates` 按最新 `rateMap` 刷新 `rate`，避免 10 分钟模型 ID 缓存期间促销倍率变化不生效。`/catalog`（`doubaoCatalogEntries`）自动携带 `rate`，前端模型下拉选项行与设置卡片模型清单自动显示完整倍率标签；模型选择器触发按钮（`placement === 'trigger'`）通过 `triggerRateText` 显示紧凑数字倍率（如 `0.01x`，避免长促销文案撑宽按钮），悬停 tooltip 显示完整原文。对话框工具栏 `conversation.input.right` 保持积分余额显示不变。

- **`conversation.input.model.label` 槽位竞争说明（重要）**：该槽位为 `kind: 'single'`，宿主 `dsh-client-ui-slots` 规则是 **priority 数值最小者胜出**（同 priority 抛冲突；`entriesOfSlot` 只返回胜出者），沙箱/其他插件可能以 `-105` 等负优先级占据（本次实测现场即被 `priority: -105` 占据导致我们原先 `priority: 30` 被静默遮住）。现插件以 `priority: -1000`、`registrant: 'dsh-connect-doubao'` 注册，并采用**非破坏组合**：在 `inject` 中捕获当前最低优先级的原胜出组件作为 `PrevLabel`（过滤掉 `registrant === 'dsh-connect-doubao'` 防热载自递归）及其 `PrevInject`，`DoubaoModelOptionLabel` 对非豆包模型用 `createElement(PrevLabel, { provider, model, placement, selected, ...PrevInject })` 原样委托给原组件（已实测 WorkBuddy `Kimi-K3.2-Flash · x0.10` 完整保留），豆包模型才渲染我们的倍率标签。积分胶囊 `doubao-points` 已实测在 `conversation.input.right` 槽位账本中（与 `dsh-tokenbank`、`dsh-connect-workbuddy` 并列），仅当前模型属于豆包 provider 时显示。

### 模型与推理强度
- `doubao model list --json` 提供模型 ID、名称、默认模型标记（`is_default`）与 `efforts`，另附一个 `image-gen` 别名。桌面菜单只补充窗口和倍率。未指定文本模型时优先展示账号默认模型，不给 CLI 强传模型。
- `liveCliModels()` 依次读取内存、`~/.dsh/doubao-cli-models.json`、内置兜底目录。`refreshCliModels()` 合并并发刷新，过期快照可先展示，读取磁盘不会重置 10 分钟有效期。`GET /catalog` 读快照，`POST /catalog` 请求强制刷新；CLI 读取失败时返回 `503`，不把旧快照当作刷新成功。通过卡片重登或验证 CLI 登录成功时，旧快照及在途刷新结果失效。
- `enabledModelIds` 只过滤模型发现和选择器列表。未配置或空数组表示全部；显式列表与当前目录取交集，不阻止已有会话解析目录中未勾选的模型。手动刷新会保留草稿中仍可用的模型，不会替用户勾选新增模型。非空过滤列表必须由当前进程最近 10 分钟内成功获取的 CLI 目录确认；过期、仅磁盘缓存、刷新进行中或失败时，保存返回 `409 catalog-changed`。设置页在冲突后重新读取目录和磁盘设置，不自动覆盖另一窗口的修改。任一步失败都会保留草稿，可点「刷新」重试。
- `thinkingLevelMap` 按档位名称而非菜单位置映射，`medium` 对应插件的 `mid`。有推理档位时，`minimal` 取最弱档，`off` 仅在支持 `none` 时映射为 `none`，否则也取最弱档。只有 `none` 或没有可识别档位时不展示推理选项。CLI 端在有声明列表时将不支持的档位钳制到最近的可用档位。
- 仅在当前 CLI 目录未声明同名 ID 时兼容旧 key：`0` → `seed-lite-7b`、`3` → `4`、`5` → `seed-2-2-preview`。同时修复了 `toDoubaoLevel` 原先漏接 `'mid'` 导致中间档被丢弃的问题。

### 多轮与工具模拟
- shim 在提交文本请求前移除旧映射，仅当同一会话的最新请求未取消且 HTTP 响应触发 `finish` 时，才将上游会话 ID 和包含助手回复、工具调用的前缀摘要写入 `ConversationStore`。失败、取消或迟到的响应不会覆盖新分支。生图独立执行，不续接文本会话。
- 热 ACP 通过 `session/prompt` 续聊。直接走 `-p` 的续聊才传 `--resume <session_id>`；若会话已失效（如 `712017001`），且尚无文本或非文本输出、未超时或取消并有 `fallbackPrompt`，才用它新开线程重试一次。
- 工具模拟沿用 `buildToolContract` / `parseToolCalls`（`doubao-tool` 围栏）。有工具声明时，`cliToolNote` 提醒 CLI 由 DSH 执行工作区操作。CLI 工作目录默认 `~/.dsh/doubao-cli-workspace`，可用 `DSH_DOUBAO_CLI_CWD` 覆盖；仅在检查通过的新工作目录尝试创建 `AGENTS.md`，不覆盖已有文件。
- 只有 `run_code` 一个声明时，启用 PTC 专用契约；首轮、热续聊及冷重放都明确指定由 DSH 解析执行。豆包原生函数报错 `Function(run_code) not found` 时提示切换到 `standard`，不把原生失败转换为可执行代码，也不自动重放。
- 单次 `-p` 文本请求默认用 `ask_always`，含图片时用 `ask_risky`；`image-gen` 用 `always_allow`。工作目录和提示词约束不等同于系统沙箱。
- **工具契约按需发送（减少豆包客户端历史刷屏）**：`SessionState.contractHash` 记录当前线程已收到的工具契约指纹。首轮、重放历史或契约变化时发送完整工具契约；契约未变的热续聊只发增量消息加简短提醒，但 `emulate` 工具围栏解析始终开启，`resolveChatUsage` 对工具定义与本轮契约估值取较大值，不等于上游实测计费。

### 生图调度文本模型
- 「模型与倍率」中的 `imageTextModelId` 独立于 `enabledModelIds`。它是插件自己的设置，不是工具参数。`image-gen` 和 `doubao_generate_image`（包括 `design`）会把所选 ID 原样作为 `--model` 传给 CLI；不沿用发起调用的聊天模型，也不转换旧版 ID。该字段缺省或显式清空为 `""` 时保持原行为：前者传 `--model 9`，后者不传 `--model`。
- 保存非空 ID 必须匹配当前进程已验证且未过期的 CLI 文本模型目录，不能填 `image-gen`。格式错误返回 `400`，目录无法确认返回 `409 catalog-changed`，不会清空已保存的值。执行前若没有可用目录，插件先尝试获取目录；排队结束后再次检查目录与登录状态。无法确认、模型已下架或排队期间切换登录时不提交图片请求，不改用 Auto 重试。
- 首次使用、设置文件不存在时沿用默认值。如果 `~/.dsh/dsh-connect-doubao.settings.json` 无法读取、不是有效的 JSON 对象，或 `imageTextModelId` 不是字符串，设置接口返回 `500`，插件拒绝覆盖文件或提交生图请求。普通聊天仍可启动。请先备份并修复文件，再点「刷新」核对模型；不要把读取失败当成已恢复默认。
- `--model` 指定处理指令的文本模型，`modelVersion` 是给 Seedream 的版本提示，两者都不是计费上限。CLI 参数验证、实际云端出图和积分结算应分开验收。
- `image-gen` 和 `doubao_generate_image` 都会从本地轨迹和 CLI 流式事件中识别上传回执及改图参数里的参考图 URL。`image-gen` 回退到 `--export` 时也会先检查所有导出回复，再尝试下载。已知参考图 URL 和本地参考图的字节副本均不作为产物。图片说明和错误提示会清理下载链接和本地图片路径，原生工具只列出已校验并落盘的图片。其他类型的原生工具仍按原格式返回来源链接。
- 原生图片工具没有可交付文件时，任务记为 `failed`（`image_not_delivered`），即使上游文字声称已生成也不报告交付成功，不自动重试。CLI 成功轮次的积分记录仍然保留：未交付不代表未扣费。

### 生图（三级链接提取，优先无水印原图）
云端 `image_gen` 工具返回的原始图片 URI 是 `<uri>https://aka.doubaocdn.com/s/...</uri>`（GET 302 到 `~tplv-...-image.image` **无水印原图**），而模型最终文本里包的是 `<RichMediaCard>` 富媒体块 —— `stream-json` 会滤掉富媒体块或只渲染带水印模板 `cgen_lwm3`（右下角「豆包 AI 生成」）。因此 `runCliImageTurn` 按三级顺序提取并下载验证：

1. **本地会话轨迹 `<uri>` 短链**：读取 CLI 本地 `%LOCALAPPDATA%\doubao_cli\agent_mode\**\<sessionId>\**\trajectory.jsonl` 中的 `<uri>` 标签与 `aka.doubaocdn.com` 短链（纯本地只读、零推理消耗、无水印）；
2. **stream-json 文本与事件中的链接**：优先短链后 CDN 直链；
3. **官方 `doubao --export <sessionId>` 兜底**：前两级都拿不到可下载图片时执行（官方只读导出本地历史，不产生推理费用）。

远程图片用 **GET** 下载，校验图片格式与大小（10 KiB 至 20 MiB），排除已识别的参考图并按 SHA-256 去重。shim 通过 `imageMarkdownLocalWithArtifacts` 复用已校验的字节，不再重复下载；成功时返回 `~/.dsh/doubao-images/` 下的本地图片 Markdown 和产物信息，写入失败时回退到原链接。caption 会剥掉 `<RichMediaCard>`、图片 Markdown 链接与原始短链。

## 历史验证记录（不代表当前工作树的测试数量）

- **`npm run check` 全绿**：双端 typecheck + `tsdown` 干净构建 + **28 个测试文件 / 281 个测试全部通过（约 3.5s）** + locale 字面量校验（162 键）。老方案测试已删除，新增 `tests/cli-upstream.test.ts` 与 `tests/cli-integration.test.ts` 覆盖假子进程 NDJSON 解析、`--resume` 与死会话兜底、工具围栏隔离、纯图片块/`<uri>` 轨迹/`--export` 三级兜底、无 Cookie 直通、额度耗尽 429 预检等。
- **产物零老端点**：`src/` 和 `lib/` 中 `www.doubao.com/chat/completion` 匹配数为 **0**；`lib/index.js` 不再导出 `streamChat` / `buildChatBody` / `liveModels`。
- **真实 `LlmRuntime` 端到端（`node scripts/verify-cli-live.mjs`）7 项全过**：
  - 模型目录 21 个条目；
  - 多轮续聊 `--resume` 准确回答暗号 `8866`；
  - 工具调用两轮闭环：第 1 轮返回 `get_magic_number` 调用，回填结果后正确回答 `31415`；
  - `image-gen` 40.5s 出无水印 1536×1536 插画并落盘本地；
  - `/quota`（`ok: true`，套餐与可用额度正常）、`/checkin`（`state: signed`，连续 2 天、累计 38 天、累计 11400 点）、`/cli`（`loggedIn: true`）三个路由只读调用全部通过。
- **MCP 联动**：根目录 `doubao_mcp.py` 也已重写为纯 CLI（工具 `doubao_generate_image` 与 `doubao_chat`），已在会话内热重载并实测生图（37.7s 无水印出图）与多轮对话续聊（准确回答上一轮暗号）。
- **宿主热载**：当时的 `desktop` profile 通过软链挂载本仓库；修改后 `npm run check` + `plugin_manager` `set_plugin`（`target: "include:dsh-connect-doubao"`, `enabled: true`）触发 `hmr.reconcileProfile()` 热载，无需重启 DSH 主进程；条目保持 `active`，`/cli`、`/quota`、`/checkin` 路由在线。浏览器端若仍是旧卡片，重开设置卡片或 `Ctrl+R` 刷新加载新 `lib/client.js`。

## Phase 1–4 全面能力与交互升级（2026-12-30）

在纯官方 CLI 架构之上，插件接入了 `doubao` CLI（v2.42.1）的技能与会话管理能力、原生 DSH Agent 工具矩阵、DSH 0.4 安全准入、双主题高精度 UI 与对话框三层渐进交互体系：

- **安全准入与持久化账本（Phase 1）**：
  - 所有插件 HTTP 路由声明 DSH 0.4 `auth: 'required'`，并在 `guard()` 软接 `ctx.connection.admit` 准入校验；回环 Host/Origin 与写请求 `x-dsh-doubao-write` 守卫保持不变。
  - `PointsUsageLedger` 支持跨重启原子落盘（`~/.dsh/dsh-connect-doubao-points-ledger.json`，7 天保留、最多 300 条），新增当日调用次数与积分汇总（`todayCalls` / `todayMeasuredPoints`）。
  - 新增 `GET/POST /plugins/dsh-connect-doubao/acp-pool` 查看与释放当前挂载的 ACP 热会话；重置默认只释放空闲会话，`force: true` 才释放全部。
- **CLI 技能目录、原生 DSH 工具与多模态产物（Phase 2）**：
  - `src/doubao-skills.ts`：按需读取 `doubao skill list [--skill-dir ...] --json`，按实际目录顺序隔离缓存。本地、非官方及未映射技能与官方条目分开。`doubao-skill-manifest.ts` 只定义已知分组与静态工具路由，不代表某个账号的权限。已知不可用和本地同名冲突会收窄工具及参数选项，失败或部分清单不恢复已撤销的权限。
  - `src/doubao-artifacts.ts`：通用多模态产物落盘引擎（图片 PNG/JPG/WebP/GIF、视频 MP4/WebM/MOV、音频 MP3/WAV/M4A/OGG、办公文档 PPTX/DOCX/PDF/XLSX、网页 HTML/SVG），支持魔数校验、SHA-256 去重和 `targetDir` 复制。后续写入时按需清理超过 14 天的产物缓存，不清理指定输出目录的副本。
  - `src/doubao-dsh-tools.ts`：通过软注入 `ctx.inject(['tools'], ...)` 向 DSH Agent 动态注册最多 10 个豆包原生工具（`doubao_generate_image` / `doubao_generate_video` / `doubao_generate_music` / `doubao_visualize` / `doubao_mediakit` / `doubao_office_doc` 以及按需开启的 `doubao_lark_action` / `doubao_browser_agent` / `doubao_cron` / `doubao_redeem_gift_card`），让任意模型（DeepSeek / Claude / GPT 等）在 DSH 内直接调用豆包云端能力；礼品卡工具强制两步确认（默认仅查询，必须显式 `confirm: true` 才兑换）。
  - `src/doubao-tasks.ts` + `/tasks`：跟踪对话、生图、原生技能和工作流；GET 读取快照，POST 取消或执行操作。客户端用 `x-dsh-doubao-host` 传入编码后的宿主会话 ID，服务端以同一摘要关联聊天请求。缺少 ID 时只返回无作用域任务和旧宿主共享技能，不汇总其他对话。
- **ACP 进阶能力、跨设备云端会话与运维控制（Phase 3–4）**：
  - `src/doubao-acp-pool.ts`：支持 `--skill-dir` 自动透传、`session/set_mode`（`default` / `plan`）、并捕获上游 `available_commands_update` 动态指令清单。
  - `/cloud-sessions` 管理云端会话。`/tasks` 上的 `start-plan`、`set-goal` 创建独立 CLI 会话。批准、修订、收起计划需匹配 `sessionId + updatedAt`；更新、终止目标需匹配 `sessionId + startedAt`。同一对话的同类操作互斥，删除云端会话会撤销排队中的关联操作。仅记录显式 CLI 操作的确认结果，不从普通聊天推断状态，也不在重启后恢复云端进度。
  - `src/doubao-service.ts` + `/system`：封装 `--service-status` / `--service-start` / `--service-stop` / `--service-restart --yes` 与一键健康诊断（版本、鉴权探测耗时、后台服务与 ACP 热池报告）。诊断中的池计数来自独立 API 的 `acpPoolStatus()`；查看当前插件挂载的热池应以 `/acp-pool` 为准。
- **UI 美学与对话框三层小卡片（UI Redesign）**：
  - **品牌图标与双主题精密仪器风格**：通过 `settings.section.icon` 注入纯内联 SVG 豆包导航图标（`DoubaoNavIcon`），全量使用 `--dsw-*` + 安全 fallback，自动适配 DSH 亮/暗双主题，零裸十六进制色值与外部图标依赖。
  - **4-Tab 设置控制台（`DoubaoQuotaCard`）**：顶部 Bento 摘要头 + 4 个分段页签（`概览与额度` / `模型与倍率` / `能力与偏好` / `登录与运维`），维持挂载只读零轮询契约，Tab 3/4 的技能清单、云端会话与服务诊断均为按需懒加载。
  - **对话框三层渐进交互**：
    - **L1 胶囊（`conversation.input.right`）**：豆包模型下显示热池绿点 + 金色积分数字 + 未签到小红点；非豆包模型**默认完全隐藏**，设置项开启 `showNonDoubaoTrigger` 后显示 `28×28` 极简豆包图标直达能力页。
    - **L2 3-Tab 悬浮小卡片**：支持 Pin 钉住、卡片内一键签到、双段额度条、额度消耗滚动明细、2×3 快捷能力模板（点击自动填入输入框，零误扣积分）、动态 ACP 快捷指令，以及热池监控与最近云端会话一键导入摘要。
    - **L3 条件上下文条**：在任意模型对话中发现可取消的任务，显示操作结果、方案全文审阅、目标更新和低余额提醒。与 L2 按会话共享轮询、草稿和提交锁。

## 备份与恢复老方案

老方案已从工作区删除，删除前完整打包并验证可读：

- `../backups/doubao-legacy-backup-20261229.zip`（约 7.2 MB，212+ 条目）：
  - `root/`：老 Python 直连/抓包/签到/身份同步脚本、CDP 客户端 `.mjs` 脚本、`doubao_relay.mjs`、`doubao_img.mjs`、`start_doubao_debug.bat`、旧 JSON 配置、`capture/*.jsonl` 抓包日志、旧根目录 Python 测试、原版 `doubao_mcp.py`；
  - `plugin/`：删除前的 `doubao-upstream.ts`、`doubao-browser-relay.ts`、`doubao-discovery.ts`、旧 `cli-doctor.ts`/`cli-probe.ts`、改写前的 `doubao-shim.ts`/`index.ts`/`doubao-status.ts` 等、完整旧 `tests/` 与 `scripts/`；
  - `DoubaoDailySignin.xml`：已注销的旧 Windows 计划任务定义导出；
  - `dsh-config/`、`dsh-state/`：旧中继开关与旧 Python 签到配置、旧风险熔断状态文件（不含 Cookie/DPAPI 密钥文件）。
- `../backups/doubao-old-plugin-artifacts.zip`：旧版插件安装包 `0.8.5/0.8.6/0.8.8` `.tgz` 与旧 `.patch`、旧 `插件优化方案.md`、`update-dsh-plugins.ps1`。
- 唯一未做二进制备份而直接删除的是根目录 `doubao_profile/`（95 MB 一次性 Chromium 缓存目录，属旧抓包脚本遗留）。原版的 Cookie 登录态 `~/.dsh/doubao-credentials-browser.dpapi`、扫码 profile `~/.dsh/doubao-browser-profile` 与 `~/.dsh/doubao-browser-fingerprint.json` 因额度/签到仍在使用而保留未动。

如需临时查阅老脚本逻辑，直接把 zip 解压到任意目录即可，无需放回工作区运行。

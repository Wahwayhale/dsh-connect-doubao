# 官方豆包 CLI 上游架构（最终清理版）

本插件的模型调用已**完全切换**到官方 `@bytedance/doubao-cli`（`doubao` 原生程序）。旧的 `/chat/completion` Cookie/UA 指纹直连、CDP 官方页面中转（`browser-relay`）、`tool_local` 工作任务本地应答、桌面客户端 `Preferences`/IndexedDB 模型缓存发现、HTTP 风控熔断/节流电路以及对应的旧测试/旧 doctor 逻辑**均已从代码中删除**。

额度卡片与每日签到按需求完整保留：它们走独立的纯 Cookie HTTP 账户层（`doubao-account-http.ts` + `doubao-quota.ts` + `doubao-checkin.ts`），**不调用聊天接口、不依赖桌面客户端、不需要调试端口、不走页面中转**。

## 模块划分

| 模块 | 职责 |
|---|---|
| `src/doubao-types.ts` | 纯类型与错误分类（`DoubaoUpstreamError`、`ChatRequestOptions`、`classifyDoubaoFailure` 等），无网络与子进程依赖。 |
| `src/doubao-auth-keyring.ts` | POSIX 系统凭据库：Linux 通过 libsecret 的 `secret-tool` 写入 GNOME Keyring / KWallet，macOS 通过 `/usr/bin/security` 写入登录 Keychain；秘密经 stdin 传递、子进程只带白名单环境，不落明文凭据文件。 |
| `src/doubao-account-http.ts` | 仅用于额度与签到的 Cookie HTTP 工具：`buildHeaders` / `buildQueryUrl` / `absorbSetCookies` / `applyRenewals` / `invalidateRenewals` / `persistRenewals`（保留 msToken 滚动续期与凭据防抖落盘：Windows DPAPI / Linux 系统钥匙串（libsecret）/ macOS Keychain）及 `probeAccount`。 |
| `src/doubao-cli-upstream.ts` | 官方 CLI 上游全部逻辑：二进制解析、模型目录（`doubao model list --json` + 内存/磁盘缓存 + 每模型 effort 自动钳制）、stream-json 执行（stdin `-p -`、平滑回调、`--resume`、死会话自动用全量历史重开一次）、`cliChat`、生图三级提取与下载校验、串行队列、AbortSignal 进程树清理、扫码登录状态机（`startCliLogin` / `cancelCliLogin` / `cliLoginSnapshot`）。 |
| `src/doubao-shim.ts` | 回环 OpenAI HTTP 服务（仅监听 `127.0.0.1` 随机端口 + Bearer 共享密钥 + Host/Origin 校验）。默认 `chatImpl = cliChat`、`modelsProvider = liveCliModels`；对话不再要求 Cookie 会话，不再跑旧 HTTP 熔断守卫；额度预检为 best-effort，仅在额度读数确认耗尽且无错误时才以 429 拦截。 |
| `src/doubao-quota.ts` / `src/doubao-checkin.ts` / `src/doubao-auto-checkin.ts` | 额度卡片与每日签到（含北京时间 09:00 后自动签到开关），使用 `doubao-auth.ts` 的 Cookie 会话（Windows DPAPI / Linux 系统钥匙串 / macOS Keychain）。 |
| `src/doubao-status.ts` / `src/index.ts` | 设置卡片路由：`/quota`、`/checkin`、`/catalog`、`/auth`（Cookie 登录，仅刷额度/签到缓存）、`/stats`、`/cli`（CLI 登录状态、内嵌二维码登录、取消）；入口装配 CLI 上游。 |
| `src/cli-probe.ts` / `src/cli-doctor.ts` | 重写后的只读体检工具（npm bin `dsh-connect-doubao` / `dsh-connect-doubao-probe` / `dsh-connect-doubao-doctor`），只检查 CLI 登录、模型目录、Cookie 会话、额度与签到状态；旧 `--relay` / CDP 参数已移除。 |

## 模型与生图细节

### 输出速度与流式上游（常驻 ACP 会话池 + `-p` 兜底）与速率展示

- **实测对比（2026-12-29，CLI 2.42.1）**：
  - 旧路径每轮新起 `doubao -p`：首轮进程 `system/init` 就耗时 **12.5s**，TTFT **19.1s**、整轮 **21.4s**；`--resume` 续聊 TTFT 也要 **15.3s**；文本在末尾 **0.3–0.4s 集中吐完**，且末段 delta 到 `result` 还有约 **1.9–2.35s** 收尾汇总时间。
  - 改用 **`doubao acp serve` 常驻会话池**（`src/doubao-acp-pool.ts`）：首轮进程 init + `session/new` + 模型/档位配置仅 **1.6s**（一次性），热会话首轮 TTFT 实测 **4.4–5.1s**、整轮 **6.6–8.2s**（多段 `agent_message_chunk` 流式推送，文本窗口拉长到约 1.5s 更平滑）。通过完整 shim SSE 链路 E2E 实测首轮 TTFT **4.69s / 整轮 6.59s**（比 `-p` 首字快约 4 倍、整轮快 3 倍多），第 2 轮续聊准确记住第 1 轮暗号。
- **热池设计与安全边界**：
  - 每个热会话独占一个 `doubao acp serve` 子进程（LRU 上限 **3** 个，空闲 **20 分钟**淘汰即 `taskkill /T /F` 杀进程树，退出 DSH 时自动全部清理），模型与推理强度通过 `session/set_config_option`（内部走 `chat.setModel(..., sessionOnly: true)`）按会话隔离设置，只有变更时才发 RPC。
  - 因实测同一豆包账号并发跑 2 个会话反而更慢（20.9s vs 顺序 ~17.6s），prompt 执行继续走全局 `enqueueCliTurn` 串行队列，避免账号侧限速竞争。
  - **严格续聊门控**：只有 shim 判定 `continueConversation: true`（`isContinuation` + `tailHash` 前缀指纹未变）且热进程存活时才续用热会话并只发增量消息；DSH 本地压缩/回退/改写后 `continueConversation` 为 `false`，旧热会话立即销毁，新建 ACP 会话并用全量历史发送。若热池进程因重启/淘汰不在内存中（冷池续聊），自动使用 shim 提供的 `fallbackPrompt`（全量转写+工具契约）发送，上下文无损。
  - **数字 `conversationId` 兼容**：ACP `session/new` 返回 UUID，`acp:session:<uuid>` 行在首轮 prompt 完成后写入 CLI `db_storage.json`（`values` 双层 JSON 编码），池从中读取数字云端会话 ID 返回给 shim，保持 `SessionState` 与豆包客户端会话列表一致。
  - **权限与隔离**：`clientCapabilities.fs=false / terminal=false`、`mcpServers: []`、`_permissions` 默认 `ask_always`，对 `session/request_permission` 一律自动回 `outcome: cancelled`，其余未知 client 请求回 `-32601`（绝不挂起）；继续拼接 `CLI_NO_LOCAL_TOOLS_NOTE` 并在隔离目录 `~/.dsh/doubao-cli-workspace` 运行。`session/cancel` 支持用户中断，超时强制退役并杀掉该子进程避免状态污染。
  - **`-p` 无缝兜底**：文本默认走 ACP 热池；若在**尚未向用户吐出任何文字**前 ACP 失败（子进程异常退出/RPC 报错等），自动改用原 `-p stream-json` 在全新云端线程上发送 `fallbackPrompt`（**不带 `--resume`**，避免向 ACP 已提交过的旧线程重复追加同一提示词）完成本轮；若已吐出文字则直接报错、绝不重发。生图（`image-gen`）继续走已验证稳定的 `-p` 生图路径。
- **DSH 原生「会话统计 → 输出速度（TPS）」的 347,000 tok/s 问题与出站流式平滑（`streamCompletion` pacing）**：
  - **根因**（源码核实自宿主 `dsh-session-stats` 与 `dsh-agent-loop`）：`sessionStats` 投影按 `sum(usage.outputTokens) ÷ sum(assistant/message.time − firstTokenDelta.time)` 计算 TPS，其中 `firstTokenDelta` 是宿主收到第一个非空 `text-delta`/`reasoning-delta`/`tool-call-delta` 时的 `Date.now()`，`assistant/message.time` 是消息落盘时间。工具模拟开启时 shim 为了解析 `doubao-tool` 围栏把正文扣到最后，在 1ms 内一次性发一个大 `content` 分片加 `finish`；上游集中吐字本身也只有零点几秒。于是 `347 token ÷ 1ms = 347,000 tok/s`（或几千 tok/s）。
  - **为什么不能靠不报 `outputTokens` 隐藏**：`dsh-token-meter` 精确上下文计量、`UsagePill` 与自动压缩阈值都依赖 `usage.outputTokens`（宿主 `isTokenDelta`/`usageOutputTokens` 校验要求非负整数）；也不能改 `app.asar` 或伪造宿主时间戳。
  - **修法——真实发送节流平滑（零假数据）**：`doubao-shim.ts` 新增 `computePacedWindowMs`（目标 `STREAM_TARGET_TPS = 45 tok/s`，纯文本窗口上限 `8,000ms`、工具调用轮窗口上限 `900ms`，最小窗口 24ms），`streamCompletion` 收集上游本轮文本/思考（工具模拟先解析出 `calls` 与可见正文），先算好 `usage`（`completionTokens` 不变），再把思考 + 正文（按 Unicode 码点切分 `splitTextForPacing`，不拆 emoji）+ 工具调用 delta 按真实时间表均匀发出，窗口结束时再发 `finish` 与 `usage`。这样用户在屏幕上看到的是正常连续打字流（而不是冻结十几秒后一毫秒糊一整屏），而 DSH 原生 `decodeMs` 正好是这个真实发送窗口，`outputTokens ÷ decodeMs` 自然落在 **约 45 tok/s**（工具/超长上限截断时也在几十到一百多 tok/s 合理区间）。实测通过真实 `PiAiAdapter` 流：44 token 集中正文 `decodeMs=981ms → TPS=44.9`；工具调用轮 `17 token / 382ms → TPS=44.5`。对截图中的 347 token 场景窗口为 `7,711ms`，原生 TPS ≈ **45 tok/s**。
- **插件统计卡片展示**：卡片「响应速度」行展示纯墙钟事实 **首字 TTFT + 平均整轮耗时**；统计 API（`stats.totals.avgTps`、`lastTurn.tps`）提供按端到端总耗时 `durationMs` 计算的有效吞吐（非流式不再为 `null`，失败请求耗时不混入分母）。

### 上下文容量与及时压缩（按上游窗口，防溢出）

- **上下文窗口对齐上游 `total_window_size`**：`doubao-catalog.ts` 的 `contextWindow` 按模型下发（不再统一写死 128k）。读取优先级：本地 `menuConfV2` 菜单缓存中的 `model_extra_params.total_window_size`（纯本地 JSON 只读、60s 缓存）→ 规则兜底（`person-*` 系列 = **300,000** tokens；豆包系 / Auto / `image-gen` = **256,000** tokens）。`doubao-adapter.ts`（`toPiModel`）与 `index.ts`（`registerModelDiscovery`）均逐模型使用 `model.contextWindow`。本机实测 `resolveModelInfo`：DeepSeek V4.1 Flash = 300,000、Kimi K3.2 = 300,000、豆包 2.2 Turbo = 256,000、`image-gen` = 256,000。
- **DSH 原生自动压缩及时触发**：`dsh-base` 默认挂载 `compaction-basic`（`auto: true`），触发公式 `floor(min(W × 0.9, W − 32768))` —— 在 256k 窗口于 **223,232** tokens 触发、在 300k 窗口于 **267,232** tokens 触发（留 32,768 tokens 余量，给上游隐藏系统提示/内置工具/技能开销留缓冲），策略自检所需的最小摘要输出 `minSummaryTokens = 16,384` 经核对低于阈值上方空间上限，可通过策略校验。同时上游豆包 CLI 会话自身也有自动上下文压缩兜底（`Context is compacted automatically`），发生确认溢出错误时 DSH 还会自动压缩本地历史并重试一次。
- **三道物理防「爆」护栏**：
  1. **全量 prompt 双上限裁剪**（`fitPromptToByteBudget`）：CLI `-p` 的物理硬墙是 **1 MiB（1,048,576 B）stdin** 和 **262,144 Unicode 码点**；默认安全预算设为 **880,000 B 且 235,000 码点**（可用显式参数覆盖），同时按两维约束裁剪最旧轮次或截断超长单条消息头部、保留当前提问尾部——既替代了过去一刀切的 211KB 字节上限（不再把中文全量重发砍到 ~7 万字），又在物理上远离两堵硬墙。
  2. **前缀指纹防误续旧线程（`isContinuation` + `SessionState.tailHash`）**：除 `messages.length > messageCount` 外，还核对已同步末尾位置（`messageCount - 2`）的消息内容哈希（`messageTailHash`）。一旦 DSH 本地发生了压缩、回退或改写（哪怕压缩后消息条数没有变少），立即识别出前缀已变、**放弃对旧云端线程 `--resume` 续接**，改用压缩/改写后的干净历史开启新线程——避免新旧上下文叠加把云端线程撑爆。
  3. **溢出错误归类 `context_overflow`**：CLI 返回长度/上下文超限时归类为 `CONTEXT_WINDOW_EXCEEDED`，驱动 DSH 官方溢出恢复压缩重试。

### 对话框工具栏积分余额显示

- `conversation.input.right` 槽位由 `DoubaoComposerPointsControl`（`src/client/DoubaoPointsControl.tsx`）占据，替代原先的 `DoubaoComposerRateControl` 倍率胶囊。
- 当前模型属于豆包 provider 时显示 `积分 {余额}`（英文 `Points {value}`），数值取 `/plugins/dsh-connect-doubao/quota` 返回的 `available`（套餐积分 + 活动赠送额度等按点数计量窗口的 `totalAmount - usedAmount` 剩余之和）；缺失 `available` 时本地兜底求和，无点数数据时显示 `积分 --`。剩余百分比 ≤ 10% 时胶囊高亮警示（如免费体验 490/6500 剩余 8% 的场景）。
- 点击胶囊弹出明细层（portal 到 body）：可用积分总额、剩余百分比与进度条、套餐名、各套餐/赠送额度窗口的剩余/已用/总量与到期或「开始使用后计时」说明，以及「刷新」按钮（`POST /quota` 带 `x-dsh-doubao-write: 1` 强制刷新）。挂载与窗口存活期间每 5 分钟自动静默刷新一次；共享模块 store 去重并发请求。
- 模型下拉选项行（`conversation.input.model.label`）仍保留菜单原始倍率小标签，方便选择模型时参考；对话框工具栏不再显示倍率。

### 对话模型调用积分消耗（实测扣减 + 折叠滚动列表）

- **实测依据**：上游 `quota/summary` 原始响应带有官方字段 `quota_remaining_amount`（剩余积分总额，如 `"489"`）与 `quota_blance_usage`（按「赠送」等分类的用量）。实测跑一轮极小 CLI 对话（回复「好的」）后，账户 `used_amount` 立即从 `6,010` 变为 `6,011`、`quota_remaining_amount` 从 `490` 变为 `489`——**积分按整数实时扣减入账**，CLI `result` 事件本身不含扣费字段，因此「调用前后账户剩余积分差值」是精确口径。
- **解析增强**：`doubao-quota.ts` 解析 `remainingPoints`（`quota_remaining_amount`）与 `balanceUsage`（`quota_blance_usage`）；`/quota` 视图增加 `remainingPoints`，前端积分胶囊与弹层主数字优先使用官方 `remainingPoints`。
- **账本与零延迟记账（`src/doubao-points-ledger.ts`）**：`PointsUsageLedger.begin()` 在 `chatImpl` 发起时并发启动「调用前读余额」（绕过 5 分钟缓存：传显式 `credentials` 给 `fetchQuota` 直走 `readQuota`），由于模型调用本身数秒，前置读取早已完成，不增加 TTFT；`complete()` 在 SSE `res.end()` 或非流式 `writeJson` **之后**后台执行「调用后读余额」并计算 `max(0, before - after)` 入库（测试验证后置读余额挂起时 HTTP 响应已正常返回）。失败轮次、用户取消/断开调用 `discard()` 不记录。环形缓冲上限 100 条，按 `model` 汇总次数与积分供前端排序展示。仅内存态，随进程重启清零。
- **路由**：`GET/POST /plugins/dsh-connect-doubao/points-usage`（与 `/quota` 同一 `guard` 回环/来源/写头校验；GET 读账本，POST `{action:'reset'}` 清空账本），在 `index.ts` 的 `ctx.inject(['webServer'])` 中随其他路由一起挂载与释放。
- **前端展示（`DoubaoPointsControl.tsx`）**：积分弹层内新增「对话模型调用消耗」折叠区（标题右侧汇总 `{次数} 次 · 共耗 {总积分} 积分`，点击折叠/展开，默认展开）。展开后包含各模型汇总小标签、**可上下滚动的明细列表**（`max-height: 180px; overflow-y: auto`，最新在最上，每行显示模型名、`-X 积分`、时间、耗时秒数、输入/输出估算 token）以及「清空消耗记录」按钮。弹层打开期间每 5 秒轮询一次本地内存路由（不请求上游额度接口），点顶部「刷新」同时刷新余额与消耗列表。多语言 `points.*` 键 zh/en 同步。

### 自动签到核查与加固（2026-12-29）

- **只读实机核查**：活动 `pc_incentive_task_mvp_v3` 仍有效，签到/详情纯 Cookie HTTP（aid `497858` web 身份）正常；用户本地 `settings.json` 中 `autoCheckin: true` 已开启，且当天已签到（连续 2 天、累计 38 天，今日奖励 200 积分）。Windows 计划任务中无残留 `DoubaoDailySignin`（仅豆包官方升级任务）。
- **核查发现并修复的 6 个隐患**：
  1. **自动签到黑盒不可见**：原 `DayState` 只在内存、无路由暴露。现 `/checkin` GET/POST 响应附带 `auto`（`enabled/date/attempts/lastAttemptAt/done/outcome/reason`），卡片在开关下方显示真实状态（今日已由自动签到完成 / 今日已签到 / 今日尚未执行 / 已尝试 N 次待 1 小时重试 / 失败原因红字提示补签），并新增「刷新签到状态」按钮（**不在卡片加后台轮询**，守住 `client-card-states.test.ts` 的「打开时读取、按需刷新」契约）。
  2. **重试耗尽结算 bug**：原 3 次失败后还要多等 1 小时才标 `done` 且 `outcome=null`。现第 3 次失败当场 `settle('failed', reason)`，`onSettled` 日志也附带失败原因。
  3. **手动签到后调度器整点补发**：手动 `POST {action:'signin'}` 成功后调用 `autoCheckin.markSigned(outcome)` 同步当天 `done=true`，不再到点重复打接口。
  4. **网络请求无超时**：`postCampaign` 加 `AbortSignal.timeout(15_000)`（`CAMPAIGN_TIMEOUT_MS`），`doubaoSignin` 捕获网络/超时异常返回结构化 `reason: 'network_error'`（卡片显示本地化「网络不可达」，调度器按小时重试而非卡死 `running` 5 分钟）。
  5. **登录失效码漏判**：`classify` 补认 `710012001` 为 `login_expired`（与 `doubao-quota.ts` 一致；`710022004` 保留文案判断，避免把单纯频控误判为必须人工滑块而停止当天重试）。
  6. **跨重启/热载次数清零与重复请求**：`DayState`（含 `reason`）原子持久化到 `~/.dsh/dsh-connect-doubao-autocheckin.json`（仅生产默认 `signin`/`now` 下默认开启；任何注入测试接缝默认纯内存，显式传 `stateFile` 可指定路径），重启/HMR 后保留当天尝试次数与 `done` 状态；启动后默认 3 秒（`initialDelayMs`）做一次首次补检，无需干等首分钟。

### 模型倍率（`rate`）数据管道

- **能否拿到**：可以。`doubao model list --json` 只返回 `id/name/efforts/default_effort` 不含倍率，但模型菜单 `menuConfV2` 的 `tag_list` 里有官方倍率标签原文（本地 `DoubaoWork`/`Doubao` `Preferences` 的 `frontend-request-cache` → `*BriefListRequestCache*` 键，纯本地文件读取、60s memo，不发额外网络请求）。
- **解析规则（`rateFromTagList`）**：匹配 `tag_list` 中首个含 `\d+(?:\.\d+)?\s*[xX]` 的标签。纯倍率（如 `0.65x`、`0.76X` 归一化为 `0.76x`）→ `{ text, kind: 'ratio' }`；带前缀/后缀活动文案（如 `限时优惠 0.05x`、`1214 更新 0.01x`、`新上线 0.08x`、`即将下线 0.65x`）→ `{ text: 原文, kind: 'promo' }`；非倍率文案（如 `小额免费`）→ `undefined`。
- **目录挂载**：`readUpstreamMenuMeta()` 一次读取同时产出 `windowMap` 与 `rateMap`；`toCliModelInfoList` 第 3 参数接收 `rateMap` 填入 `DoubaoModelInfo.rate`；`liveCliModels()` 在命中内存缓存时也用 `hydrateModelRates` 按最新 `rateMap` 刷新 `rate`，避免 10 分钟模型 ID 缓存期间促销倍率变化不生效。`/catalog`（`doubaoCatalogEntries`）自动携带 `rate`，前端模型下拉选项行与设置卡片模型清单自动显示完整倍率标签；模型选择器触发按钮（`placement === 'trigger'`）通过 `triggerRateText` 显示紧凑数字倍率（如 `0.01x`，避免长促销文案撑宽按钮），悬停 tooltip 显示完整原文。对话框工具栏 `conversation.input.right` 保持积分余额显示不变。

- **`conversation.input.model.label` 槽位竞争说明（重要）**：该槽位为 `kind: 'single'`，宿主 `dsh-client-ui-slots` 规则是 **priority 数值最小者胜出**（同 priority 抛冲突；`entriesOfSlot` 只返回胜出者），沙箱/其他插件可能以 `-105` 等负优先级占据（本次实测现场即被 `priority: -105` 占据导致我们原先 `priority: 30` 被静默遮住）。现插件以 `priority: -1000`、`registrant: 'dsh-connect-doubao'` 注册，并采用**非破坏组合**：在 `inject` 中捕获当前最低优先级的原胜出组件作为 `PrevLabel`（过滤掉 `registrant === 'dsh-connect-doubao'` 防热载自递归）及其 `PrevInject`，`DoubaoModelOptionLabel` 对非豆包模型用 `createElement(PrevLabel, { provider, model, placement, selected, ...PrevInject })` 原样委托给原组件（已实测 WorkBuddy `Kimi-K3.2-Flash · x0.10` 完整保留），豆包模型才渲染我们的倍率标签。积分胶囊 `doubao-points` 已实测在 `conversation.input.right` 槽位账本中（与 `dsh-tokenbank`、`dsh-connect-workbuddy` 并列），仅当前模型属于豆包 provider 时显示。

### 模型与推理强度
- 目录来自 `doubao model list --json`（当前账号 20 个模型）加 `image-gen` 别名（共 21 个条目），缓存在 `~/.dsh/doubao-cli-models.json`。
- 每个模型只声明自己的 `efforts`（映射为 `低/中/高/极高/最高`），`doubao-adapter.ts` 按各模型梯级生成 pi-ai `thinkingLevelMap`；CLI 端再把 `low/mid/high/xhigh/max` 映射为 `low/medium/high/xhigh/max`，不在该模型声明列表内的档位自动钳制到最接近的已支持档位，避免 `invalid_arguments`（退出码 2）。
- 旧 key 兼容：`0` → `seed-lite-7b`、`3` → `4`、`5` → `seed-2-2-preview`。同时修复了 `toDoubaoLevel` 原先漏接 `'mid'` 导致中间档被丢弃的问题。

### 多轮与工具模拟
- shim 的 `ConversationStore` 记录上一轮 `result.session_id`；续聊时传 `--resume <session_id>` 且只发增量消息。若上游会话已被删除（`712017001` / 数据不存在），自动以 `fallbackPrompt`（全量历史提示词）新开会话重试一次，不丢这一轮。
- 工具模拟沿用 `buildToolContract` / `parseToolCalls`（`doubao-tool` 围栏），`cliChat` 在含围栏契约的提示词末尾追加「禁止调用 CLI 自带本地 Bash/文件工具」约束，子进程 cwd 固定在隔离目录 `~/.dsh/doubao-cli-workspace`（含说明用 `AGENTS.md`），权限 `--permission-mode ask_always`。
- **工具契约按需发送（减少豆包客户端历史刷屏）**：`SessionState.contractHash` 记录当前线程已收到的工具契约指纹。只有新开会话（首轮）或工具列表发生变化（哈希不一致）时才把完整工具 schema 契约拼进提示词；续聊轮只发增量消息加一行短提醒（约 40 字），但 `emulate` 工具围栏解析始终开启，`resolveChatUsage` 也只统计本轮真正发送的契约部分。

### 生图（三级链接提取，优先无水印原图）
云端 `image_gen` 工具返回的原始图片 URI 是 `<uri>https://aka.doubaocdn.com/s/...</uri>`（GET 302 到 `~tplv-...-image.image` **无水印原图**），而模型最终文本里包的是 `<RichMediaCard>` 富媒体块 —— `stream-json` 会滤掉富媒体块或只渲染带水印模板 `cgen_lwm3`（右下角「豆包 AI 生成」）。因此 `runCliImageTurn` 按三级顺序提取并下载验证：

1. **本地会话轨迹 `<uri>` 短链**：读取 CLI 本地 `%LOCALAPPDATA%\doubao_cli\agent_mode\**\ .sessions\<sessionId>\**\trajectory.jsonl` 中的 `<uri>` 标签与 `aka.doubaocdn.com` 短链（纯本地只读、零推理消耗、无水印）；
2. **stream-json 文本与事件中的链接**：优先短链后 CDN 直链；
3. **官方 `doubao --export <sessionId>` 兜底**：前两级都拿不到可下载图片时执行（官方只读导出本地历史，不产生推理费用）。

下载统一用 **GET**（短链不支持 `HEAD`），校验图片魔数/Content-Type 且 >10KB，并按内容 SHA-256 去重；返回给 shim 后由 `imageMarkdownLocal` 下载到 `~/.dsh/doubao-images/` 并以本地路径 Markdown 嵌入。caption 会剥掉 `<RichMediaCard>`、图片 Markdown 链接与原始短链。

## 验证结果（清理完成后）

- **`npm run check` 全绿**：双端 typecheck + `tsdown` 干净构建 + **28 个测试文件 / 281 个测试全部通过（约 3.5s）** + locale 字面量校验（162 键）。老方案测试已删除，新增 `tests/cli-upstream.test.ts` 与 `tests/cli-integration.test.ts` 覆盖假子进程 NDJSON 解析、`--resume` 与死会话兜底、工具围栏隔离、纯图片块/`<uri>` 轨迹/`--export` 三级兜底、无 Cookie 直通、额度耗尽 429 预检等。
- **产物零老端点**：`src/` 和 `lib/` 中 `www.doubao.com/chat/completion` 匹配数为 **0**；`lib/index.js` 不再导出 `streamChat` / `buildChatBody` / `liveModels`。
- **真实 `LlmRuntime` 端到端（`node scripts/verify-cli-live.mjs`）7 项全过**：
  - 模型目录 21 个条目；
  - 多轮续聊 `--resume` 准确回答暗号 `8866`；
  - 工具调用两轮闭环：第 1 轮返回 `get_magic_number` 调用，回填结果后正确回答 `31415`；
  - `image-gen` 40.5s 出无水印 1536×1536 插画并落盘本地；
  - `/quota`（`ok: true`，套餐与可用额度正常）、`/checkin`（`state: signed`，连续 2 天、累计 38 天、累计 11400 点）、`/cli`（`loggedIn: true`）三个路由只读调用全部通过。
- **MCP 联动**：根目录 `doubao_mcp.py` 也已重写为纯 CLI（工具 `doubao_generate_image` 与 `doubao_chat`），已在会话内热重载并实测生图（37.7s 无水印出图）与多轮对话续聊（准确回答上一轮暗号）。
- **宿主热载**：当前 `desktop` profile 通过软链挂载本仓库；修改后 `npm run check` + `plugin_manager` `set_plugin`（`target: "include:dsh-connect-doubao"`, `enabled: true`）触发 `hmr.reconcileProfile()` 热载，无需重启 DSH 主进程；条目保持 `active`，`/cli`、`/quota`、`/checkin` 路由在线。浏览器端若仍是旧卡片，重开设置卡片或 `Ctrl+R` 刷新加载新 `lib/client.js`。

## Phase 1–4 全面能力与交互升级（2026-12-30）

在纯官方 CLI 架构之上，插件补齐了上游 `doubao` CLI（v2.42.1）全量能力、原生 DSH Agent 工具矩阵、DSH 0.4 安全准入、双主题高精度 UI 与对话框三层渐进交互体系：

- **安全准入与持久化账本（Phase 1）**：
  - 所有插件 HTTP 路由声明 DSH 0.4 `auth: 'required'`，并在 `guard()` 软接 `ctx.connection.admit` 准入校验；回环 Host/Origin 与写请求 `x-dsh-doubao-write` 守卫保持不变。
  - `PointsUsageLedger` 支持跨重启原子落盘（`~/.dsh/dsh-connect-doubao-points-ledger.json`，7 天保留、最多 300 条），新增当日调用次数与积分汇总（`todayCalls` / `todayMeasuredPoints`）。
  - 新增 `GET/POST /plugins/dsh-connect-doubao/acp-pool` 实时查看与释放 ACP 热会话池。
- **上游 31 项官方在线技能、原生 DSH 工具与通用多模态产物（Phase 2）**：
  - `src/doubao-skills.ts`：封装 `doubao skill list [--skill-dir ...] --json`，映射全部 31 项官方在线技能至 7 个能力分组（默认安全开放：`creative` / `mediakit` / `office`；高权限按需开启：`lark` / `browser` / `cron` / `giftcard`）并分离本地用户技能。
  - `src/doubao-artifacts.ts`：通用多模态产物落盘引擎（图片 PNG/JPG/WebP/GIF、视频 MP4/WebM/MOV、音频 MP3/WAV/M4A/OGG、办公文档 PPTX/DOCX/PDF/XLSX、网页 HTML/SVG），支持魔数校验、SHA-256 去重、`targetDir` 复制与 14 天自动清理。
  - `src/doubao-dsh-tools.ts`：通过软注入 `ctx.inject(['tools'], ...)` 向 DSH Agent 动态注册最多 10 个豆包原生工具（`doubao_generate_image` / `doubao_generate_video` / `doubao_generate_music` / `doubao_visualize` / `doubao_mediakit` / `doubao_office_doc` 以及按需开启的 `doubao_lark_action` / `doubao_browser_agent` / `doubao_cron` / `doubao_redeem_gift_card`），让任意模型（DeepSeek / Claude / GPT 等）在 DSH 内直接调用豆包云端能力；礼品卡工具强制两步确认（默认仅查询，必须显式 `confirm: true` 才兑换）。
  - `src/doubao-tasks.ts` + `/tasks`：追踪长耗时上游任务进度（支持 `AbortController` 一键中止）以及 Plan 审批 / Goal 状态。
- **ACP 进阶能力、跨设备云端会话与运维控制（Phase 3–4）**：
  - `src/doubao-acp-pool.ts`：支持 `--skill-dir` 自动透传、`session/set_mode`（`default` / `plan`）、并捕获上游 `available_commands_update` 动态指令清单。
  - `src/doubao-cloud-sessions.ts` + `/cloud-sessions`：封装 `--list --json`、`--export`（Markdown 摘要直插对话框）、`rename`、`delete --yes` 以及 `--approve-plan` / `--revise-plan` / `--delete-goal`。
  - `src/doubao-service.ts` + `/system`：封装 `--service-status` / `--service-start` / `--service-stop` / `--service-restart --yes` 与一键健康诊断（版本、鉴权探测耗时、后台服务与 ACP 热池报告）。
- **UI 美学与对话框三层小卡片（UI Redesign）**：
  - **品牌图标与双主题精密仪器风格**：通过 `settings.section.icon` 注入纯内联 SVG 豆包导航图标（`DoubaoNavIcon`），全量使用 `--dsw-*` + 安全 fallback，自动适配 DSH 亮/暗双主题，零裸十六进制色值与外部图标依赖。
  - **4-Tab 设置控制台（`DoubaoQuotaCard`）**：顶部 Bento 摘要头 + 4 个分段页签（`概览与额度` / `模型与倍率` / `能力与偏好` / `登录与运维`），维持挂载只读零轮询契约，Tab 3/4 的技能清单、云端会话与服务诊断均为按需懒加载。
  - **对话框三层渐进交互**：
    - **L1 胶囊（`conversation.input.right`）**：豆包模型下显示热池绿点 + 金色积分数字 + 未签到小红点；非豆包模型**默认完全隐藏**，设置项开启 `showNonDoubaoTrigger` 后显示 `28×28` 极简豆包图标直达能力页。
    - **L2 3-Tab 悬浮小卡片**：支持 Pin 钉住、卡片内一键签到、双段额度条、额度消耗滚动明细、2×3 快捷能力模板（点击自动填入输入框，零误扣积分）、动态 ACP 快捷指令，以及热池监控与最近云端会话一键导入摘要。
    - **L3 条件上下文条（`conversation.input.above`，`DoubaoContextBanner`）**：空闲时返回 `null`（零占位），仅在有长耗时任务、Plan 待审批、Goal 进行中或余额 ≤ 5% 告急时渲染 32px 单行精简条。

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

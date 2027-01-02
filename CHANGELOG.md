# 更新记录

本文件记录每个发布版本对用户可见的变化。版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

---

## 3.2.0 — 2027-01-02

> **双向同步自动压缩、低延迟提速与默认共享后台服务版**：打通 DSH 与官方豆包 CLI 的双向自动上下文压缩同步，解决长对话两端状态漂移与重复压缩；全面治理首轮大契约体积、模型原生工具错调死循环、PTC 空转、DPAPI 同步阻塞与进程误杀等耗时瓶颈；新增默认自动开启豆包 CLI 共享后台服务及设置开关，显著缩短首字与多轮响应延迟。`engines.dsh` 与 `peerDependencies` 兼容范围保持不变。

### DSH ⇄ 豆包 CLI 双向同步自动压缩

- **对齐上游 `memory_profile` 主动触发压缩（`src/doubao-compaction-sync.ts`、`src/doubao-catalog.ts`、`src/doubao-cli-models.ts`）**：从本地 `menuConfV2` 读取各模型 `total_window_size` 与 `memory_profile`（如 `300k_230`、`256k`），软注入 `ctx.compaction` 与 `ctx.tokenMeter`；在 `agent/pre-step` 按扣除 CLI 隐藏上下文开销（系统提示、内置工具与技能等）后的对齐阈值主动触发 `compactRegion`，避免 CLI 先行独自压缩导致两端失步或二次压缩（尊重用户关闭 `compaction-basic` 的 `auto` 设置）。
- **DSH → CLI 热会话原地 `/compact` 切段（`src/doubao-adapter.ts`、`src/doubao-shim.ts`、`src/doubao-acp-pool.ts`、`src/doubao-session.ts`、`src/doubao-tokens.ts`）**：适配器透传 `x-dsh-doubao-purpose: compaction`，shim 对压缩摘要请求自动跳过工具契约模拟并复用热 ACP KV 缓存加速生成摘要；DSH 提交 `compaction/end` 后，插件向同一热 ACP 会话执行 `/compact`（零 LLM 推理消耗切换服务端上下文段），保留同一常驻进程与同一云端会话并在下一轮为 `carry` 预留字节/码点余量；失败或不支持时自动回退为淘汰重建。
- **CLI → DSH 上游压缩感知与用量校准（`src/doubao-acp-pool.ts`、`src/doubao-cli-transport.ts`、`src/doubao-shim.ts`）**：监听官方 CLI 自动压缩信号（`MemoryEventTool`、`compaction_update`、`compaction_summary_chunk` 与 `usage_update`）；检测到 CLI 先行压缩后立即失效 `contractHash` 防止工具契约丢失，在本轮空闲或下一工具步前同步触发 DSH 压缩并执行 `/compact` 对齐两端，同时以实测 `totalUsed` 校准 `TokenMeter`。

### 调用提速与低延迟优化

- **工具契约大幅压缩与缓存复用（`src/doubao-tools.ts`、`src/doubao-shim.ts`）**：新增 `compactToolParameters`，工具数量 `> 12` 时剥离 `$schema`、`additionalProperties`、`title`、空 `required` 与冗长参数描述（保留完整工具名、参数键、类型、`enum`、嵌套结构与必填项），实测 96 工具契约体积由 `89,974` 字符降至 `33,493` 字符（**-62.8%**）；新增 4 槽位 `toolContractCache` 避免热续聊重复构建与哈希计算（PTC `run_code` 保持原样）。
- **阻止原生工具错调空转 + 只读工具同轮并发（`src/doubao-tools.ts`、`src/doubao-cli-upstream.ts`、`src/doubao-shim.ts`）**：在首轮契约、CLI 提示与热续聊提示中强化「最高优先级调用协议」，明确禁止通过豆包原生 function calling / `tool_calls` 误调 DSH 工具（消除反复触发 `Function(<工具名>) not found` 的几十秒空转）；同时放开多个互不依赖的只读工具同轮并行输出多个 `doubao-tool` 围栏或 JSON 数组（写文件、编辑与命令执行仍保持一次一个及改后重读）。
- **PTC 空转 3 次快速熔断（`src/doubao-acp-pool.ts`）**：新增 `PTC_MAX_CONSECUTIVE_NOT_FOUND = 3`，检测到连续 3 次 `Function(run_code) not found` 且零正文输出时立即 `session/cancel`、淘汰会话并返回切换 `standard` 的明确提示，不再白等数十秒。
- **单进程回收 ACP Worker，不误杀共享后台服务（`src/doubao-cli-process.ts`、`src/doubao-cli-upstream.ts`）**：新增 `killCliAcpProcess`，淘汰 ACP 会话时仅关闭 stdin 并终止 `acp serve` 前端进程，不再执行 `taskkill /T /F` 树杀，避免误杀共享 `doubao --type=service` 守护进程导致下一轮 3~12 秒冷重启。
- **消除 DPAPI 同步阻塞并收紧预检超时（`src/doubao-auth.ts`、`src/doubao-account-http.ts`、`src/doubao-quota.ts`、`src/doubao-turn-meter.ts`）**：DPAPI 凭据内存缓存 TTL 由 10 分钟延长至 **60 分钟**；新增非阻塞 `saveBrowserCredentialsAsync` / `persistRenewalsAsync`，后台 Cookie 续期落盘不再卡住流式事件循环；轮次额度预检超时上限由 15 秒收紧至 **3.5 秒**（`PREFLIGHT_QUOTA_TIMEOUT_MS`）。

### 默认自动开启豆包 CLI 共享后台服务

- **启动自动拉起与并发去重（`src/doubao-service.ts`、`src/shared/settings.ts`、`src/doubao-config.ts`、`src/index.ts`）**：新增默认开启的 `autoStartCliService` 配置项与 `ensureCliServiceRunning` 状态机；插件加载、CLI 登录完成或开关由关切开时，在后台非阻塞检查 `doubao --service-status`，若未运行则自动执行 `doubao --service-start` 消除每次新会话的冷启动耗时。并发调用共享单次启动流程，显式「停止/重启服务」可安全取消在途自动启动，插件卸载时自动中止子进程；也支持通过环境变量 `DSH_DOUBAO_DISABLE_AUTO_SERVICE=1` 禁用。
- **设置页可视化开关（`src/client/DoubaoSystemTab.tsx`、`src/client/DoubaoCardSettings.ts`、`src/client/contract.ts`、`src/client/locales.ts`）**：在「登录与运维 → CLI 共享后台守护服务」新增默认勾选的「启动时自动开启共享后台服务」开关，从关闭切回开启且服务未运行时直接拉起并刷新 PID 状态。

### 验证

- 新增 `tests/compaction-sync.test.ts`、`tests/latency-optimizations.test.ts`、`tests/cli-service-autostart.test.ts`，并更新 `tests/client-system-tab.test.ts`、`scripts/package-turn-probe.mjs` 与 `scripts/dsh-compat-probe.mjs`；Windows x64 下 `npm run check:release -- --strict-git` 全项通过（**69 个测试文件 / 1,126 条测试通过**，390 键中英双语校验、DSH 0.3 / 0.4 兼容与打包安装验证均通过）。

---

## 3.1.0 — 2027-01-01

> **图片附件读图与工具调用恢复增强版**：吸收社区 [#76](https://github.com/Wahwayhale/dsh-connect-doubao/pull/76) 与 [#77](https://github.com/Wahwayhale/dsh-connect-doubao/pull/77)（感谢 [@IosephusChen](https://github.com/IosephusChen)）并补齐边界修复。开启工具模拟发送图片时不再陷入 `read_image` 死循环，同时保留项目工作区读图与第三方视觉插件；模型漏写 `doubao-tool` 开围栏反引号或尾部多出闭合围栏时也可稳定恢复且不破坏正文与流式输出。`engines.dsh` 与 `peerDependencies` 兼容范围保持不变。

### 图片附件与工作区读图

- **明确指引 CLI 自带 `Read` 读暂存图（`src/doubao-image-input.ts`、`src/doubao-cli-upstream.ts`）**：`formatImageNote` 与 `cliToolNote` 明确要求对已暂存或随消息附带的图片直接调用豆包 CLI 自带的 `Read` 工具读取，不再通过 `doubao-tool` 围栏或重复调用 DSH `read_image`；同时保留通过 DSH `read_image` 读取用户项目工作区图片、待结果暂存后再用 CLI `Read` 查看的两跳路径。
- **精准拦截暂存图死循环，保留工作区与第三方插件工具（`src/doubao-tools.ts`、`src/doubao-shim.ts`）**：保留 `read_image`、`view_image` 与 `read_media` 在工具契约中的正常声明（不误伤 `dsh-eyes` 等第三方视觉插件，也不会把 `[run_code, read_image]` 误判为 PTC 或影响用量统计）；在 `parseToolCalls` 解析阶段仅拦截指向插件暂存目录（含绝对路径、`file://`、`uploads/...`、24 位哈希暂存名）或当前内联图片 `Normalized copy` 路径的冗余 `read_image` / `read_media` 调用，并返回直接指向 CLI `Read` 的提示。已卸载（offloaded）的历史图片与项目工作区图片仍可正常调用 `read_image`。

### 模拟工具调用恢复与流式过滤加固

- **恢复裸 `doubao-tool` 标记与尾部多余围栏（`src/doubao-tools.ts`、`src/doubao-cli-transport.ts`）**：`parseToolCalls` 支持识别行首省略开围栏反引号的 `doubao-tool` + JSON 对象/数组调用（有无结尾 ```` ``` ```` 均可）；`parseCallJsonList` 容忍显式围栏体尾部多出的一行闭合反引号（如 `JSON + "\n````"`）。`ptcReplyText` 同步识别无反引号的裸 `run_code` 恢复调用。
- **流式过滤与 Markdown 代码块边界修复**：
  - `incompleteBareToolStart` 兼容行尾 `\r`，修复 Windows CRLF（`\r\n`）在 `\r` 与 `\n` 之间切分或逐字符流式输出时泄漏 `doubao-tool` 与工具 JSON 的问题；
  - `findNextBareToolFence` 仅消费紧随 JSON 之后的独立闭合围栏，不再误吞后续 Markdown 代码块（如 ```` ```ts ````、```` ```json ```` 或下一段代码块）的开头反引号；
  - `findBareToolOpen` 完整解析时跳过外层 ```` ``` ```` / ```` ```` ```` / `~~~` 代码块及行内紧贴代码块内的示例，避免普通说明文档里的 `doubao-tool` 被误执行；`findJsonValueEnd` 同步跳过 `//` 与 `/* */` 注释。

### 验证

- 新增并更新 `tests/image-tool-read.test.ts`、`tests/tools.test.ts`、`tests/incremental-stream.test.ts` 与 `tests/ptc.test.ts` 回归用例；Windows x64 下 `npm run check:release -- --strict-git` 全项通过（**66 个测试文件 / 1096 条测试通过**，388 键中英双语校验、DSH 0.3 / 0.4 兼容与打包安装验证均通过）。

---

## 3.0.0 — 2026-12-31

> **架构大重构**：把 CLI 通信、对话与工具处理、图片交付、积分计量和设置页拆成独立模块。对用户最直接的变化是：开启工具模拟也能边生成边读，取消排队不会打断其他对话，图片工具只有在拿到新图后才报告成功。

### 从 2.0.2 升级前请留意

- **模型选择器只显示已勾选的模型**：保存过非空列表后，新发现的模型不再自动加入选择器。如果旧模型均已下架，请在「模型与倍率」刷新并重新勾选，或清空勾选以显示全部。该设置不限制已有会话继续使用仍可用的模型。
- **内嵌图片按宿主预算校验**：单张解码后最多 **768 KiB**，单次请求最多 50 张，Base64 合计不超过 20 MiB。历史消息和重复图片也会计入，超限时整个请求返回 HTTP 413。请先压缩图片或精简历史；Seedream 改图仍最多使用 10 张参考图。
- **数据目录**：插件设置、浏览器登录数据、CLI 工作区、模型缓存、签到记录、积分账本、云端会话关联和图片等统一跟随 `DSH_HOME`，默认仍为 `~/.dsh`。更改后请重启 DSH；旧文件不会自动迁移。感谢 [@Zeyu66666](https://github.com/Zeyu66666) 在 [#73](https://github.com/Wahwayhale/dsh-connect-doubao/pull/73) 提供的修复。
- **兼容范围不变**：仍支持 Windows x64 上的 DSH 0.3 / 0.4，`engines.dsh` 和 `peerDependencies` 的版本范围不变。同步删除云端会话默认关闭，未指定生图调度模型时沿用原有选择。

### CLI、流式对话与工具执行

- **拆分 CLI 通信层**：进程与工作区、模型发现、请求队列、ACP 与命令行传输分别管理。取消排队中的请求会直接移出队列。只有 ACP 尚未输出或执行工具且错误允许回退时，才会用 `-p` 重新发起。
- **增量输出**：收到上游推理或正文片段就通过 SSE 转发，不再因开启工具模拟而等待整轮结束。疑似工具调用的片段暂存至解析完成，避免把半截参数交给宿主。统计卡片分开展示排队、执行、后处理与发送耗时。
- **续聊隔离**：按实际交付的历史消息校验上下文。宿主提供会话 ID 时，即使开场白相同也能区分不同会话；编辑或回退历史后不再沿用不匹配的云端线程。
- **长任务恢复**：ACP 和 `-p` 下的每个 CLI 工具默认最多运行 2 小时，超时后释放队列且不自动重发。整轮对话仍不设总时限。可通过 `DSH_DOUBAO_TOOL_TIMEOUT_MS` 调整，设为 `0` 关闭单工具时限。仅关闭空闲超时不会关闭单工具时限。
- **工具结果**：没有调用 ID 的工具也受超时保护。ACP 与 `-p` 按完整记录读取分片结果，单条超过 16 MiB 时明确报错，不再截断后重试。
- **PTC 工具调用**：仅声明 `run_code` 时，首轮与续聊都使用 DSH 专用工具契约。遇到 `Function(run_code) not found` 会提示切换至 `standard`，不会自动重放。普通 JSON 示例不执行，同轮出现多个不同程序时拒绝调用。

### 图片、技能与积分

- **生图调度文本模型**：在「模型与倍率」单独选择处理生图指令的文本模型，适用于 `image-gen` 和 `doubao_generate_image`。不会更改聊天模型或 Seedream 版本。选定模型下架或无法核实时停止提交，不静默改用其他模型。
- **图片交付**：拆分参考图识别、下载校验和文件保存。过滤上传回显和已识别的参考图；仅收到文字说明或下载失败时，原生图片工具不再把任务标为成功，也不会自动再生成一次。
- **技能目录**：按当前 CLI 账号发现技能，保留 7 个权限分组，最多提供 10 个原生工具。缺少对应技能时工具可能不再显示，默认模式不可用时需显式指定可用模式。额外技能目录按真实路径去重，跳过失效或不可访问的目录。
- **回复与记账**：流式和非流式响应都等到本地写完才更新成功统计与续聊记录。写入中断或最后一次写入超过 30 秒时不再误报成功；上游已成功的调用仍只记账一次。
- **积分明细**：区分测得零扣减与无法计量。余额读数矛盾、赠送额度变化或并发消耗无法归属时显示 `--`，不再按零积分计入汇总。

### 设置页、云端会话与登录

- **拆分设置页和小卡片**：四个标签页分别管理界面，模型目录、任务、热池、签到和积分使用独立状态模块。前后端共享路由、设置字段和默认值。模型目录刷新失败时保留勾选草稿，保存时核对当前账号可用模型。
- **云端会话**：新增默认关闭的「同步删除豆包云端会话」。开启后只关联新建会话；宿主确认永久删除后，核对 CLI 账号和关联再删除。归档、关闭窗口及释放会话不会触发删除。
- **切换 CLI 账号**：重新扫码时，设置页和已固定的小卡片会隐藏旧会话、统计与热池信息，取消尚未完成的摘要导入。切换普通标签页仍保留编辑草稿。
- **设置面板**：统计清零不再被较早的刷新请求覆盖。云端摘要分别提示已填入、已复制或操作失败；列表、重命名和删除失败时保留原数据，方便重试。
- **对话框小卡片**：导入摘要期间锁定所有导入按钮，避免重复插入。积分账本清空经刷新确认后，新增消费不会再显示上次清空失败的提示。
- **签到**：手动或自动签到遇到 `710010702` 后，当天不再自动重试，也不再提示点「立即签到」补签。请在豆包官方客户端签到后刷新卡片。签到状态按账号和北京时间日期隔离。
- **设备信息**：移除旧版随包分发的固定设备标识。额度与账号查询优先使用登录时记录的浏览器信息；没有浏览器记录时只使用本机可读取的设备标识，缺失时不再代填。
- **Windows 登录凭据**：DPAPI 主调用和备用调用共用 15 秒超时。辅助进程只搜索 Windows PowerShell 自带模块，避免大量第三方模块拖慢登录。超时后不再立即重复解密，额度和签到会提示稍后重试，自动签到不再把本机超时当作登录过期。感谢 [@Zeyu66666](https://github.com/Zeyu66666) 在 [#74](https://github.com/Wahwayhale/dsh-connect-doubao/pull/74) 提供的修复和回归测试。

### 发布验证

- 新增 Windows 双版本 CI 和严格发布检查。除了类型检查、测试与构建，还会在 DSH 0.3 / 0.4 验证插件加载与卸载，并离线安装实际 npm 包，用模拟 ACP 进程验证流式对话、取消、超时恢复和记账。

---

## 2.0.2 — 2026-12-30

> **稳定性与大型任务专项修复版**：重点解决用户集中反馈的「工具调用频繁未授权/校验失败、大型项目验证跑几分钟就断、300K 上下文几次就满、ACP 会话丢失」问题，并吸收社区 PR #69 修复 `doubao_*` 原生工具的 JSON Schema 参数声明（关闭 #70）。`engines.dsh` 与 `peerDependencies` 范围保持不变。

### 1. 长耗时任务与大型项目验证不再中途断连

- **取消单轮总时长硬上限（`src/doubao-acp-pool.ts`、`src/doubao-cli-upstream.ts`）**：`ACP_TURN_MAX_MS` 与 `CLI_CHAT_MAX_TURN_MS` 默认设为 `0`（不限制总时长）；手动点击「停止」或关闭会话仍立即生效（`AbortSignal` 15 秒优雅取消兜底）。
- **空闲超时放宽至 30 分钟且支持自定义**：无输出空闲看门狗默认由 4–5 分钟放宽至 **30 分钟（`1,800,000` ms）**，支持环境变量 `DSH_DOUBAO_IDLE_TIMEOUT_MS` 覆盖（设为 `0` 表示完全不限空闲时间）。同时新增 `onActivity` 全链路活跃度回调，工具进度/ACP 更新与每 15 秒 SSE `: keepalive` 心跳共同防止宿主与代理层误杀连接。
- **工具执行期间豁免空闲超时**：ACP 与 `-p` 流式路径跟踪正在执行的工具调用（`tool_call` / `tool_use`），当 CLI 内部执行测试、编译或构建等长耗时命令时自动暂停空闲计时，工具结束后恢复。
- **ACP 超时竞态修复**：超时触发时先 `reject` 再发送 `session/cancel`，避免 CLI 秒回 `stopReason: "cancelled"` 把明确的超时错误覆盖成普通取消而触发错误重试。

### 2. 工具调用容错、精准诊断与自纠错（关闭 #70，含 PR #69）

- **原生 `doubao_*` 工具参数发布标准 JSON Schema（PR #69，贡献者 @xiajuxuanran）**：新增 `compileDshToolParameters()` 将参数声明编译为 `{ type: 'object', properties, required }` 标准 JSON Schema，修复严格 OpenAI 兼容网关 / 模型网关报 `400 invalid_request_error` 的问题。
- **宽松 JSON 解析与防围栏误截断（`src/doubao-tools.ts`）**：自动修复尾逗号、`//` 与 `/* */` 注释、单引号/全角引号及字符串内裸换行/制表符；优化闭合围栏查找，避免代码中混入裸换行后被内嵌 ```` ``` ```` 提前截断。
- **工具名智能容错与 schema 校验透传**：工具名支持忽略大小写与长度 ≥ 4 的唯一 1 步编辑距离容错；`additionalProperties: false` 多余字段与 `required` 缺失不再被桥接层直接吞掉，透传给 DSH 宿主校验并把具体错误回传给模型实现同轮自纠错（仍严格拦截未声明工具与参数非对象）。
- **精准失败原因与调试日志**：失败提示保留 `工具调用未执行：` 前缀并写明具体原因（未声明工具名+可用工具列表 / JSON 解析失败原因 / 非对象 / 类型不符）；支持 `DSH_DOUBAO_DEBUG_TOOLS=1` 记录至 `~/.dsh/doubao-tool-reject.log`。
- **续聊防漂移与大文件分块指引**：续聊提示附带精简可用工具名列表（`buildToolContinuationNote`）；工具契约引导大文件/测试文件分块写入。

### 3. 上下文与 ACP 热会话稳定性

- **Token 估算校准与巨型日志防爆（`src/doubao-tokens.ts`、`src/doubao-shim.ts`）**：ASCII 代码/JSON 标点估算权重由 `0.6` 修正为 `0.35`（仍保持 `>= length / 4` 下界）；冷重放 `fallbackPrompt` 自动精简陈旧历史工具输出；单条工具结果超过 `16,000` 字符时自动保留**头部 5,000 + 尾部 9,000 字符**（完整保留构建参数与测试失败堆栈/总结），并在契约中建议长测试重定向日志到文件后读取摘要。
- **ACP 热池扩容与误触发收敛（`src/doubao-acp-pool.ts`、`src/doubao-cli-upstream.ts`）**：默认热池上限由 `3` 提升至 **`8`**（支持主会话 + 多子代理并发复用而不互相 LRU 淘汰），空闲保留时长由 `20 分钟` 延长至 **`60 分钟`**；只要请求声明了 `declaredTools` 即稳定注入禁止调用 CLI 隔离目录本地工具的提示（`CLI_NO_LOCAL_TOOLS_NOTE`），减少「工具未授权/执行环境不符」误触发。

---

## 2.0.1 — 2026-12-30

> **功能补丁版**：打通 **Seedream 参考图生图（像素级图生图 / 局部编辑 / 多图融合，最多 10 张参考图）** 全链路，涵盖生图虚拟模型 `image-gen` 与原生工具 `doubao_generate_image`；`engines.dsh` 与 `peerDependencies` 范围不变。

### 新增与优化：Seedream 参考图生图（`FileBatchUpload` → `image_edit`）

- **开放生图模型图像输入模态（`src/doubao-adapter.ts`、`src/doubao-catalog.ts`、`src/index.ts`）**：`豆包 生图（Seedream 5.5）`（`image-gen`）现已声明 `input: ['text', 'image']` 与 `supportsImage: true`，选中生图模型即可在 DSH 对话框直接粘贴或拖入最多 10 张参考图。
- **参考图提取与提示词净化（`src/doubao-image-input.ts`、`src/doubao-shim.ts`、`src/doubao-types.ts`）**：新增 `extractRemoteImageUrls`、`collectImageReferences` 与 `buildImageTurnInput`，支持内联图片附件自动落盘与远程 `http(s)` 图片 URL 混用（上限 10 张）；自动剔除 `PiAiAdapter` 注入的 `Image "..." (...); request preview ...` 元数据行，纯图无文字时自动补默认高清重绘指令。
- **像素级图生图上游链路与防参考图回流（`src/doubao-cli-upstream.ts`）**：
  - `buildCliImagePrompt` 在无参考图时沿用 `image_gen`（文生图）；携带参考图时引导官方 CLI 先调用内置 `FileBatchUpload` 上传本地参考图获取 URL，再调用 `image_edit`（`image_reference_url_list`）完成像素级改图或融合，并支持显式指定 `seedream_5.5` / `seedream_5.0_pro` / `seedream_5.0_flash` / `seedream_4.5`。
  - `parseTrajectoryImageLinks` 与 `runCliImageTurn` 精准排除 `FileBatchUpload` 上传返回的短链及 `image_reference_url_list` 入参 URL，并以本地参考图 SHA-256 预置去重集，防止把用户上传的原参考图误当成生成图返回。
- **原生工具与小卡片同步升级（`src/doubao-dsh-tools.ts`、`src/doubao-artifacts.ts`、`src/client/DoubaoPointsControl.tsx`、`src/client/locales.ts`）**：`doubao_generate_image` 新增 `referenceImages`（本地路径 / URL 列表，最多 10 张）与 `modelVersion` 参数，产物落盘同样做参考图 URL/哈希排除，让非豆包模型也能直接传参考图调用豆包图生图；同步更新小卡片 Seedream 模板文案。

### 验证

- 本机官方 `doubao` CLI 实测 `FileBatchUpload` → `image_edit` 闭环通过；`npm run check` 与 `client-bundle-smoke.mjs` 全绿（**32 个测试文件 / 323 条测试通过**，**318 键中英双语 locale 校验通过**）。

---

## 2.0.0 — 2026-12-30

> **2.0.0 重大版本更新公告**：围绕**上游全部能力接入、入站多模态读图、安全与可靠性加固、全新 4-Tab 设置控制台、三层对话框小卡片与编辑器防重复填入**完成全面升级。已通过全量双端 TypeScript 类型检查、`tsdown` 构建、32 个测试文件 / 320 条单元测试与 318 键中英双语校验；`engines.dsh`（`>=0.3.0-rc.1 <0.4.0 || >=0.4.0-0 <0.5.0-0`）与 `peerDependencies` 范围保持不变，仅支持 Windows x64。

### 1. 上游 31 项技能映射、多模态产物引擎与原生 DSH 工具矩阵

- **官方技能目录与 `--skill-dir` 桥接（`src/doubao-skills.ts`）**：封装 `doubao skill list [--skill-dir ...] --json`，映射官方 `doubao` CLI（v2.42.1）全部 **31 项在线技能**至 7 个能力分组（创意/MediaKit/办公 **3 组默认开启**；飞书套件/真实浏览器自动化/云端定时任务/礼品卡兑换 **4 组默认关闭**，需在设置页按需勾选），并隔离本地用户技能。
- **通用多模态产物落盘引擎（`src/doubao-artifacts.ts`）**：支持图片（PNG/JPG/WebP/GIF）、视频（MP4/WebM/MOV）、音频（MP3/WAV/M4A/OGG）、文档（PPTX/DOCX/PDF/XLSX）与网页（HTML/SVG）落盘，内置文件头魔数嗅探、SHA-256 内容去重、可选 `targetDir` 复制与 14 天自动清理。
- **最多 10 个原生 DSH Agent 工具（`src/doubao-dsh-tools.ts`）**：软注入 `ctx.tools.register`，随设置项动态注册/卸载：
  - **默认开启（6 个）**：`doubao_generate_image`（Seedream 生图）、`doubao_generate_video`（Seedance 2.5 / 创意视频）、`doubao_generate_music`（SeedMusic）、`doubao_visualize`（可视化图表）、`doubao_mediakit`（AI MediaKit 音视频处理）、`doubao_office_doc`（PPT/Word/PDF/Excel/HTML 办公文档）；
  - **按需开启（4 个）**：`doubao_lark_action`（飞书套件与企业搜索）、`doubao_browser_agent`（真实浏览器自动化）、`doubao_cron`（云端定时任务）、`doubao_redeem_gift_card`（礼品卡兑换——**强制两步确认**，默认仅查询，显式传 `confirm: true` 才执行兑换）。
- **任务进度与 Plan/Goal 状态追踪（`src/doubao-tasks.ts`）**：新增 `DoubaoTaskTracker`，实时追踪长耗时生成任务状态与 `AbortController` 中止，并维护待审批 Plan 与活跃 Goal 状态。

### 2. 入站多模态读图桥接（支持上传图片对话）

- **全模型开启读图能力声明（`src/doubao-adapter.ts`）**：除纯文生图 `image-gen` 外，所有对话模型均声明 `input: ['text', 'image']` 并接入 DSH `attachments` 持久化附件服务。
- **工作区落盘桥接（`src/doubao-image-input.ts`、`src/doubao-shim.ts`）**：针对官方 CLI 2.42.x ACP 协议不直接接受 base64 `image` 块的限制，将入站 base64 图片按 SHA-256 去重解码落盘到 `cliWorkdir()/uploads`（单图上限 20 MB、保留 7 天自动清理），在 prompt 中引导 CLI 自带 `Read` 工具读取，绝不向 prompt 注入 base64 文本。
- **最小权限放行（`src/doubao-acp-pool.ts`）**：ACP `session/request_permission` 继续默认拒绝所有本地修改与命令执行，仅对**工作目录内的只读 `Read` 调用**放行，保障图片读取可用且不扩大写权限边界。

### 3. ACP 进阶协议、跨设备云端会话、CLI 守护服务与安全加固

- **ACP 热池升级（`src/doubao-acp-pool.ts`、`src/doubao-cli-upstream.ts`）**：支持透传 `--skill-dir`、`session/set_mode`（`default` / `plan`）、动态捕获上游 `available_commands_update` 快捷指令，并提供实时热池快照与重置接口。
- **跨设备云端会话管理（`src/doubao-cloud-sessions.ts`）**：封装 `--list --json`、`--export`（导出 Markdown 摘要可一键插入对话框）、`rename`、`delete --yes`，以及 `--approve-plan` / `--revise-plan` / `--delete-goal` 审批操作。
- **CLI 守护服务控制与健康诊断（`src/doubao-service.ts`）**：封装 `--service-status` / `--service-start` / `--service-stop` / `--service-restart` 与一键只读诊断 `runCliHealthDiagnostic`。
- **DSH 0.4 路由准入守卫（`src/doubao-status.ts`、`src/index.ts`）**：全路由升级 `auth: 'required'` 与 `ctx.connection.admit` 软准入守卫，新增 `/acp-pool`、`/skills`、`/tasks`、`/cloud-sessions`、`/system` 五个管理路由，并在插件卸载/热载时自动清理资源。
- **积分账本持久化（`src/doubao-points-ledger.ts`）**：实测消耗记录从内存 100 条升级为原子文件持久化（`~/.dsh/dsh-connect-doubao-points-ledger.json`，保留 7 天 / 上限 300 条），新增当日调用次数与当日实测消耗统计。
- **签到接口加固（`src/doubao-checkin.ts`、`src/doubao-auto-checkin.ts`）**：请求补齐 `msToken` 与 `web_tab_id` 参数；新增识别错误码 `710010702` 为 `client_required` 并纳入 `FATAL_REASONS`（当天停止无意义重试）；失败 `detail` 收敛为纯数字错误码 `code <digits>`，不透传上游原始文本。

### 4. UI 美学重塑：4-Tab 设置控制台与三层对话框小卡片

- **内联 SVG 图标库与导航品牌图标（`src/client/icons.tsx`、`src/client/styles.ts`）**：通过 `settings.section.icon` 注入专属品牌图标；全量采用宿主 `--dsw-*` 主题 token 与兜底色值（浅/深色自动跟随，零裸十六进制色值）。
- **设置页重构为 Bento 摘要头 + 4-Tab 控制台（`src/client/DoubaoQuotaCard.tsx`）**：
  - `概览与额度` / `模型与倍率`（支持搜索与厂商筛选）/ `能力与偏好`（技能分组开关、`--skill-dir` 管理、懒加载实时技能清单、ACP 默认模式、非豆包迷你图标开关、低余额阈值）/ `登录与运维`（跨设备云端会话管理器、CLI 守护服务控制与一键诊断）；保持打开零后台轮询约定。
- **对话框三层小卡片（L1 + L1b + L2 + L3）**：
  - **L1 积分胶囊**（`src/client/DoubaoPointsControl.tsx`）：展示热池状态点、金色余额、未签到提醒点；非豆包模型下**默认完全隐藏**，可选在设置中开启迷你技能图标。
  - **L1b 模型行增强**（`src/client/DoubaoRateControls.tsx`）：模型下拉行补充上下文窗口（如 `256K` / `300K`）与读图微徽章。
  - **L2 3-Tab 悬浮小卡片**：支持 Pin 钉住、卡内一键签到、双段额度条、**2×3 快捷能力模板卡片（方案 A：仅填入输入框，零误扣积分）**、动态 ACP 指令与最近云端会话摘要导入。
  - **L3 条件上下文条**（`src/client/DoubaoContextBanner.tsx`）：挂载于 `conversation.input.above`，空闲时零 DOM 零占位，按优先级展示运行中任务中止、待审批 Plan、活跃 Goal 或余额告急提示。
- **快捷模板写入修复与防重复保护（`src/client/composer-insert.ts`）**：
  - 从当前工具栏锚点就近查找可见可编辑框（跳过隐藏辅助 `<textarea>`，支持 `plaintext-only`、`[role="textbox"]` 与 open Shadow DOM）；
  - 兼容 `<textarea>`（React `_valueTracker` 重置 + 原生 setter）与异步富文本编辑器（CodeMirror 6 `cmView.view.dispatch`、`execCommand('insertText')`、`paste`、`beforeinput`），增加 `waitEditorCommit` 与事件消费判定，**彻底修复点击快捷卡片后文本被重复写入三遍的问题**；
  - 补齐 `execCommand('copy')` 剪贴板兜底与即时的插入/复制/失败状态反馈。

### 验证

- `npm run check` 全绿：双端 `tsc` 零错误、`tsdown` 干净构建 `lib/index.js` + `lib/client.js`（CJS `__ModuleLoader__` 格式）、**32 个测试文件 / 320 条测试全部通过**（新增 `tests/image-input.test.ts`、`tests/phase1-enhancements.test.ts`、`tests/phase2-4-capabilities.test.ts` 并补充异步编辑器防重复填入回归用例）、**318 键中英双语 locale 校验通过**。

---

## 1.0.1 — 2026-12-29

> **修复补丁版（hotfix）**：针对用户反馈的**设置卡片里「登录豆包 CLI」二维码弹不出来、且失败后看不到任何原因**的问题，重写卡片内 CLI 扫码登录的状态机、前端提示与生命周期清理。模型对话、ACP 提速、倍率/积分与签到等功能保持不变；`engines.dsh` 与 `peerDependencies` 范围不变。

### 修复：卡片内 CLI 扫码二维码不弹出 / 失败无提示

- **卡片不再吞掉登录错误**：后端此前把失败原因放进 `detail` 返回，但卡片组件没有渲染该字段，导致「连接共享服务超时」「已有登录正在进行」「无法生成或保存二维码图片」等真实原因全部不可见。现在卡片会在登录区块直接展示可读错误详情；正常未登录状态仍保持干净（`detail` 只承载登录流程的错误/提示，不再混入 `auth status` 的常规未登录 stderr）。
- **修复二维码 PNG 读取竞态与多码换发失效**：
  - 旧逻辑只在 stdout/stderr 收到数据块的那一刻读一次文件；若 PNG 尚未写完，catch 吞掉后 CLI 静默等扫码不再有输出，`qrDataUrl` 永远为 `null`。现在改为**每 300ms 主动轮询二维码文件**，校验 PNG 文件头与 `IEND` 完整写入后再转 base64 展示。
  - 旧逻辑用 `match` 只取**第一个** `QR_IMAGE=`，官方在手机拒绝登录后会换发新码并删除旧图，插件去读旧路径必然失败。现在取**最后一次** `QR_IMAGE=`，自动跟随新二维码换图；同时剥离 ANSI 颜色码并支持引号/含空格路径（并加 `NO_COLOR=1`），stdout 或 stderr 打印均可识别。
- **stdin 保持打开，避免非交互 EOF 被当作取消**：`doubao login --qr=png` 的 `stdio` 由 `['ignore', ...]` 改为 `['pipe', 'pipe', 'pipe']` 且保持 stdin 不关闭（忽略 EPIPE），避免 CLI 把 stdin EOF 判定为取消而直接退出。
- **避免并发锁冲突与本地失效会话死锁**：
  - 登录进行中 `cliAuthStatus` 不再并发 spawn `auth status` 子进程抢账号/共享服务锁；开始扫码前主动释放插件自身的常驻热 ACP 进程池。
  - 官方规则「已登录时保留当前会话、不重复扫码」会导致本地残留失效会话时 `login` 以 `code=0` 直接退出且不产二维码。现在 `login` 退出后**一律在线核实登录态**（不再盲信退出码 0）：若未出二维码、在线核实仍未登录且非网络故障，自动执行一次 `logout` 清理本地残留会话并重试一次（最多重试一次，网络错误不乱清会话）。
- **实时阶段提示 + 「CLI 重新登录」**：卡片新增本地化进度展示（正在启动登录服务/拉取资源 → 正在获取二维码 → 二维码已生成 → **已扫码，请在手机确认** → 手机已确认正在完成登录）；已登录时提供「CLI 重新登录」按钮（`{"action":"relogin"}`，先 `logout` 再扫码，支持切换账号），并补充无写入权限时的提示文案（中英 locale 同步更新至 169 键）。
- **卸载/热载不再遗留孤儿登录进程**：插件 `dispose` 时调用 `cancelCliLogin()` 杀掉进行中的 `doubao login` 进程树并清理定时器；防止热载后旧 `login` 进程残留霸占共享服务登录锁（「已有登录正在进行」）。

### 验证

- 新增 `tests/cli-login.test.ts`（10 个用例）：覆盖 PNG 延迟写入后由轮询读取成功、stdin 保持 pipe 打开且登录期间不并发跑 `auth status`、手机拒绝后换发第二张二维码、本地残留会话退出 0 未登录自动 logout 重试一次、网络错误不 logout 且错误透传 `detail`、`relogin` 先 logout、取消竞态保护、路由动作鉴权与卡片错误/阶段 UI 渲染。
- `npm run check` 全绿：**29 个测试文件、291 个测试全部通过**（双端 typecheck + 干净构建 + 169 键 locale 校验）；`scripts/client-bundle-smoke.mjs` 通过。

---

## 1.0.0 — 2026-12-29

> **首个正式版（1.0.0）**：模型与工具链整体切换为**官方豆包 CLI（`@bytedance/doubao-cli`）**，彻底移除老 `/chat/completion` Cookie 直连、CDP 页面中转、`tool_local` 与客户端缓存发现；在此之上完成常驻 ACP 会话池提速、上下文窗口对齐上游与防溢出护栏、原生输出速度（TPS）失真修复、对话框模型倍率与积分余额/按模型调用消耗展示，以及自动签到全链路加固。已在 DSH `0.4.0-rc.1` 真机验证；声明的 `engines.dsh` 与 `peerDependencies` 范围保持不变。

### 1. 上游整体切换为官方豆包 CLI，彻底清理老方案

- **模型推理、生图、模型目录全部走官方 CLI**：新增 `src/doubao-cli-upstream.ts`，优先直连原生 `doubao.exe`（`DOUBAO_CLI_NO_UPDATE_CHECK=1`，禁用自动升级检查），对话读取 `--output-format stream-json` 的 NDJSON 事件流（`system/init`、`stream_event`、`assistant`、`result`），多轮续聊使用数字 `conversation_id`（`--resume`）并在死会话（`712017001` / 数据不存在）时用全量历史自动重开；推理强度按 CLI 模型声明的 `efforts` 收敛（`low/medium/high/xhigh/max`），模型选择器逐模型下发档位。
- **Cookie 会话收缩为只服务额度与签到**：删除 `src/doubao-upstream.ts`（2,765 行 `/chat/completion` 直连）、`src/doubao-browser-relay.ts`（CDP 页面中转）、`src/doubao-discovery.ts`（客户端缓存/IndexedDB 发现）以及 `tool_local` 任务应答、旧的请求频率 8 秒排队、风控阶梯冷却与指纹对齐逻辑。Cookie 会话继续由浏览器扫码取得并用 Windows DPAPI 密封在本机，仅用于 `/quota/summary` 额度读取与每日签到 HTTP 调用（抽出共享的 `src/doubao-account-http.ts` 处理 Cookie 头与滚动 `msToken` 持久化）。
- **卡片内扫码登录 CLI**：设置卡片顶部新增官方豆包 CLI 登录区块（`DoubaoCliSection`），展示 CLI 版本与在线登录状态（`doubao auth status --verify`），支持直接在卡片里生成登录二维码、扫码并在卡片轮询完成登录；未登录 CLI 时卡片明确引导登录，登录后对话立即可用（不依赖 Cookie 会话）。
- **工具调用模拟保留并减负**：沿用 `buildToolContract` / `parseToolCalls` 把模型输出的 `doubao-tool` 代码围栏解析为 DSH 原生 `tool_calls`（支持紧贴正文、单行围栏、JSON 字符串内嵌三反引号不误截断；过滤未声明工具）。子进程 `cwd` 固定在隔离目录 `~/.dsh/doubao-cli-workspace`（内置说明用 `AGENTS.md`），权限为 `ask_always` 并附加「禁止调用 CLI 自带本地 Bash/文件工具」约束，实际文件/命令操作全部由 DSH 宿主执行。`toolEmulation` 开关（默认开启）实时读取生效。
- **续聊免重发完整工具契约**：`SessionState` 记录工具契约指纹 `contractHash`。仅新会话首轮或工具列表变化（哈希不一致）时发送完整 schema 契约；普通续聊只发送增量消息加一行短提醒（约 40 字），工具围栏解析保持开启，`resolveChatUsage` 也只统计本轮真正发出的契约部分，减少在豆包客户端历史里反复刷工具说明。
- **诊断命令同步重写**：`doctor`（`src/cli-doctor.ts`）与 `probe`（`src/cli-probe.ts`）改为**不消耗任何推理额度的只读检查**，核对 CLI 二进制与在线登录、CLI 模型目录、Cookie 会话、账号接口、额度与签到状态读取；旧的 `--fingerprint`、`--relay`、`--verify` 等仅适用老直连的参数已随老方案移除。

### 2. 输出提速：常驻 ACP 会话池（`src/doubao-acp-pool.ts`）+ 安全 `-p` 兜底

- **实测瓶颈**：旧路径每轮新起 `doubao -p` 进程，首轮 `system/init` 进程初始化实测高达 **12.5 秒**，首字 TTFT **19.1 秒**、整轮 **21.4 秒**，文本在末尾 0.3–0.4 秒集中吐完且末段到 `result` 还有约 2 秒收尾汇总。改用官方 ACP 常驻会话（`doubao acp serve`）后，进程初始化 + `session/new` + 档位设置一次性约 1.6 秒，热会话首轮 TTFT 实测 **4.4–5.1 秒**、整轮 **6.6–8.2 秒**（多段 `agent_message_chunk` 流式推送）；通过完整 shim SSE 链路 E2E 实测首轮 TTFT **4.69 秒**、整轮 **6.59 秒**。
- **热池管理规则**：
  - 每个热会话独占一个 ACP 子进程（LRU 上限 **3** 个、空闲 **20 分钟**淘汰并杀进程树；DSH 退出或插件卸载/热载时全部清理，不留孤儿进程）；模型与推理强度通过 `session/set_config_option`（内部走 `chat.setModel(..., sessionOnly: true)`）按会话隔离设置，只在变更时才发 RPC。
  - 实测同一账号并发跑两个会话反而更慢（20.9 秒 vs 顺序约 17.6 秒），因此 prompt 执行继续走全局串行队列 `enqueueCliTurn` 避免账号侧限速竞争。
  - **严格续聊门控**：仅当 shim 判定 `continueConversation: true` 且热进程存活时复用热会话并只发增量；本地压缩/回退/改写后旧热会话立即销毁，新建会话发全量历史。热进程因淘汰/重启不在内存（冷池续聊）时自动用 `fallbackPrompt` 重放全量历史，上下文无损。
  - **会话 ID 兼容**：从 CLI `db_storage.json` 的 `acp:session:<uuid>` 记录读取数字云端 `conversationId` 返回给 shim 记账。
  - **权限与中断**：`clientCapabilities.fs=false / terminal=false`、`mcpServers: []`、`ask_always`，对 `session/request_permission` 一律自动回 `cancelled`，其余未知 client 请求回 `-32601` 绝不挂起；支持 `session/cancel` 用户取消与超时强制退役杀进程。
- **`-p` 无缝兜底**：文本默认走 ACP 热池；若在**尚未向用户吐出任何文字**前 ACP 失败（子进程退出、RPC 异常等），自动改用 `-p` 在全新云端线程发送 `fallbackPrompt`（不带 `--resume`，避免向 ACP 已提交过的线程重复追加）；已吐出文字则直接报错、绝不重发。`image-gen` 生图继续走已验证的 `-p` 路径（Seedream 提示包装 + 短链/轨迹/`--export` 三级图片地址提取与本地落盘）。

### 3. 输出速度（TPS）失真根治：原生统计平滑发送 + 卡片展示真实耗时

- **根因（源码核实）**：豆包 CLI 文本是集中倾倒而非逐 token 解码，而 DSH 原生 `sessionStats` 投影按 `sum(usage.outputTokens) ÷ sum(assistant/message.time − firstTokenDelta.time)` 计算「输出速度（TPS）」。工具模拟攒段后 shim 在 1ms 内一次性发出一大段正文加 `finish`，导致 **347 token 算出 347,000 tok/s**（或几千 tok/s）。又不能不报 `outputTokens`（`dsh-token-meter` 精确上下文计量与压缩依赖它）。
- **真实发送节流平滑（零假数据）**：`doubao-shim.ts` 新增 `computePacedWindowMs` 与 `splitTextForPacing`（按 Unicode 码点切分不拆 emoji）。先算好本轮 `usage`，再把思考、可见正文（工具模拟先解析掉围栏）与工具调用参数按目标 `STREAM_TARGET_TPS = 45 tok/s` 的真实时间表均匀发出（纯文本窗口上限 **8 秒**、工具调用轮上限 **0.9 秒**、最小窗口 24ms），窗口闭合后再发 `finish` 与 `usage`。用户在屏幕上看到的是连续打字流而不是冻结十几秒后糊一整屏，DSH 实测 `decodeMs` 正好是真实发送窗口，`TPS` 稳定落在约 45 tok/s（封顶场景也在合理区间）。通过真实 `PiAiAdapter` 流实测：集中正文 `44.9 tok/s`、工具调用轮 `44.5 tok/s`。
- **插件统计卡片同步修正**：卡片「响应速度」行改为展示纯墙钟事实 **首字 TTFT + 平均整轮耗时**，不再展示容易误读的单值 tok/s；插件统计 API 的 `tps` / `avgTps` 改为按端到端总耗时 `durationMs` 计算有效吞吐（独立累计 `tpsDurationMs` / `tpsTokens`，不受失败请求耗时稀释；非流式 `tps` 不再为 `null`），过时的工作任务窗口提示文案一并清理。

### 4. 上下文容量对齐上游与及时压缩、防「爆」护栏

- **上下文窗口逐模型对齐上游**：上游菜单 `model_extra_params.total_window_size` 实测豆包系（`9` Auto、豆包 2.2 Turbo、豆包 2.1 Lite 等）为 **256,000 tokens**，`person-*` 第三方模型（DeepSeek V4.1 Flash、Kimi K3.2 Flash、Qwen 4 Max、GLM 等）为 **300,000 tokens**。`DoubaoModelInfo.contextWindow` 逐模型下发（本地 `menuConfV2` 只读读取 + `person-*` 300k / 其余 256k 规则兜底），`doubao-adapter.ts` 与模型发现接口均使用逐模型窗口（替代旧统一写死的 128k）。
- **及时压缩与三道防溢出护栏**：
  1. 配合 DSH 原生 `compaction-basic` 在窗口到达阈值前（默认策略留约 32,768 tokens 余量，`minSummaryTokens` 自检公式在 256k/300k 下均核对通过）自动压缩本地历史；上游豆包线程自身也有自动压缩兜底，确认溢出时 DSH 自动压缩重试。
  2. **全量 prompt 双上限裁剪**（`fitPromptToByteBudget`）：CLI 物理硬墙为 **1 MiB stdin** 与 **262,144 Unicode 码点**，默认安全预算设为 **880,000 字节 且 235,000 码点**，优先丢最旧轮次、单条超限截断头部保留当前提问尾部——替代旧 211KB 一刀切上限（不再把中文全量重发过早砍到约 7 万字），同时远离两堵硬墙。
  3. **前缀指纹防新旧上下文叠加**：`isContinuation` 增加 `SessionState.tailHash` 指纹校验已同步位置的消息内容。一旦 DSH 本地压缩（即使压缩后消息条数没变少）、回退或改写了历史，立即识别前缀已变、**放弃续接旧云端线程**改用干净历史开新线程（ACP 池同样走新会话全量重放），杜绝新旧上下文叠加撑爆云端。溢出错误归类 `CONTEXT_WINDOW_EXCEEDED` 驱动宿主溢出恢复。

### 5. 模型倍率标签与积分余额 / 对话模型调用消耗展示

- **模型倍率（`rate`）数据管道打通**：从本地菜单缓存 `menuConfV2` 的 `tag_list` 解析官方倍率标签原文（`rateFromTagList`）：纯数字倍率（含大写 `0.76X` 归一化为 `0.76x`）标 `ratio`，带活动文案的（如 `限时优惠 0.05x`、`1214 更新 0.01x`、`新上线 0.08x`）保留原文标 `promo`；非倍率文案（如 `小额免费`）不作倍率展示。`toCliModelInfoList` 挂载 `rate`，`liveCliModels()` 在命中内存缓存时也实时补挂最新标签，`/catalog` 自动携带 `rate`。倍率仅作展示，不参与计费。
- **模型选择器与下拉列表显示倍率**：
  - 模型选择器按钮（`placement === 'trigger'`）显示紧凑数字倍率小标签（如 `0.01x`、`0.05x`），悬停提示显示完整标签原文；下拉选项行与设置卡片模型清单显示完整标签（含活动文案）。
  - **`single` 标签槽位非破坏组合**：`conversation.input.model.label` 是 `priority` 数值最小者胜出的单席位槽位（实测被其他组件以 `-105` 占据时 `priority: 30` 会被静默遮住）。现以 `priority: -1000` 胜出，并在注册时捕获原胜出组件 `PrevLabel` 及其注入参数（过滤本插件 `registrant` 防止热载自递归）：**豆包模型渲染我们的倍率标签，非豆包模型原样渲染回原组件**（不抢占/破坏 WorkBuddy 等其他插件模型的自定义标签）。
- **对话框积分余额胶囊（`src/client/DoubaoPointsControl.tsx`）**：`conversation.input.right` 槽位由原倍率胶囊替换为 `DoubaoComposerPointsControl`，仅在当前会话使用豆包模型时显示 `积分 {余额}`（英文 `Points {value}`）：优先使用上游官方字段 `quota_remaining_amount`（已在 `doubao-quota.ts` 解析），回退使用 `/quota` 的 `available` / 窗口 `totalAmount - usedAmount` 剩余求和；剩余 ≤10% 时琥珀色低余额提醒。点击弹出明细层：可用积分总额与进度条、套餐名、套餐/赠送额度各窗口剩余与已用/总量及到期或「开始使用后计时」说明、手动「刷新」按钮（`POST /quota` 强制刷新）；挂载期间每 5 分钟自动静默刷新一次余额，弹层打开时每 5 秒刷新一次本地消耗记录。
- **对话模型调用积分消耗（可折叠 + 可上下滚动）**：积分弹层内新增「对话模型调用消耗」折叠区（标题显示 `{次数} 次 · 共耗 {总积分} 积分`，点击展开/收起，默认展开），内含各模型汇总小标签和**限高可上下滚动的明细列表**（`max-height: 180px; overflow-y: auto`，最新在上，每行显示模型名、`-X 积分`、时间、耗时秒数与估算输入/输出 token），以及「清空消耗记录」按钮。
- **消耗积分按账户差值实测（`src/doubao-points-ledger.ts`）**：实测上游 `used_amount` 与 `quota_remaining_amount` 在每轮对话后立即按整数积分更新入账，而 CLI `result` 事件不含扣费字段，因此每次调用前并发读取账户剩余积分（绕过缓存直读，0ms 增加 TTFT）、响应结束（SSE `res.end()` / 非流式响应返回）后后台再读差值作为本轮扣减积分（实测确认后置读取挂起时 HTTP 响应已正常返回，不拖慢回复也不影响 TPS）。失败/取消调用不记录；整数结算下不足 1 积分的微调可能记为 `0`（不虚报）；记录保存在内存环形缓冲（最多 100 条），经 `/plugins/dsh-connect-doubao/points-usage`（与 `/quota` 同源安全守卫，GET 读账本、POST `{"action":"reset"}` 清空）提供给前端。

### 6. 自动签到全链路体检与六项加固

- **界面不再黑盒**：`/checkin` 路由 GET/POST 响应新增 `auto` 调度状态（`enabled`、`attempts`、`lastAttemptAt`、`done`、`outcome`、`reason`）。设置卡片在自动签到开关下方显示当天真实执行状态（今日已由自动签到完成 / 今日已签到 / 尚未执行 / 已尝试 N 次待重试 / 具体失败原因红字提示可手动补签），并新增「刷新签到状态」按钮（保持卡片「打开时读取、按需手动刷新、不做后台轮询」的既有约定）。
- **重试耗尽立即正确结算**：修掉旧版第 3 次失败后还要多等 1 小时才标记结束、且 `outcome` 为 `null`（日志显示 `结果=none`）的问题。现在第 3 次失败当场结算 `outcome = 'failed'` 并记录 `reason`，`onSettled` 日志附带具体原因。
- **手动签到与调度器同步**：手动点击「立即签到」成功或返回已签到后，路由调用 `autoCheckin.markSigned(outcome)` 将调度器当天标记为已完成，不再到整点重复补发请求。
- **15 秒超时与错误归类**：活动 HTTP 请求（`postCampaign`）统一加 `AbortSignal.timeout(15_000)`，网络异常/超时不再让按钮卡死「签到中…」数分钟，而是返回结构化 `reason: 'network_error'`（卡片显示「网络不可达」，调度器按小时重试）；分类器补认 `710012001`（会话被拒绝）为 `login_expired`（与额度接口一致，直接提示重新登录并停止当天无效重试）。
- **跨重启/热载持久化每日预算**：`DayState`（含 `reason`）原子写入 `~/.dsh/dsh-connect-doubao-autocheckin.json`，插件热载或 DSH 重启后保留当天已尝试次数、间隔计时与已完成标记，不再反复清零重打；调度器启动后默认 3 秒（`INITIAL_TICK_DELAY_MS`）先做一次补检（09:00 后且当天未完成时），不必干等首分钟。任何注入测试时钟或自定义 `signin` 的调用默认关闭文件持久化，单测绝不读写真实用户状态文件。

### 7. 兼容性与工程清理

- 保留浅/深色宿主 `--dsw-*` 主题 token 卡片与 `--dsw-*` 校验回归，新增积分弹层/消耗列表样式同样全部走 `--dsw-*` token 与 `.dbq-` 作用域，无硬编码裸 hex。
- 多语言文案同步扩充（zh + en 共 162 键，`check-locale-literals.mjs` 通过）。
- 清理随老方案退役的 17 个老测试文件与 6 个老方案专用探针脚本；新增覆盖 CLI 上游、ACP 热池、流式平滑 TPS、积分账本、积分胶囊 UI、自动签到加固的测试文件。客户端 bundle 保持 `window.__ModuleLoader__.load` 包裹的 CommonJS 格式，`react`、`react-dom` 等仅外部引用不内联。
- `engines.dsh`（`>=0.3.0-rc.1 <0.4.0 || >=0.4.0-0 <0.5.0-0`）与官方包 `peerDependencies` 声明保持不变；仅支持 Windows x64（Cookie 会话用 Windows DPAPI 密封）。

### 验证

- `npm run check` 全绿：双端 typecheck + `tsdown` 干净构建 + **28 个测试文件、281 个测试全部通过** + 多语言 162 键校验通过；另通过 `scripts/client-bundle-smoke.mjs`（客户端产物格式冒烟）与 `publish-checklist.mjs` / `validate-submission.mjs`。
- 在真实 DSH `0.4.0-rc.1` 桌面宿主内热载验证：官方 CLI 对话/续聊/工具围栏/生图、额度与签到读取、自动签到热载后 3 秒首检幂等落定并持久化、模型窗口 300k/256k 下发、出站平滑后原生速率统计稳定、浏览器内 `/catalog` 返回 200 且倍率标签挂载到选择器槽位。

---

## 0.9.0 — 2026-12-29

> 汇总 `0.8.9` 之后的两项社区改进：设置卡片接入宿主浅色/深色主题（PR #61，关闭 Issue #38）与 `710022004` 语义推理人机验证判定识别（PR #62，关闭 Issue #53）。适用宿主范围不变：DSH 0.3 与 0.4（已在 DSH `0.4.0-rc.1` 实测）。

### 设置卡片跟随宿主浅色 / 深色主题

- **接入宿主 `--dsw-*` 主题 token**：设置卡片底色、描边、行底色、文字、分隔线、按钮、进度条、状态点、徽章与状态文字统一读取宿主设计 token（含官方设置卡片变量 `--dsw-alias-settings-card-fill` / `--dsw-alias-settings-card-stroke` 与 `--dsw-focus-ring-color`），并保留原有深色色值作为 `var()` 兜底。宿主切换浅色/深色时卡片随 `body[data-ds-dark-theme]` 实时跟随，不再出现浅色页里的「深色块」。
- **可读性与回归保护**：主按钮使用 `--dsw-static-blue-600` 配 `--dsw-alias-label-on-color` 保持白字对比度；每个 `var()` 都带非空兜底；新增 `tests/client-styles.test.ts` 钉住 token 引用、括号配平、`.dbq-` 命名空间与 `prefers-reduced-motion`（不使用 `prefers-color-scheme`）。

### 识别人机验证 `semantic_reasoning` 判定

- **`shark_admin` / `verify` 子类型白名单扩展**：`710022004` 的 `extra.decision` 识别在 `slide` 之外加入 `semantic_reasoning`（要求 `from: "shark_admin"`、`type: "verify"` 严格匹配）。对话与额度接口都归为明确验证挑战（额度为 `risk_challenge`），文案明确写「语义推理人机验证」，不再误标成「滑块」或「原因未明限流」。
- **本地熔断与恢复路径一致**：沿用原有本地风控冷却（默认 60 分钟），命中后本地拦截不再持续撞直连；`doctor --verify` 打开官方页面由用户手动完成验证，`doctor --resume`（`clearRiskCircuit`）解除冷却。未识别的子类型、缺失或错误的 `from` 仍归入普通拒绝、不开验证熔断；原有 `slide` 文案与行为保持兼容（`docs/RISK-CONTROL.md` 与 README 同步更新）。

### 验证

- `npm run check`：41 个测试文件、381 个用例全部通过（含新增样式 token 测试与风控/配额/HTTP 端到端用例），另通过客户端 bundle 冒烟与 `publish-checklist.mjs`（18/18）。
- 主题 token 在宿主 `dsh-client-ui-theme@0.4.0-rc.1` 全部主题 CSS 中逐一核对存在；风控熔断本地拦截、`--resume` 解封与配额接口多分支负例均经额外用例实测。

---

## 0.8.9 — 2026-12-28

> 修复紧贴正文（句末标点后不换行）的 `doubao-tool` 工具围栏无法解析的问题（Issue #55 / PR #60）。适用宿主范围不变：DSH 0.3 与 0.4（已在 DSH `0.4.0-rc.1` 实测）。

### 工具围栏解析修复

- **紧贴正文的行内工具围栏可正常解析**：旧正则要求开围栏出现在行首且闭合前必须换行；模型写出 `……备份这个会话。```doubao-tool` 这类紧贴正文的输出时，整段被当成普通文本返回，`finish_reason` 停在 `stop`、工具不执行。现在去掉行首限制，兼容紧贴正文、单行围栏与闭合反引号前无换行三种写法，流式与非流式两条 shim 路径同时生效（共用 `parseToolCalls`）。
- **不误吞正文与嵌套内容**：移除围栏时清理前导水平空白，前后都有正文时用换行分隔；闭合扫描跳过 JSON 字符串字面量内的三反引号（`write_file` 写入 Markdown 代码块不会被提前截断）；4 个及以上反引号开围栏、未闭合围栏与正文提及不误判。
- **既有安全边界不变**：未声明工具仍被拒绝执行并给出提示；`json` 兜底分支只提取工具调用，普通 JSON 代码块原样保留。

### 仓库与贡献规则

- 新增 `CONTRIBUTING.md`（中英文贡献指南）与 `.github/PULL_REQUEST_TEMPLATE.md`（自动 PR 模板），明确开放社区 Fork 提 PR、由作者审核合并，并要求 PR 写清具体更新内容（PR #58）。

### 验证

- `npm run check`：宿主与客户端 `tsc` 类型检查、`tsdown` 构建、40 个测试文件 371 例测试、127 键双语校验全部通过；客户端 bundle 冒烟与 `publish-checklist.mjs`（18/18）通过。
- 合并前已在真实 shim HTTP（流式 SSE 与非流式）上复现 Issue #55 验证通过，并通过嵌套伪造围栏、未声明工具拦截、随机畸形输入与 200KB 未闭合输入压测。

---

## 0.8.8 — 2026-12-28

> 适配 DeepSeek Harness `0.4.0-rc.1`，同时保留 DSH 0.3 支持；官方 `@deepseek-ai/*` 运行期依赖仍全部走宿主提供的 `peerDependencies`。

### DSH 0.4 兼容

- **`engines.dsh` 与官方 DSH peer 范围放宽**：改为 `>=0.3.0-rc.1 <0.4.0 || >=0.4.0-0 <0.5.0-0`。第二个分支把带预发布标签的比较符放在 `0.4.0` 元组上，使标准 node-semver（npm/pnpm 的 `ERESOLVE` 检查）与 DSH 运行时版本检查都能匹配 `0.4.0-rc.1`，同时继续拒绝未适配的 `0.5.0` 预发布。此前 `>=0.3.0-rc.1 <0.4.0-0` 会让 DSH 0.4 直接以 `incompatible-version` 拒载整个 bundle。
- **编译基线对齐宿主 0.4.0-rc.1**：devDependencies 更新为 `@deepseek-ai/dsh-* 0.4.0-rc.1`、`@deepseek-ai/cordis 4.3.0`、`@deepseek-ai/cordis-plugin-loader 1.3.0`、`@deepseek-ai/schemastery ~3.21.0`、`@earendil-works/pi-ai 1.11.0`。peerDependencies 保持兼容（`cordis ^4.2.0`、`schemastery >=3.20.0 <4.0.0`、`pi-ai ^1.9.0` 均覆盖宿主当前版本）。
- **HTTP 路由权限说明同步 0.4 行为**：DSH 0.4 的 `webServer.register` 默认 `auth: 'required'`（要求已认证的 DSH Peer），未带会话凭据的请求返回 `401 unauthorized`；插件原有的 loopback Host / Origin / `sec-fetch-site` / 自定义写请求头校验保留，设置卡片请求继续使用 `credentials: 'same-origin'`。市场条目中「HTTP 路由无 DSH 权限校验」的旧声明随之移除。

### 验证

- `npm run check`（宿主与客户端 `tsc` 类型检查、`tsdown` 构建、40 个测试文件 365 例、127 键双语校验）全部通过；客户端 bundle 冒烟（`__ModuleLoader__` CJS 包装与 `apply` 导出）通过。
- 在真实 DSH `0.4.0-rc.1` desktop profile（`link:` 安装）重载验证：bundle 版本识别为 `0.8.8` 且无兼容性错误，宿主行 `include:dsh-connect-doubao` 为 `active`，`Config` 状态为 `schema`，客户端 `settings.section` 出现活跃项 `dsh-connect-doubao`，HTTP 路由已挂载并受 `401` 认证门保护。

---

## 0.8.7 — 2026-12-19

> 修两类「用久了才暴露」的问题：累计约 20M token 后撞上额度墙，却被报成原因未明的 `710022004`；以及服务端滚动续期的 `msToken` 只更新了 Cookie、没更新 URL 查询参数。

### 额度墙不再伪装成未知拒绝

- **主额度按窗口判断是否耗尽**：`window_limit_section` 里的月度套餐与近 7 天滚动上限是**叠加**的两道闸，任何一道用满都会拦住后续请求。旧逻辑只看区块级 `usage_exhausted`，且要求所有权益（含活动赠送）都耗尽才判「额度用尽」，于是「周额度已满、套餐还有余额」或「赠送额度还有剩余」时仍把请求发给上游——上游对额度接近用尽的账号返回的是不带验证判定的 `710022004`，界面只显示「拒绝，原因未明，等几分钟再试」。现在只要主额度区任一窗口用满（`used_percent >= 100` 或 `used_amount >= total_amount`）即视为耗尽，预检直接返回 429 `quota_exhausted`，并写明是哪个窗口、约多久后恢复。
- **裸 `710022004` 回读额度再定性**：对话请求收到不带 `extra.decision` 的 `710022004` 后，重新读取一次额度；若主额度已用尽或最忙的主窗口已用 ≥ 90%，把错误转成「额度已用尽 / 即将用尽」的说明（带窗口名、已用百分比与恢复时间），不再提示「原因未明」。真正要求滑块验证（带 `verify/slide` 判定）的仍走人工验证流程；额度充足的普通限流仍按原样提示。只改已经发生的拒绝，不会因为额度读数滞后而提前拦掉可用额度。
- **额度耗尽结果只缓存 60 秒**（原为 5 分钟）：额度重置、充值或升级后能很快恢复，不被旧的「已用尽」读数卡住。

### msToken 滚动续期补齐

- **查询参数也用最新 `msToken`**：服务端每次响应通过 `x-ms-token` / `Set-Cookie` 滚动续期 `msToken`。旧代码只把续期值叠加进 Cookie 头，URL 里的 `msToken=` 一直用登录时的旧值；旧值失效后（约二十分钟）Cookie 是新的、查询是旧的，后续请求被 `710022004` 拒绝。现在 Cookie 头与查询参数统一从「登录态 + 续期值」的同一份视图取值，对话、额度查询、模型目录、签到与工作任务轮询（每次轮询都重新取）全部覆盖。
- **所有上游响应都吸收续期**：额度、模型目录、签到接口的响应此前不回写 `x-ms-token`，会漏掉滚动链上的一环；现在统一吸收。
- **续期后的 Cookie 加密落盘**：原先轮换值只在内存，宿主重启后退回登录时的旧 `msToken`。现在合并后的 Cookie 以 DPAPI 密文写回同一份凭据文件（防抖 2 秒、每分钟最多一次），重启后仍是最新值。
- **重新登录后立即换用新的网页身份**：登录成功后清掉进程内的指纹缓存，不再沿用旧 `device_id` / UA。
- 错误文案补充：反复出现 `710022004` 时可在豆包卡片里重新登录一次。

### 尽量降低 `710022004` 的再次发生

- **连续被拒时逐级拉长暂停**：裸 `710022004` 或 HTTP 429 的本地暂停从固定 60 秒改为阶梯 **60 秒 → 5 分钟 → 15 分钟 → 1 小时**；`Retry-After` 更长时按它等。暂停期间对话与额度预检都不发上游请求；任何一次成功的模型调用会把阶梯清零。不再每分钟去撞同一扇关着的门。
- **暂停状态落盘**：写入 `~/.dsh/.throttle-doubao-risk-circuit.json`（`DSH_DOUBAO_THROTTLE_STATE_PATH` 可覆盖），重启宿主后仍按剩余时间与连续次数继续暂停；`doctor --resume` 一并解除。
- **请求间隔加入随机抖动**：最小间隔 8 秒之上再加 0–1.5 秒随机值（`DSH_DOUBAO_INTERVAL_JITTER_MS`，设为 `0` 关闭），避免精确的机器节拍；不会缩短配置的最小间隔。
- **冷却期间跳过定时签到**：自动签到遇到本地风控冷却 / 请求暂停时直接跳过该分钟，不消耗当日尝试次数，避免在账号刚被限制时再发请求。
- 额度墙的拒绝在暂停期间由本地直接拦下（不发送任何上游请求）。

### 测试

- 新增 `tests/quota-wall.test.ts`（12 例）：单窗口用满判定、赠送额度规则、额度压力描述、裸 `710022004` 的三种走向（用尽 / 即将用尽 / 额度充足）、以及 shim 端到端（预检拦截、流式拒绝转译、60 秒暂停）。
- 新增 `tests/ms-token-rotation.test.ts`（7 例）：下一轮对话的查询与 Cookie 都带新 token、额度响应中的续期被吸收、任务轮询逐次取新 token、续期值加密落盘、重登后指纹缓存刷新。
- 新增 `tests/risk-pacing.test.ts`（5 例）：阶梯暂停 60s/5m/15m/1h、重启后按落盘状态继续拦截、更长的 Retry-After、成功清零、间隔抖动有界。
- `auto-checkin` 新增 1 例：风控冷却期间跳过定时签到且不消耗当日次数。
- `npm run check` 通过：类型检查、构建、**40 个测试文件 365 例**、127 个双语键校验。

---

## 0.8.6 — 2026-12-13

**升级提示**　此版本适用于 DSH `>=0.3.0-rc.1 <0.4.0-0`。使用 DSH 0.2 的用户请保留 0.8.5。

### 减少重复请求

- 同一宿主内的对话、工作任务和生图按顺序提交。默认两次模型请求的开始时间至少相隔 8 秒。取消后跳过尚未发送的请求。
- 关闭豆包线路的自动重试。失败后保留原始报错，不再切换通道、任务模式或会话重复提交。普通 `710022004` 拒绝和 HTTP 429 会暂停模型请求至少 60 秒，并遵守 HTTP 429 指定的更长等待时间。
- 工作任务空闲时，查询间隔按 1、2、4、5 秒递增，之后每 5 秒查询一次。收到新指令后恢复 1 秒间隔。任务结束或取消后停止查询。
- 移除额度和模型列表定时查询。打开面板时复用缓存，手动刷新保留。合并并发读取，避免重复查询额度、模型目录和签到状态。

### DSH 0.3 兼容性

- 将宿主范围明确设为 `>=0.3.0-rc.1 <0.4.0-0`，开发依赖与当前 DSH 0.3.0-rc.1、pi-ai 1.9、React 19 对齐。
- pi-ai 1.9 的 `createProvider` 会缓存初始全量目录。改用公开的 `Provider` 接口，让端口就绪和勾选变化后的模型列表保持一致。
- 默认导出中补齐 `Config`，按 DSH 0.3 的动态引用读取配置，保留卡片上已保存的设置。
- 补齐当前 `ResolvedPiAiProviderProfile` 必需的图片预算与数量字段；路由仍只声明文本输入。
- 删除宿主已移除的 `dsh-client-ui-settings-plugins` 依赖，客户端类型入口改用 `ui-slots/client`。
- 增加当前适配器的两轮工具调用回归：系统提示词、工具声明、工具返回以及模型勾选更新必须完整保留。

---

## 0.8.5 — 2026-12-11

> 这一版把「每天手动签到」变成卡片里的一键操作，并补上一个跨机器才会暴露的身份混用缺陷。

### 新增

- **卡片内置每日签到** —— 设置卡片新增「每日签到」区块：今日状态、连续天数、累计点数、待领取项数，以及一个「立即签到」按钮。走的是插件自己已登录的会话，不需要第二次登录。签到接口本身幂等，重复点击不会重复发奖，所以按钮不需要防抖。
- **自动签到开关** —— 勾选后由**宿主进程**每天自动签到并领取奖励，关掉设置页也照跑（把定时器放在卡片里，用户一关面板就会停，那样「自动」就是空话）。调度规则：北京时间 09:00 后开始，每小时重试一次，每天最多 3 次。签到成功、今日已签、登录失效、风控验证都会结束当天；后两者需要人工处理，重试无用且会加重风控判定的印象。计数按北京日期重置，跨日自动恢复。
- **自动签到默认关闭** —— 自动发奖是用户没要求的动作，意外发放比漏发更难解释，所以缺省值必须是关。

### 修复

- **签到请求的身份混用** —— 签到走的是活动接口（web 容器，`aid=497858`），但请求头一度强制使用桌面客户端身份（UA 带 `SamanthaDoubao/` 后缀）。这种「web query + desktop UA」的组合正是触发风控 `710022004` 的形态，而本机因为存在浏览器指纹文件恰好没暴露。现在优先取指纹里的 web 身份；没有指纹时退回完整的一套 web 身份，不会再把两套身份拼在一起。
- **设置持久化漏读 `autoCheckin`** —— 写入白名单和 `normalise` 读取没有同步补齐，会导致开关看起来能打开、重启后失效。已补上读取路径，并加了「非布尔值必须被拒绝」的回归用例。
- **回归测试断言了已废弃的协议** —— 生图回合自 2026-12-11 实测起改为只发 `option.chat_ability`、**不发** `ext.input_skill`（两者同发会被 `710020202` 拒绝），但 `fixes-regression.test.ts` 的 mock 仍按 `input_skill` 判断是否生图，导致永远走文本分支。现已改为按 `chat_ability` 判定，并新增断言钉住「`input_skill` 必须不存在」和 `reply_message_format` 的取值。

### 构建与测试

- **`pnpm-workspace.yaml` 的 `allowBuilds` 占位值** —— 值写的是 `set this to true or false` 而不是布尔，导致每次 `pnpm` 命令都以退出码 1 结束，`pnpm build` 根本跑不起来。已改成 `false`。
- **测试超时从默认 5 秒放宽到 20 秒** —— 最慢的 HTTP 往返用例实测 3.2–5.3 秒，默认值会把健康测试变成偶发失败。偶发失败会训练人「重跑一下」而不是读输出，比真失败更糟。
- 新增 `tests/checkin.test.ts`（7 例）与 `tests/auto-checkin.test.ts`（8 例），覆盖时间门、重试间隔、每日上限、跨日重置、致命失败停止、抛异常不卡死，以及「无签到任务」与「今日未签到」必须区分。
- 全仓 **313 例通过**。

---

## 0.8.4 — 2026-12-02

> 这一版修两件把用户引向错误方向的事：`710022004` 被一律当成滑块，以及「工作任务」自报的安装身份被换成了网页身份。

### 修复

- **`710022004` 不再一律等同于滑块**：这个码是风控的**上位码**，服务端在 `extra.decision` 里说明是哪种含义 —— `{ from: 'shark_admin', type: 'verify', subtype: 'slide' }` 才是真正的人机验证；**没有 `decision` 块**时是上游限流（模型级限流、账号瞬时被限流）。此前代码只比对错误码，于是把限流也报成「这是人机验证（滑块）」，用户被要求去过一个根本不存在的滑块。现在按 `extra.decision` 分流：真滑块 → `rate_limited`；无判定 → `upstream`，文案指向「换模型或等几分钟」，不再指向 `--verify`。
- **只有真滑块才开 60 分钟本地熔断**：`openRiskCircuit` 的判据从 `code === 710022004` 收窄为 `error.rateLimited`（即带滑块判定）。此前一次模型级限流就会让插件停摆一小时，而这类限流往往几十秒就自行恢复 —— 把一次小抖动放大成了半小时级的停机。
- **`isRiskChallengeFailure` / 自动中继救援 / `classifyDoubaoFailure` 同步收窄**：三者原本都用 `code === 710022004 || rateLimited`，现在只看 `rateLimited`，避免「无判定的限流」被当作挑战去触发官方页面救援或错误分类。

### 修复（「工作任务」模式）

- **修正 `general_task_param` 的安装身份**：0.8.2 误把网页身份用于 `local_device_id` 和 `local_app_id`。本次修正使任务参数使用桌面安装信息，网页身份只用于请求头与查询参数。
- **补齐客户端真实字段**：`action: 0`、`server_do_compare: true`、`agent_task_param.folder_name`，并把 `sandbox_id` 前缀从 `route-` 改回 `sandbox-`。`server_do_compare` 的含义是服务端要交叉核对自报的 `local_device_id` / `workspace` 与真实安装是否一致 —— 少了它，再配上被换错的身份，正是任务回合被判风控的形态。
- **删掉客户端没有的字段**：`need_modify_conversation` 与 `agent_task_param_change` 在真实请求里不存在，属于早期猜测阶段留下的兼容标记。
- **`task_input_json` 改成客户端真实结构**：由 `{text, files, skills}` 改为 `{agents_md, schema_version, home_dir, project_context, pwsh_version, localConnectors}`。

### 文档

- **`docs/RISK-CONTROL.md` 与错误文案同步**：滑块提示明确写「服务端返回了 shark 的 verify/slide 判定」；`upstream` 提示补充「如果错误里带 710022004，那是上游限流而不是滑块验证」。

### 测试

- 新增 `tests/risk-umbrella.test.ts`：钉住「有判定 → 熔断开启」与「无判定 → 分类为 upstream 且**不开**熔断」两条路径，防止这个区分被后续改动悄悄合并回去。
- `tests/risk-controls.test.ts` / `risk-recovery.test.ts` / `risk-fallback.test.ts` 的夹具补上 `extra.decision`，否则它们会从滑块路径静默滑到限流路径，失去原本的覆盖意图。

---
## 0.8.3 — 2026-11-26

> 直连被风控拦住时，插件自己换一条路把这一轮答完，而不是把 710022004 丢给用户。

### 新增

- **命中 710022004 自动改走官方浏览器**：直连被拒时，同一轮自动改由官方页面发出（真实浏览器的 TLS / JS 指纹是 Node 唯一模仿不了的东西）。实测 2026-11-26：直连被拒、同账号经页面正常返回；改完后同一条消息 18.2 秒拿到「Hi～ 你好呀」，用户不再看到风控报错。
- **中继不再每轮重载页面**：只在页面不在对话页时才导航，正常情况下省掉一次整页加载。

### 说明

- 自动降级只对**从未输出过文字**的回合生效，避免重复回答；两条路径都被要求验证时仍会给出「账号级风控」提示并指向 `--verify`。
- 用户显式设置 `DSH_DOUBAO_BROWSER_RELAY=0` 时不做降级（尊重「我就是要直连」）。

---

## 0.8.2 — 2026-11-24

### 修复

- **「工作任务」与对话统一使用同一套网页身份**：此前任务回合保留写死的桌面身份（`aid=582478`、共享 `device_id`、`SamanthaDoubao/2.31.4` UA 与 `chrome://doubao-chat/` Referer），而会话是网页扫码登录拿到的 —— 这正是风控比对的那处不一致。抓到的网页 query 本身就带 `doubao_pc_version` / `samantha_web=1`，所以"任务属于桌面端"的拆分并没有换来协议安全，只多了一套身份。现在对话、任务回合与 `tool_local` 的 ack/complete 端点全部使用抓取到的网页身份；真机跑通一次任务回合（HTTP 200、无 `710022004`），并加了回归用例锁住两条路径的 URL / UA / Referer 一致。
- **直连最小间隔 8s → 2s**：早先的 8 秒间隔是在"桌面身份 + 网页 cookie"的错配下面加的，那时每个请求都可能被要求过滑块。抓到网页身份后，一次普通回合的上游耗时实测只有 1.7–4 秒，8 秒间隔反而让**同一回合里的第二个请求**（标题、摘要、重试）白等最多 8 秒。2 秒仍然串行、也比人打下一句慢。需要更保守可设 `DSH_DOUBAO_MIN_INTERVAL_MS`。
- **内容审核不再被当成「服务端错误」**：`710022004` 是滑块风控，内容审核是另一回事。此前 `STREAM_ERROR` 里的审核文案、以及以回复正文形式返回的审核提示，都会落进通用的 `upstream` 分类，界面提示「豆包返回了错误响应（不是网络问题，重试通常无效）」——用户会以为是服务端故障，而实际要做的是改表述或申诉。现在单独归类为 `content_blocked`：HTTP 400 + 业务码 `CONTENT_BLOCKED`，不进入重试集，文案指向「换一种表达」与「反馈与举报」。识别规则要求同时命中「涉嫌违反 … 使用规范」「反馈与举报」「长按 / 本条消息」且长度 ≤ 200，避免把**解释这条提示**的正常回答误判成拦截（已有 4 例回归）。

---

## 0.8.1 — 2026-11-23

> 让**所有用户**都能正常用：网页身份不再需要手动配置——扫码登录时自动抓取，老用户一条命令补上。同时把 `710022004` 风控的恢复路径做成命令，并把「本地熔断」与「服务端风控」分开说清楚。

### 新增

- **登录即抓取请求身份**：`browserLogin` 在扫码成功的同一个浏览器窗口里记录 `User-Agent` / `Referer` / `sec-ch-ua` / 完整 query（`aid`、`device_id` …），写入 `~/.dsh/doubao-browser-fingerprint.json`。新用户无需任何额外步骤，且身份与其 cookie 天然同源。
- **`doctor` 新增 `identity` 检查**：身份缺失或仍是桌面端（UA 带 `SamanthaDoubao`）会明确报出并给出修复命令。
- **`dsh-connect-doubao-doctor --verify`**：用插件自己的浏览器配置（`~/.dsh/doubao-browser-profile`）打开官方页面，由人完成滑块/扫码。插件不会、也不应自动过滑块。
- **`dsh-connect-doubao-doctor --resume`**：人工验证完成后清除本地风控熔断，下一轮立即真正发请求（否则要等 60 分钟）。
- **`dsh-connect-doubao-doctor --relay on|off`**：把普通对话切到官方页面中转（真实浏览器自己签名、自己选模型）；任务模式与生图仍走插件自己的通道。开启前会检查浏览器配置档是否已有登录 cookie。
- **`dsh-connect-doubao-doctor --fingerprint`**：从官方页面截一条真实请求，把它的 `User-Agent` / `Referer` / `sec-ch-ua` / 完整 query（`aid`、`device_id`、`web_id`、`fp` …）写进 `~/.dsh/doubao-browser-fingerprint.json`，让 Node 直连也用**同一个 web 身份**，而不是"网页 cookie + 桌面端伪装"。只 reload 页面取样，不发消息、不消耗额度；`msToken`/`a_bogus`/`web_tab_id` 会被剔除。

### 修复

- **登录稳定性与浏览器兼容**（`doubao-auth` / `doubao-auth-browser`）：
  - DPAPI 加解密改为优先使用内置 `System.Security.Cryptography.ProtectedData`（`-EncodedCommand`，免去 `%TEMP%` 临时脚本与 `csc.exe` 动态编译，降低被杀毒/策略拦截概率），失败时仍保留原生 `crypt32.dll` P/Invoke 兜底，并补齐子进程所需的 `APPDATA`/`LOCALAPPDATA` 等系统变量。
  - 修复登录等待与读取对 cookie 集合要求不一致的问题：登录捕获阶段会短暂等待并二次读取辅助 cookie，而读取会话仅强制要求核心认证 cookie（`sessionid` / `sessionid_ss` / `sid_tt` / `uid_tt`），避免个别浏览器因辅助跟踪 cookie 未到位而刚扫码就报“还没有浏览器登录态”。
  - 浏览器查找补充用户级 `%LOCALAPPDATA%` 与注册表 `App Paths` 路径；登录改用动态空闲调试端口避开 `9333` 冲突；启动时检测到配置档内旧会话已失效或残缺会自动清理后重新展示登录页；用户主动关闭登录窗也会立即结束等待；重登录成功同时清理内存中的旋转 cookie 缓存（`invalidateRenewals`）。
- **额度读取与状态展示不再误报“会话无法解密”**（`doubao-quota` / `doubao-status` / `DoubaoQuotaCard` / `contract`）：
  - 区分“正在读取额度”（`loading`）、“尚未登录”（`signed_out`）、“路由/网络异常”（`network`）与真正的“DPAPI 解密失败”（`unreadable`）：额度请求未返回或接口报错时不再一律展示“本机保存的会话无法解密，请重新登录一次”，并把真实失败原因显示在额度区。
  - `fetchQuota` 增加 15 秒请求超时、检查 HTTP 200 业务错误码（`710012001` / `710022004` 等）及空 `data`，并把 401/403 归类为 `session_dead`；卡片内额度与统计改为独立并发请求，避免慢网络阻塞统计面板；刷新失败时保留已展示的额度而非清空重置；接口目录探测结果在状态路由内做短缓存，避免无桌面端用户每次轮询阻塞数秒。
- **本地熔断不再冒充服务端风控**：`DoubaoUpstreamError.local` 标记「这一轮根本没发出去」，文案指向 `--resume`；真正的滑块风控才指向 `--verify`。此前两者共用一句「被风控了」，用户会去网页找一个不存在的验证。
- **测试与真实账号状态隔离**（`tests/setup-env.ts`）：熔断状态与 8 秒请求间隔都是生产默认值且持久化，机器上真实命中一次 `710022004` 就会让 `npm run check` 出现 13 个红。现在测试单独注入状态，全量用例与账号状态无关；`DoubaoShim` 也透传自定义 `resolveCredentials` 供隔离测试使用。

### 文档

- **`docs/RISK-CONTROL.md`**：`710022004` 的证据链、触发面（桌面/网页身份错配、写死的共享设备指纹、Node 与 Chrome 的传输层差异）、不能做的事（自动过验证码），以及现在的操作顺序。

---

## 0.8.0 — 2026-11-21

> 这一版让「工作任务」模型真正能用 DSH 的工作区工具。此前该模式只要请求里带工具就直接报错退出；现在插件接手了它的本地通道，把真实文件操作转交给 DSH 执行。

### 变更

- **「工作任务」模式接入 DSH 工作区工具**（`doubao-shim` / `doubao-upstream` / `doubao-tools`）：
  - 移除了「任务模式 + 带工具」时的 422 拦截。原实现直接拒绝整个回合，用户在该模式下无法让 DSH 读写任何文件。
  - 请求声明的工具列表（`declaredTools`）此前从未传入上游，任务通道的桥接永远拿到空列表。现在会随请求下发。
  - 任务通道下发的 `tool_local` 命令被映射为本请求已声明的 DSH 工具调用，由 DSH 宿主在当前工作区执行，并沿用该会话的工具权限。
  - 流式与非流式两条路径都会合并桥接返回的调用，`finish_reason` 正确变为 `tool_calls`。

- **任务运行时自身的记账命令由插件本地完成**（`applyTaskBookkeeping`）：`init_agent_workspace`、`append_workspace_trajectory_memory`、`write_workspace_board`、`write_workspace_assignment_main` 等命令负责创建会话目录、公告板与轨迹日志。它们不是用户任务，交给 DSH 会导致运行时判定「工作区未就绪」并反复重发同一条命令，形成死循环。现在插件在声明的工作区内直接完成并回复成功。

- **记账命令按路径识别，不依赖名称清单**（`isTaskBookkeeping`）：只要一条命令写入的路径全部位于运行时的 `.sessions/` 前缀下，即判定为记账；任何触及真实工作区路径的命令仍走 DSH 桥接。固定名称清单会在豆包新增命令名时静默漏判，这正是死循环的成因。

- **支持 PTC 会话**：当本次请求只声明了 `run_code` 一个工具时，文件操作会被编译成一段程序交给它执行，路径校验沿用同一套规则（相对路径、禁止 `..`）。此前这种会话下映射恒为 0 个调用，只能拒绝。

- **新增 `append_file` 语义与 `mode: "append"` 支持**：追加写入必须落到具备追加语义的工具上，绝不用普通写入顶替，避免截断轨迹日志。

### 修复

- **任务模式死循环**：修复上述记账命令被误转交导致的「工作区未就绪 → 重发 → 再失败」循环。
- **工具桥接的诊断能力**：映射失败时写入 `~/.dsh/doubao-task.log`，记录命令名、原始 operations、实际声明的工具名与失败原因。此前的失败只给出一句笼统的 `LOCAL_EXECUTION_UNAVAILABLE`，无法定位。

### 安全边界

- 桥接只接受本次 DSH 请求声明过的工具，并校验参数 schema；插件自身不直接修改用户工作区的业务文件。
- 记账路径与桥接路径都做越界校验，含 `..` 或绝对路径的操作被拒绝；`.sessions-evil/` 这类前缀相似路径不会被误判为记账。
- 无法映射的操作明确报失败，不会伪报成功。

### 测试

- 新增 4 例：任务操作经 `run_code` 桥接（含 append 语义与越界拒绝）、记账命令的本地执行（创建目录/文件、追加内容、越界拒绝）、记账命令识别（5 种真实命令名 + 3 种反例）。
- 全仓 256 例通过。

### 说明

- 本次未改动思考链（`reasoning_content`）的透传行为，也未做性能优化：`reasoning_content` 仍只在上游实际提供时透传，不保证提供隐藏推理内容。

---

## Unreleased

### 工作区工具

- 工具模拟仅允许本次 DSH 请求声明的函数，并校验常见参数 schema；实际文件操作由 DSH 当前工作区和会话权限执行。
- 工具调用过程与结果由 DSH 宿主记录；增删行数只能引用实际执行工具提供的 diff 统计，缺少统计时不估算。
- `reasoning_content` 仅在上游实际提供时透传；不保证上游提供隐藏推理内容。

---

## 0.7.2 — 2026-11-17

> 这一版跟随豆包的额度体系改版：**5 小时限额与周额度已下线**，主额度统一变成「套餐积分」（`window_type: 4`）。此前插件不认识这个类型，结果卡片上既没有主额度、`/quota` 也少一条，看起来像额度读丢了。

### 修复

- **认不出套餐积分窗口**（`doubao-quota`）：`mapWindowType` 新增 `4 -> package`。实测该窗口在 `window_limit_section` 里以 `item_type: 1` 返回，形如 `total_amount "9,000" / used_amount "449"`，即「标准套餐 已用 449/9,000」。旧的 `1`（5 小时）与 `2`（周额度）映射保留，只是实测已不再返回，老报文仍能解析。
- **卡片主额度整块缺失**（`DoubaoQuotaCard` + `contract` + `doubao-status`）：视图新增 `windows.package`，并新增 `available`（把每个带金额的窗口的剩余加起来，即客户端自己展示的「可用额度 10,060」）。卡片顶部先给汇总值，再依次是套餐积分与活动赠送额度。
- **两条已下线的窗口不再画空行**：5 小时 / 周额度改为「只有报文真的带了才渲染」，此前会固定渲染一条 `本套餐不含此额度` 的空行。
- **`/quota` shim 路由与 `doctor` / `probe`**：输出补上 `package` 维度（百分比与已用/总额），诊断信息从 `5-hour=…; weekly=…` 变为 `package=…; 5-hour=…; weekly=…`。

### 测试

- `quota.test.ts` 新增 3 例：套餐积分窗口的解析（金额、百分比、到期时刻）、旧 `1`/`2` 类型仍可解析、套餐与赠送额度并存时的检索；`client-stats-card.test.ts` 的额度字面量补上 `package` / `available`。全仓 244 例通过。

---

## 0.7.1 — 2026-11-14

> 这一版把「提示词模拟工具调用」从实验性默认关闭改为**默认开启**，并加固了解析与多轮上下文，让豆包及客户端接入的第三方模型（DeepSeek / Kimi / GLM 等）开箱即能驱动 DSH 的本地工具。

### 变更

- **工具模拟默认开启**（`doubao-config` / `doubao-shim`）：`toolEmulation` 默认值由 `false` 改为 `true`，`toolEmulationOf` 改为「除非显式设为 `false` 否则开启」，shim 的 `emulationOn` 回退同步改为 `true`。新装用户无需手动打开开关，即可让豆包通过 OpenAI `tools` → `doubao-tool` 围栏 → `tool_calls` 的转译调用本地工具。设置页文案同步更新，去掉「实验性 / 默认关闭」措辞。

### 修复与加固

- **工具调用解析支持更多形态**（`doubao-tools`）：
  - 单个围栏内的 **JSON 数组**（一次并行多个工具调用）现在会被全部解析，而不再只取第一个。
  - 兼容 **OpenAI 嵌套结构** `{"type":"function","function":{"name":...,"arguments":...}}`。
  - 新增 ```json 围栏回退：当模型改用 ```json 输出严格包含 `name` 与 `arguments`/`params` 的对象（或数组）时也能识别并转译为标准 `tool_calls`；非工具形状的普通 JSON 代码块保持原样不误吞。
- **多轮工具调用上下文不再丢失**（`doubao-shim`）：`buildPrompt` 展开历史消息时，若 `assistant` 消息正文为空但带有 `tool_calls`，此前会被整条跳过；现在会把它还原为 ```doubao-tool 围栏拼回上下文，与随后的 `[tool result]` 正确配对，避免续接轮里模型「忘记」自己刚发起过哪个调用。参数为已解析对象或非法 JSON 字符串时均做了安全兜底。

### 测试与校验

- 新增解析回归：JSON 数组多调用、OpenAI `function` 包装、```json 围栏回退各一例。
- 更新默认值断言：`toolEmulation` 默认应为 `true`。
- 新增 `vitest.config.ts`，把测试范围限定在 `tests/`，避免误扫本机克隆的市场仓库（`awesome-dsh-plugin/`）里不相干的脚本。
- `npm run check`（typecheck + build + test + locale）全绿。

---

## 0.7.0 — 2026-11-13

> 这一版补齐了在线模型发现链路，把思考链（CoT）、对话框模型倍率展示、以及 DSH 原生 Token 用量与会话统计全部接了进来。

### 新增

- **对话框模型选择倍率与对比弹窗**（`DoubaoRateControls` / `DoubaoCatalogStore`）
  - 接入 DSH 对话框插槽 `conversation.input.model.label` 与 `conversation.input.right`，在模型下拉选项中直接显示豆包模型计费倍率与活动优惠标签，在输入框右侧提供当前倍率胶囊控件。
  - 点击输入框右侧倍率控件可弹出所有已发现豆包模型的倍率对比面板，并支持手动强制刷新目录；非 Doubao 供应商保持宿主原有徽标与渲染样式不变。
- **思考链（深度思考 CoT）完整接入**（`doubao-upstream` / `doubao-shim`）
  - 完善 `block_type: 10040` 思考容器、`parent_id` 思考子块、`text_block.summary` 摘要式推理、无 `id` 的 `CHUNK_DELTA` 状态追踪路由（`BlockCollectState`），以及占位标题过滤与 `STREAM_MSG_NOTIFY` 回放去重，确保思考过程完整输出到 OpenAI `reasoning_content` 与 DSH `reasoning-delta`。
  - 支持普通对话模型传入 `reasoning_effort: "off"` 显式关闭深度思考；「工作任务」模型首轮默认携带 `conversation_mode: "2"`。
- **DSH 原生 Token 用量与会话统计**（`doubao-tokens` / `doubao-stats` / `DoubaoQuotaCard`）
  - 为 `/v1/chat/completions` 流式（含 `stream_options.include_usage: false` 控制）与非流式响应生成确定性 OpenAI `usage`（满足 DSH `TokenMeter` 4 字符/token 下限要求，多轮 `conversation_id` 续接前缀记入 `prompt_tokens_details.cached_tokens`，思考过程记入 `completion_tokens_details.reasoning_tokens`，兼容模拟工具调用词元统计），直接驱动 DSH 顶部/状态栏 Token 用量与会话统计。
  - 在 `doubao-upstream` 解析任务轮次上游上报的 `context_window_usage`、`tea_tags_time_cost`（`ack_cost_time` / `first_packet_cost_time`）、`finish_time_ms` 与 `finish_reason_chat`。
  - 新增内存统计收集器 `DoubaoStatsTracker`（最多保留 64 个不透明会话键，不记录提示词/凭据原文）与路由 `GET|POST /plugins/dsh-connect-doubao/stats`（支持带 `x-dsh-doubao-write` 校验头的清零操作），并在插件设置页新增「会话统计与 Token 用量」面板展示请求数、续接数、Token 细分、缓存命中率、平均 TTFT、生成速率（tok/s）及最近一轮上游窗口拆解。

### 修复

- **在线模型发现与刷新联动**（`doubao-discovery` / `doubao-status`）：新增 `POST /alice/slot/action_bar_v3/brief_list` 在线菜单解析（支持 `menu_conf_v2` 与 `menu_conf` 回退）、多 Profile 目录候选扫描及遍历所有 `BriefListRequestCache` 键；点击「刷新」或完成浏览器扫码重登录后自动触发在线刷新并重建适配器模型列表。
- **端口绑定通知与勾选列表初始化**（`doubao-adapter` / `index`）：新增 `onBaseUrlReady` 回调在 shim 端口就绪后通知宿主刷新可用路由，并使用合并后的 `current`（而非 Loader 原始配置）初始化 `enabledModelIds`。
- **额度耗尽判定误拦截**（`doubao-quota`）：通过 `evaluateQuotaExhausted` 仅在所有有效额度分组都耗尽时才判定账号额度用完，避免活动赠送额度用尽误拦常规 5 小时/周额度请求。
- **生图路由隔离与提示词清理**（`doubao-shim` / `doubao-upstream`）：`image-gen`（兼容大小写与 `doubao/` 前缀）强制关闭深度思考、跳过工具模拟与多轮上下文续接；`buildImagePrompt` 放宽描述上限至 2000 字符并清理 `<system-reminder>`、`<hindsight_page_refresh>` 及框架上下文注入文本；无水印原图缺失时支持回退 `image_ori`。

### 测试与校验

- 新增思维链、倍率控件、Token 估算、会话统计路由与设置页卡片、以及通过 `@deepseek-ai/dsh-llm-pi-ai`（`PiAiAdapter`）真实串联 loopback shim 的端到端集成测试，覆盖流式/非流式、多轮缓存增长与模拟工具调用。

---

## 0.6.1 — 2026-11-12

> 这一版把「模型清单」从一张硬编码表，改成照抄豆包客户端菜单：有什么模型、各自多少倍率、
> 各自支持哪几档思考强度，全部实时读出来。三处缺陷叠在一起，任何一处单修都看不出效果。

### 修复

- **清单读错了缓存目录** —— `CACHE_DB_DIRS` 只列了 `chrome_doubao-launcher_0`，该库最后
  一次写入是 2026-09-17，插件于是永远只看到 `0/3/4/5/9` 五条，而客户端菜单早已列出十二条。
  现在优先读 `Default/Preferences` 里的 `saman.local_storage_for_web['frontend-request-cache']`
  （应用每次刷新菜单都会重写，是唯一还保持最新的源），IndexedDB 退为兜底，并补上
  `chrome_doubao-chat_0`。
- **键名校验卡掉了新模型** —— `looksLikeModelKey` 原为 `/^[\w-]{1,24}$/`，而第三方模型键长
  27–37（`person-kimi-k3-1-pro-highspeed-261111` 是 37 字符），于是 Kimi 高速 / GLM Flash /
  DeepSeek V4 系列被逐条丢弃。改为按形状校验、长度上限 64。
- **刷新按钮其实不刷新** —— 卡片的「刷新」发的是 GET，而清 memo 的分支挂在 POST 上，于是它把
  十分钟前的 memo 原样又画了一遍。改为 POST（带 `x-dsh-doubao-write` 头），现在点一次就真重读。
- **极高 / 最高 根本发不出去** —— shim 的 `toDoubaoLevel` 只认 low/mid/high，序号 6 和 7 被静默
  夹到「高」，DeepSeek / Kimi / 2.1 Max 的上半档等于不存在。现在 6/7 直通。
- **档位顺序被排序打乱** —— 「自动」声明的是 低(3) / 中(8) / 高(5)，按数值排序会把「高」排成
  中间档、8 排成最强档。改为保留菜单顺序。
- **非标准档位被吞掉** —— `findReasoningLevel` 以前只认三个名字，序号 8 会退回「高」；现在未知
  序号原样透传成一个临时档位，不会把用户选的那个换掉。

### 新增

- **倍率 / 优惠标签** —— 读客户端菜单的 `tag_list` 原样显示：`0.65x`、`0.46x` 这类是倍率，
  `限时优惠 0.01x`、`小额免费` 这类是活动标签（描边样式区分，避免活动价被当成常价）。
  卡片同时注明「倍率来自客户端菜单，本插件不参与计费，也无法核对实际扣费」。
- **每个模型自己的思考档位** —— 菜单的 `reasoning_effort_config.option_list` 是逐模型的，而且
  不统一：GLM 只有 低/高/最高（3/5/7），2.1 Lite 是 低/中/高（3/4/5）。以前统一用目录里那三档，
  等于对 GLM 承诺了一个它没开的「中」。现在按模型自己的阶梯渲染，`thinkingLevelMap` 也据此生成。
- **档位验证标记** —— 实测过的档位（3/4/5）实线；只在菜单里声明、还没在真实请求中验证的
  （6 极高 / 7 最高）虚线，tooltip 里写明。

### 其它

- 新模型按 `default_mode` 归入对应模式：`mode_id: "3"` 的第三方模型走「工作任务」
  （`agent_mode 1` / `conversation_mode 2` / `need_deep_think 10001`），不会被当成普通对话。
- `findDoubaoModel` 对未见过的键改为原样透传，新增 `isKnownModelId` 区分「没有显示名」与
  「不存在」——否则新模型会被静默换成豆包快速。
- `toPiModel` 的 `thinkingLevelMap` 按模型阶梯生成：`xhigh` / `max` 只在模型真有这两档时给出
  映射，否则为 `null`（pi-ai 把 `null` 读成「不提供」，而不是夹到相邻档）。
- 卡片里的 `requested_model` 优先显示客户端原名。
- 新增回归测试：长 `person-*` 键必须能解析、超长与含空格的键必须被拒、6/7 档位、未知序号透传、
  逐模型阶梯、倍率原样保留。

---

## 0.6.0 — 2026-11-11

> 模型清单从「只认五个老模型」修成「客户端菜单有什么就显示什么」。三处缺陷叠在一起，
> 任何一处单修都看不出效果。

### 修复

- **清单读错了缓存目录**：`CACHE_DB_DIRS` 只列了 `chrome_doubao-launcher_0`，该库最后一次
  写入是 2026-09-17，插件于是永远只看到 `0/3/4/5/9` 五条，而客户端菜单早已列出十二条。
  现在优先读 `Default/Preferences` 里的 `saman.local_storage_for_web['frontend-request-cache']`
  （应用每次刷新菜单都会重写，是唯一还保持最新的源），IndexedDB 退为兜底，并补上
  `chrome_doubao-chat_0`。
- **键名校验卡掉了新模型**：`looksLikeModelKey` 原为 `/^[\w-]{1,24}$/`，而第三方模型键长
  27–37（`person-kimi-k3-1-pro-highspeed-261111` 37 字符），于是 Kimi 高速 / GLM Flash /
  DeepSeek V4 系列被逐条丢弃。改为按形状校验、长度上限 64。
- **刷新按钮其实不刷新**：卡片的「刷新」发的是 GET，而清 memo 的分支挂在 POST 上，
  于是它把十年前的 memo 原样又画了一遍。改为 POST（带 `x-dsh-doubao-write`），
  现在点一次就真重读缓存。

### 其它

- 新模型按 `default_mode` 归入对应模式：`mode_id: "3"` 的第三方模型走「工作任务」
  （`agent_mode 1` / `conversation_mode 2` / `need_deep_think 10001`），不会被当成普通对话。
- `findDoubaoModel` 对未见过的键改为原样透传 + `isKnownModelId` 区分「没名字」与「不存在」，
  否则新模型会被静默换成豆包快速。
- 卡片里的 `requested_model` 优先显示客户端原名。
- 新增回归测试：长 `person-*` 键必须能解析、超长与含空格的键必须被拒。

---
## 0.6.0 — 2026-11-11

> 生图这条路从「能出图」修到「在对话框里直接看到对的图」。三处都是实测出来的，不是推断。

### 修复

- **无水印**：生图回复里同时带着 `image_ori`（右下角有「豆包AI生成」）和 `image_ori_raw`
  （原图）。原来取 `image_ori`，所以每张图都带 logo。现在优先 `image_ori_raw`，取不到才回落，
  账号没开无水印档位时行为不变。
- **提示词不再被框架文本污染**：DSH 一轮请求会带 7 条 message——开发者提示、运行时快照、
  技能目录、MCP 列表、记忆页面——真正的用户描述夹在其中。原来取「最后一条 user 消息」，
  拿到的是 `<system-reminder>` 块，于是豆包把 `turn 1 step 1`、工具名当成画面内容画了出来
  （用户看到的 “1turn / tup / tun” 残影）。现在按三条标准筛：长度 ≤600 字符、不以 `<` 开头、
  不含已知框架标记。
- **自动补「生成图片：」前缀**：桌面客户端靠 `chat_ability.ability_param.reply_message_format`
  改写正文，外部客户端没有这个钩子，服务端会把请求当普通对话回答。`withImagePrefix()` 补上
  同样的改写；已有前缀不重复加，普通对话完全不受影响。
- **模型 id 宽松匹配**：DSH 可能带 provider 前缀（`doubao/image-gen`）或大小写不同，
  漏判会静默回落到完整 agent 提示词——这正是提示词被污染的另一半原因。

### 其它

- 生图版本名改为读插件根目录的 `image-models.json`（缺省 Seedream 5.5）。该文件由
  `doubao_imagemodels.py --sync` 从服务端 `get_item_conf` 生成，服务端上新版本后改数据即可，
  不用改代码。
- 新增 `DSH_DOUBAO_DEBUG_PROMPT=1`：把实际发出的 prompt 与原始 messages 结构打到 stderr，
  并追加到 `~/.dsh/doubao-prompt.log`。默认关闭。
- 新增测试：无水印变体选择、前缀注入（含幂等与普通对话不受影响）。

---

## 0.5.0 — 2026-11-07

> 取凭据的路只剩一条：**浏览器扫码登录**。上一轮加的 `authMode` 开关（客户端 / 浏览器）
> 连同它背后的「解密豆包客户端 cookie」整条路径一起删掉 —— 不是弃用，是移除。理由是那条
> 路径有个从外面修不好的缺陷：豆包客户端运行时对 `Default\Network\Cookies` 持**独占锁**，
> 而本插件恰恰是为「客户端正在运行」的账号准备的；读不到就回退到 12 小时前的密封副本，
> 服务端早已轮换会话，于是每个请求都被上游拒绝，本地状态却还显示「已登录」——用户既看不
> 出问题也修不了。浏览器扫码没有这个死结：cookie 当场抓到、当场密封，不存在更旧的副本。
> 已登录的浏览器会话**不受影响**（密封文件名沿用 `doubao-credentials-browser.dpapi`）。

### 破坏性变更

- **登录方式只剩「浏览器扫码登录」** —— 删除 `authMode` 设置项（config schema、自带设置文件、
  路由、卡片单选、中英文案），插件永远读浏览器会话，没有第二个选项可选。
- **删除 `/plugins/dsh-connect-doubao/profile` 路由与卡片里的「豆包数据目录」整节** ——
  客户端 profile 选择器已无意义；保存路由的写入白名单同步去掉 `profileDir`，避免出现
  「写进了磁盘但直到重启才生效」的半截状态。数据目录仍可通过设置文件的 `profileDir`
  或环境变量 `DSH_DOUBAO_PROFILE` 指定，它现在只用于模型清单缓存与任务模式工作区。

### 移除

- `decryptFromProfile`、`decodeCookiePlaintext`、`decryptCookieValue`、SQLite 读取与
  多 profile 回退（`loadDoubaoCredentials` 不再遍历候选，也不再做 stale-while-error）。
- 12 小时密封缓存 `~/.dsh/doubao-credentials.dpapi`（`CREDENTIAL_CACHE_FILENAME` /
  `saveCredentialCache` / `loadCredentialCache`）。**老版本留下的这个文件不再被读取**，
  可以手工删除；留着也不会被当成登录态。

### 修复

- **账号状态把「未登录」误判成「网络失败」** —— 无登录态时的提示文案是中文，客户端
  的状态分类只匹配英文关键字，于是回落成「连接豆包失败：请检查网络」。现在中文的
  登录态/风控文案也参与分类。
- **卡片与文档不再声称「复用客户端登录态」** —— 副标题、账号状态文案、README 中英两版
  的前置条件、工作原理、平台支持、已知限制全部改成浏览器扫码，并写明不再解密客户端 cookie
  的原因。

### 思考（同批）

- **深度思考默认开启** —— 以前每轮都是普通回合（`need_deep_think: 0`），模型选择器的
  低/中/高只改 `reasoning_effort`，对思考没有任何作用。现在非「工作任务」模型发
  `need_deep_think: 3` + `ext.use_deep_think: "3"`；「工作任务」模型（Lite / Pro / 自动）
  保持官方客户端抓到的真实形态 `10001`。因为任务模型的形态是靠 `deepThink === undefined`
  区分的，shim 对它们特意**不传**布尔值，否则会被降级成聊天形态。
- **「豆包 快速」标记为不可推理** —— 实测深度思考全开、档位拉到高，它仍返回
  `thinking: false` 且流里没有 `10040` 容器；同一请求换 2.1 Pro 立刻变 `thinking: true`。
  于是它不再出现在推理档位的可选范围里，卡片清单也不再给它列低/中/高。发现路径也要
  应用这条：客户端菜单把每条都标成可推理，所以判断放在发现之后，按实测清单收口。
- **不再谎报「选了档位就会思考」** —— 这是上面两条要一起改的原因：只改开关不改挡位，
  或只改挡位不改开关，都仍然看不到思考。

> **思考正文仍然看不到，这是接口限制。** 2026-11-07 在官方客户端打开深度思考发一条真实
> 消息并抓包对照：请求是 `need_deep_think: 10001`，响应里有 `10040` 思考容器和一个
> `10091` 计时块，但容器的子块只有 `summary: "正在思考"`，`text_block.text` 只出现在
> 正式答案里。也就是说连官方客户端都拿不到推理正文，插件无从转发。README 中英两版已写明。

### 测试

- 新增：登录路由只接受 `{"action":"login"}`（其它 body 一律 400，且 POST 必须带写标记）；
  `src/doubao-auth.ts` 的客户端解密路径不得回归、只保留浏览器密封文件、`findDoubaoUserDataDir`
  仍对外可用。
- 新增：思考开关的上线形态 —— `deepThink: true` → `3`、`false` → `0`、
  「工作任务」未设置 → `10001`，以及「豆包 快速」不可推理。四条都钉在
  `tests/thinking.test.ts` 里，防止以后有人「顺手统一」成同一个值。
- 同步：删除 `store.test.ts` 的 `authMode` 断言、`save-route.test.ts` 的 profile 路由与
  `profileDir` 写入用例；`scripts/check-locale-literals.mjs` 改为「整张表逐条往返解码无损 +
  双语齐备」，因为原来被钉死的那两条 Windows 路径文案随本节一起删除了。

---

## 0.4.1 — 2026-11-05

> 「工作任务」模型接入批次：把豆包客户端里那三个**只能在工作任务模式跑**的条目
> （2.1 Lite `seed-lite-7b`、2.1 Pro `5`、自动 `9`）真正接到 DSH 里，走的正是会员/
> 活动付费额度。上一版把它们整个藏起来，理由是「外部客户端注册不进 CUA 运行时」——
> 那个理由对了一半：运行时确实接不进去，但它不是必需的，`tool_local` 的三条 HTTP
> 接口就够把一轮任务回合走完。新增 4 例回归测试（另改写 2 例旧的「必须隐藏」断言），
> 全仓 189 例。

### 新增

- **豆包 2.1 Lite / 2.1 Pro / 自动 进入模型选择器** —— 选中任一条，请求自动切到
  「工作任务」模式（`mode_id: "3"`、`agent_mode: 1`、`need_deep_think: 10001`、
  新会话 `conversation_mode: 2`、`model_extra_params.input_token_limit: "256k"`，
  `seed-lite-7b` 另带 `reasoning_effort`），`general_task_param` 带 `task_input_json`。
  实机跑通：Lite 与 Pro 各一次纯文本回合，约 5.8 s，`server_model_tag` 为 `38`。
- **`tool_local` 应答器** —— 任务模式下服务端会按 `${unique_key}:${device_id}:${aid}:message:${seq}`
  的顺序下发本地工作区指令；插件并发轮询 `msg/ack`，遇到 `command: 6003`（`cmd_call`，
  如 `local.workspace.apply`）就回 `upload_command_result` + `msg/complete`，遇到
  `command: 6004`（`agent_finished`）收尾。**这是解开 `710010702` 的全部原因。**
- **`CHUNK_DELTA` 增量帧** —— 任务模式的正文增量以无 `block_type` 包裹的
  `{ text, id }` 形式下发，按 `id` 分流到 `reasoning_content` / 正文。

### 修复

- **选 `seed-lite-7b` / `5` 会被静默换成「豆包 快速」** —— `findDoubaoModel` 只在内置
  清单里查，查不到就回落到 `'0'`。现在三条任务模型都在清单里，不再回落。
- **`msg/ack` 批量查询必失败** —— `{ msg_ids: [0..6] }` 会整体报
  `{"code":710010702}`，因为批里只要含一个服务端还没生成的 `seq`，整批就废。
  现在严格单条轮询，逐 `seq` 递进。
- **自动发现把工作任务模型全部隐藏** —— 上一版按名称前缀一律排除。现在改为只排除
  `DOUBAO_UNAVAILABLE_MODELS`（仅剩「即将下线」的 `4`），并按内置清单补齐，避免本机
  IndexedDB 只缓存了对话子集时任务模型消失。

### 已知边界

- 纯文本、不触发本地工具的小回合，服务端会在 `ext` 里标 `general_agent_task_mode: "simple"`
  与 `mode_downgrade_reason: "success"`，此时**不扣**活动赠送额度（实测调用前后
  `usedAmount` 恒为 782）。要消耗付费额度，得让它真的执行多步工具/文档任务。
- `msg/ack` 的 `seq` 没有可查询的上界，应答器在流结束后最多再补 8 次轮询即退出。

---

## 0.4.0 — 2026-11-05

> 稳定性与额度准确性批次：让「回答」在中断时说实话，让「停止」真的停下上游，让凭据不再经过
> 子进程环境变量，让设置卡片不再对任何本机页面敞开；额度读数改成看「还剩多少」，并把一直在
> 扣的活动赠送额度显示出来；卡片重做了一遍视觉。全部改动都带回归测试（新增 36 例，全仓
> 187 例）。

### 修复

- **断流被当成完整回答** —— 豆包服务端提前断开连接时，插件只把缓冲区里已收到的那半截
  文本当结果返回，并照样写 `finish_reason: "stop"` 和 `[DONE]`。用户看到的是一个语法
  通顺、语义中断的回答，没有任何迹象表明它被截断了。现在以 `SSE_REPLY_END` 作为唯一
  的完成依据：连接先断而该帧未到，就报「回答不完整（已收到 N 字符）」而不是假装成功。
  特意**不可重试** —— 重试会新开一条线程，把这条线程上的上下文丢掉，比重打一次更糟。
- **停止按钮停不下上游** —— 客户端断开后没有任何东西通知豆包那边停止生成，那一轮会一直
  跑到结束，额度照扣，答案没人看。现在响应关闭即 `abort()`，并顺着 `fetch` 传到 socket。
  顺带补上空闲看门狗：`DOUBAO_STREAM_IDLE_TIMEOUT_MS`（300 秒）此前定义了却从没被使用，
  流静默这么久会主动中止，而不是把请求永远挂着。
- **所有认不出的失败都被说成网络问题** —— 分类器对未知错误一律 `network`，shim 又把它
  标成可重试的 `TIMEOUT`，于是 400、鉴权失败、插件内部异常都会触发宿主的整套重试，
  最后给出一句「检查网络」。现在按 HTTP 状态与失败来源分类（401/403 → 会话失效、
  429 → 额度耗尽、4xx → 上游错误不可重试、5xx 与连接失败 → 可重试、其余 → 上游错误），
  只有真正的传输失败才会被建议重试，错误信封里也带上 `x-should-retry`。
- **深度思考内容永远为空** —— 帧处理层把 `onThinking` 回调漏掉了（shim 侧的
  `reasoning_content` 分支早就写好了），开启深度思考时只能看到答案、看不到推理过程。
- **凭据明文进了子进程环境变量** —— DPAPI 调用把整个会话以 base64 塞进
  `DSH_DOUBAO_DPAPI_BLOB` 交给 PowerShell，存活了 `Add-Type` 编译那 0.5–1 秒；
  `...process.env` 还把本机所有 API key 一起带了过去。现在改为 stdin 传入、环境变量走
  白名单，`powershell.exe` 也从 `System32` 绝对路径启动而不是靠 PATH 查找。
- **一个坏 profile 会让后面所有候选都不再尝试** —— 候选遍历里 `decryptFromProfile` 没有
  自己的 try/catch，某个目录的 `Local State` 损坏会直接冒到外层，把 D 盘上真正可用的
  profile 全跳过。现在逐个隔离，失败信息里带上具体目录。

- **一次会话失效要等十二小时才自愈** —— 加密的凭据副本在磁盘上缓存 12 小时，服务端
  已经判定失效的 session 会被反复读回来，每次请求都以同一种方式失败；用户按提示重新
  登录，插件仍然拿旧副本，直到 TTL 到期。现在服务端说会话失效就删掉盘上副本，让重新
  登录立刻生效。顺带挡住时钟回拨：缓存时间在未来（改过系统时间、双系统、主板电池没电）
  一律视为过期，否则 TTL 永远算不出一个正数。
- **额度接口不可用时每一轮对话都要多等一次失败** —— 额度是对话前的前置检查，而失败的
  结果从来不进缓存，于是接口挂掉的每一轮都要再付一次注定失败的往返，正好压在首字节
  之前。失败结果现在缓存 30 秒：够短，恢复延迟只有一轮；够长，能把这种反复打穿。
- **设置卡片对本机任何网页敞开** —— 四条路由只校验 Origin 是不是 loopback，而浏览器
  在**同源**请求里根本不发 Origin 头，于是「没有 Origin」被当成可信 —— 本机另一个端口
  上的页面（或任何能解析到 127.0.0.1 的页面）都能改掉模型开关和数据目录。现在 Host
  必须是 loopback（挡住把域名解析到 127.0.0.1 的 DNS rebinding），带
  `sec-fetch-site: cross-site` 的请求直接拒绝，写请求还必须带一个自定义头 —— 自定义头
  会触发 CORS 预检，而这几条路由从不应答预检，跨源页面因此发不出这个请求。同源正常
  使用完全不受影响。
- **声明了类型声明文件，但那文件从来不存在** —— `package.json` 的 `types` 指向
  `lib/index.d.ts`，构建却关着 `dts`，任何按类型使用这个包的人都会碰到一个空引用。
  现在真的生成声明文件（`lib/index.d.ts` 等 5 个），`types` 与 `exports` 两条路径
  都对得上。同时把 `lib/` 移出版本管理：tsdown 用内容哈希给共享 chunk 命名，每构建
  一次整批文件就改名，diff 里看不出任何真实改动；发布不受影响（`prepack` 会构建，
  `files` 从 tarball 里取 `lib`）。

- **额度卡片的「重置时间」是编出来的** —— 这台账号的套餐只返回一个周额度，且窗口的
  `start_time`/`end_time` 都是 0（服务端不给时间戳）。旧代码于是拿「现在」当窗口起点、
  加上一个名义周期当重置时刻，卡片显示「6 天后重置」—— 真实重置可能就在二十分钟后。
  同一份载荷里还带着 `total_amount: "2,100"` / `used_amount: "0"` 这种带千分位的金额，
  旧代码完全没读，一旦 `used_percent` 缺失就只能显示 0%。现在：窗口还没开始计时就照实
  说「开始使用后计时」（豆包客户端本身就是这个措辞），有时间戳就显示倒计时，两者都没
  有才说「重置时间未知」；金额解析后作为百分比的兜底来源。顺带修掉 `doctor` 把「这个
  套餐没有 5 小时窗口」判成失败的误报 —— 账号形态不是插件故障，只有额度真正读不出来
  才算失败。
- **真正在消耗的那份额度没被显示** —— 额度接口返回三个 section，旧代码只读
  `window_limit_section`。这台账号的「活动赠送额度」（`incentive_quota_section`，
  已用 782 / 1,600、11 月 21 日 09:46 到期）因此完全不出现在卡片上：用户看到「近 7 天
  已用 0%」，以为额度一点没动，实际上已经在扣赠送额度了。现在两个 section 一起读，
  赠送额度单独一行、用「已用 782 / 1,600 · 16d 后到期」这种带金额的写法，排在常规窗口
  前面。

### 新增
- **卡片改成看「还剩多少」，并自己走动** —— 进度条过去画的是消耗比例（越用越满），
  与「还剩多少」的直觉相反；现在画剩余量，用完即为空，颜色阈值也按剩余量给。数字从
  「已用 782 / 1,600」改成「剩 818 / 1,600」，倒计时由本地时钟每秒从绝对时刻重算 ——
  既不用每秒请求，也不会因为标签页放久了而漂移。轮询从 5 分钟缩到 30 秒，且只在卡片
  可见时进行，切回标签页立刻刷一次；轮询走 POST 绕过宿主 5 分钟缓存，否则每 30 秒
  拿回的都是同一份读数。
- **卡片重做了一遍视觉** —— 原来五个分区的高度、字号、边框几乎一样，眼睛找不到落点。
  现在整张卡是一片带极淡高光的表面，分区之间用一条发丝线分隔而不是各自套框；每个额度
  窗口是一块独立的面板，一行的重点只有一个：右边那个「还剩下多少」。倒计时和「已用
  X / Y」退到第二行，不再和主数字抢宽度。进度条改成带方向感的渐变并带一点辉光，数字
  改用等宽字形 —— 每秒跳动的倒计时不会再让整行左右抖。

### 测试
- `tests/upstream-terminal.test.ts`（12 例）：终止帧、跨 chunk 拆帧、截断判定、思考透传、
  失败分类与重试矩阵。
- `tests/shim-lifecycle.test.ts`（5 例）：客户端断开、正常结束后关闭、空闲超时、活动续命、
  释放后不再触发。
- `tests/auth-dpapi.test.ts`（4 例）：源码级守住「明文不进 env」「不走 PATH」两条约束。
- `tests/save-route.test.ts`（+4 例）：缺写入头、非 loopback Host、跨站标记三种拒绝路径，
  以及「同源 GET 不带 Origin 仍然放行」这条必须保持可用的例外。
- `tests/quota.test.ts`（8 例）：用真实载荷做固定数据 —— 只有周额度、时间戳为 0、
  另含「活动赠送额度」组（782 / 1,600、只有到期时间、window_type 3）；覆盖「不伪造
  重置时刻」「未开始计时标注 startsOnUse」「赠送额度只报到期」「金额推算百分比」
  「真实时间戳原样透传」五条契约。

## 0.3.1 — 2026-11-02

> 相对 `0.3.0` 的 3 个提交。修「User Data 不在 C 盘就读不到登录信息」，并补上手动指定目录的
> 入口 —— 之前只能靠环境变量。

### 新增

- **手动指定豆包数据目录** —— 设置卡片新增「豆包数据目录」一段，带「选择目录…」按钮
  （桌面端弹系统原生文件夹对话框）和「改回自动探测」。装豆包时把数据目录改到 D 盘、
  或事后手动搬走的人，现在可以自己指路，不用再设环境变量 `DSH_DOUBAO_PROFILE`。
  段落里会显示当前用的是哪个目录，以及探测到的全部候选（带来源：
  `manual` / `env` / `appdata` / `process` / `scan`）。
  - 选中的路径在写入前会校验目录里是否有 `Default\Network\Cookies`，选错当场提示并**拒绝保存**；
  - 选中的目录后来被删掉或搬走，会自动退回自动探测，不会把凭据加载卡死；
  - 指到 `User Data` 本身或它的父目录（例如 `D:\Doubao`）都可以，后者会自动往下找一层。
  - 浏览器形态的宿主没有原生目录对话框，按钮会明确报错而不是静默失败。

### 修复

- **User Data 不在 C 盘就读不到登录信息** —— 凭据查找曾硬编码
  `%LOCALAPPDATA%\Doubao\User Data`，把数据放到 D 盘（安装器提供这个选项，也有人事后手动搬）
  的机器会报 `Doubao user profile not found`，而报错里显示的路径恰恰是用户根本没有的那个。
  现在改为五层回退：卡片里手动选的目录 → 环境变量 `DSH_DOUBAO_PROFILE` → AppData 候选 →
  运行中客户端的 `--user-data-dir` → 限时扫盘（深度 4、1.5 秒预算、跳过系统目录）。
  顺序按**代价**而非准确度排：常见情况 4 次 `existsSync` 就命中，不会为 0.8 秒的进程探测
  拖慢每次冷启动。返回候选**列表**而非单一路径，因为「复制而非移动」会留下空壳 profile —
  凭据加载逐个尝试，取第一个真正解出可用会话的。
- **手动指定的目录失效后会永久留空** —— 覆盖值现在每次都会重新校验，失效的选点自动落回
  自动探测，不再遮蔽真正可用的 profile。
- **提示文案里的 Windows 路径少了一层反斜杠** —— `Default\Network\Cookies` 写在单引号字符串里
  会被当成转义序列，浏览器实际看到的是 `DefaultNetworkCookies`，正好是最需要准确的那句话。
  已补转义，并加了 `scripts/check-locale-literals.mjs` 直接检查构建产物里的字面量
  （`npm run check` 会自动跑）。

### 测试

- 11 个测试文件、**151 个用例**全绿（0.3.0 是 132 例）。新增覆盖：`profileDir` 的存取与非法
  类型、`/__save` 对目录存在性的校验（选错目录必须 400 且不写盘）、`/profile` 只读路由
  （空结果返回 `null` 而不是空字符串）、手动覆盖的优先级与失效回退。
- `doctor` 五项全绿；`doctor --json` 的 `credentials.data.profile` 会显示来源，
  现在多一个 `via manual`。

---

## 0.3.0 — 2026-11-02

> 相对 `0.2.0` 的 15 个提交。这一版把插件从「只能纯聊天」推到了「能生图、能续聊、
> 能让模型通过提示词层模拟去调工具」，并修掉了一个从项目第一天就存在的设置持久化缺陷。

### 新增

- **豆包生图（Seedream 5.0）** —— 模型选择器里新增「豆包 生图（Seedream 5.0）」。
  生成结果以 Markdown 图片形式追加在回复正文里，可直接预览与保存。
  实测一次请求返回 3 张 2848×1600 图片（右下角带「豆包 AI生成」水印）。
  注意 URL 后缀是 `.jpeg` 但字节是 PNG，保存时按内容判格式。
- **模型清单自动发现** —— 不再硬编码模型名。插件直接读豆包客户端的本地缓存
  （`menuConfV2`，V8 structured clone 编码），豆包上线新模型时清单会自动跟上。
  缓存解析失败时自动回退到内置静态清单，`doctor` 会显示当前用的是哪一种。
  「工作任务」专属模型按名称前缀自动隐藏。
- **真会话续聊** —— 同一个 DSH 会话的第二轮起只发送增量消息，由豆包服务端维护线程内存，
  不再每轮重发全部历史。实测第二轮只发 20 个字符，服务端仍能答出上一轮的内容。
- **深度思考分离** —— 开启深度思考后，思考过程走 `reasoning_content` 而不是混进正文。
- **实验性工具调用（提示词层模拟）** —— 让豆包能驱动 DSH 的本地工具（读写文件等）。
  默认**关闭**，设置卡片里有独立开关。实现方式是在提示词里注入工具契约，再把模型输出的
  ` ```doubao-tool ` 围栏解析回标准 `tool_calls`。实测 5 次调用、坏 JSON 0 次、5/5 轮收敛。
- **设置卡片新增工具开关段落** —— 与模型清单分开保存，避免「换模型」和「放开文件权限」
  共用一次确认；关不掉的权限开关是比误开更坏的失败。
- **手动指定豆包数据目录** —— 设置卡片新增「豆包数据目录」一段，带「选择目录…」按钮
  （桌面端弹原生文件夹对话框）和「改回自动探测」。装豆包时把数据目录改到 D 盘、或者事后
  手动搬走的人，现在可以自己指路，不用再设环境变量。选中的路径在写入前会校验
  `Default\Network\Cookies` 是否存在，选错当场提示且不落盘；已选的目录后来被删掉会自动
  退回自动探测。段落里会列出当前用着哪个目录、以及探测到的全部候选。

### 修复

- **设置保存失败（从项目第一天就存在）** —— 症状是点开关报
  `保存失败：host did not persist the value`，或看起来保存成功但刷新后回退。
  根因不在 schema：本插件的 fiber 在 DSH 0.2.1 上**永远停在 `state 1`（LOADING）**，
  宿主因此从不给它挂 `runtime.Config`，`describe()` 直接过滤掉命名空间，任何写入都失败于
  `No configurable plugin entry "dsh-connect-doubao"`。
  **这意味着历史上这个插件的设置一次都没能落盘过，包括手工改 `cordis.patch.yml` 的那些。**
  现在两个开关改存插件自己的 `~/.dsh/dsh-connect-doubao.settings.json`，
  写入是先写临时文件再原子重命名，读取不依赖任何宿主服务在线。
- **工具契约导致幻觉** —— 温和措辞的契约下，模型会回「已完成修改：…」但**磁盘根本没动**。
  这是最坏的失败模式：用户以为文件改了。契约已改为硬性规则（第一条回复必须是工具调用、
  严禁在没有 `[tool result]` 时声称完成），实测从 0/2 提升到 2/2。
- **多步编辑互相污染** —— 局部替换链会让第 N 次编辑失效于第 N+1 次，最终文件出现重复行。
  契约加入「每次修改后重新读取文件再决定下一步」后，同一任务 1 次 edit + 1 次 read 收敛。
- **回复首字丢失** —— 回复开头在 `STREAM_MSG_NOTIFY`、增量在 `STREAM_CHUNK`，
  旧代码只取一边导致「1+1」变成「+1」。已抽出 `assembleReplyText` 统一拼接。
- **对话模式根本不通** —— `agent_mode` 常量写反（1/2 互相搞错），每一轮都被路由到
  豆包的任务 agent，直接回 `710010702`。已按 CDP 抓到的真实请求体整体重写。
- **User Data 不在 C 盘就读不到登录信息** —— 凭据查找曾硬编码
  `%LOCALAPPDATA%\Doubao\User Data`，把数据放到 D 盘（安装器提供这个选项，也有人事后手动搬）
  的机器会报 `Doubao user profile not found`。现在改为五层回退：设置卡片里手动选的目录 →
  环境变量 `DSH_DOUBAO_PROFILE` → AppData 候选 → 运行中客户端的 `--user-data-dir` → 限时扫盘。
  顺序按**代价**而非准确度排：常见情况 4 次 `existsSync` 就命中，不会为 0.8 s 的进程探测
  拖慢每次冷启动。返回的是候选**列表**而非单一路径，因为「复制而非移动」会留下空壳 profile —
  凭据加载会逐个尝试，取第一个真正能解出可用会话的。

### 改进

- **改动说明改为逐条列出** —— 工具执行完成后不再只说「已修改」，而是按「哪个文件 → 改了什么 →
  为什么」逐条说明，多处改动分别列出。
- **请求体形状有测试钉住** —— 18 个断言全部取自 CDP 抓包而非由被测常量反推，
  防止 `agent_mode` 这类常量再次静默回归。

### 已知限制

- **选不到 2.1 Pro / 2.1 Lite**。服务端**不校验** `model_item_key`（四种真 key 和一个不存在的
  key 耗时与长度无可测差异），模型由服务端按产品/模式/账号决定。目录已收缩为
  「快速 / 2.1 Turbo·专家 / 生图」三项，Pro/Lite 只能在豆包客户端自己的「工作任务」里用。
- **「工作任务 · 本地电脑」调不到**。协议层字段（`runtime_type: 2`、`sandbox_id`、`device_name`）
  都能发对，但执行者是需要 App 进程内 CUA 运行时的组件，外部客户端一律
  `710010702`。插件默认走纯对话模式，`DSH_DOUBAO_TASK=1` 才尝试任务模式。
- **工具模拟只在豆包自身不具备的能力上可靠**。让它「查天气」时它会改用自带联网搜索，
  不调用我们的工具。
- **Windows only**。凭据解密依赖 DPAPI。User Data 可以不在 C 盘（见上文五层回退）。
  浏览器形态的宿主没有原生目录对话框，「选择目录…」会明确报错而不是静默失败，
  那种环境请用 `DSH_DOUBAO_PROFILE`。

### 测试

- 11 个测试文件、**151 个用例**全绿。本版新增三个文件：`store.test.ts` 20 例（文件合并语义、
  原子写入、无临时文件残留、`profileDir` 存取与非法类型）、`save-route.test.ts` 20 例
  （字段白名单、Origin 校验、值形状、500 契约、`profileDir` 的路径存在性校验、`/profile`
  只读路由）、`profile.test.ts` 25 例（五层探测优先级、去重、扫描深度与时间预算、
  手动覆盖的优先与失效回退）。
- `doctor` 五项全绿：凭据 29 cookie / 账号通过 / shim OK / 额度 / 模型发现。
  `doctor --json` 的 `credentials.data` 现在同时给出 `profile`（用的是哪个、`via env|appdata|
  process|scan|manual`）与 `candidates`（全部候选），定位"读不到登录信息"时先看这两项。

---

## 0.2.0

- 修复对话模式完全不通（`agent_mode` 常量写反）。
- 请求体按 CDP 抓包重写。

## 0.1.1 / 0.1.0

- 首个可用版本：凭据复用（DPAPI + AES-GCM）、provider 注册、只读额度卡片。

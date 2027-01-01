# DSH Connect Doubao

[![npm version](https://img.shields.io/npm/v/dsh-connect-doubao.svg)](https://www.npmjs.com/package/dsh-connect-doubao)
[![license](https://img.shields.io/npm/l/dsh-connect-doubao.svg)](./LICENSE)
[![dshfind](https://img.shields.io/badge/dshmarket-dshfind-blueviolet)](https://dshfind.dev)

> **DSH Connect Doubao** 通过官方豆包 CLI 将豆包接入 Windows x64 上的 DeepSeek Harness 0.3 / 0.4。支持多模型流式对话、工作区读图、Seedream 生图与改图，以及按权限启用的原生工具。可在设置页和对话框小卡片管理模型、云端会话、任务与积分。

**[3.1.0 更新说明](./CHANGELOG.md)**：修复工具模拟下发送图片误调 `read_image` 死循环的问题（同时保留工作区读图与第三方视觉插件），新增漏写开围栏反引号的裸 `doubao-tool` 调用恢复与尾部多余围栏清理，并加固 Windows CRLF 流式过滤与 Markdown 代码块隔离。从 2.x 升级时仍请留意 3.0.0 的模型勾选、图片大小上限与 `DSH_HOME` 数据目录说明。

![设置页「能力与偏好」：7 个权限分组与 CLI 技能目录](docs/assets/dsh-connect-doubao-quota-card.png)

---

## 1. 架构与登录方式（两种登录各管各的）

1.0.0 起彻底移除了老版本使用的 `/chat/completion` Cookie 直连、CDP 页面中转、`tool_local` 任务应答和客户端缓存模型发现。插件内部只有两条互不依赖的通道：

| 通道 | 负责什么 | 怎么登录 | 鉴权/凭据落盘 |
| --- | --- | --- | --- |
| **官方豆包 CLI**（主通道） | 对话、多轮续聊、提示词模拟工具调用、推理强度选择、模型列表、Seedream 生图 | 终端执行 `doubao login`，或在 DSH 设置 → 豆包卡片**顶部**点「登录豆包 CLI」扫码 | 由官方 CLI 自己保管登录态 |
| **Cookie 会话**（辅助通道） | 设置卡片额度面板、手动/自动每日签到、积分余额与消耗查询 | DSH 设置 → 豆包卡片**底部**点「重新登录」，在拉起的独立 Chromium 窗口扫码一次 | Cookie 用 Windows **DPAPI** 密封到 `$DSH_HOME/doubao-credentials-browser.dpapi` |

- **只登录豆包 CLI 就能正常对话和生图**；Cookie 会话没登录只影响额度面板和签到，不阻塞模型调用。
- 对话过程**不需要**启动豆包桌面客户端，也不需要开调试端口。
- 插件不会把 Cookie、sessionid 或 msToken 写进日志、命令行参数或返回给前端的 JSON。

### 本地数据目录

下文的 `$DSH_HOME` 指 DSH 数据根目录，未设置或只含空白时默认为 `~/.dsh`。例如，在启动 DSH 前设置 `DSH_HOME=F:\DSH_Data\.dsh`，插件就会把设置、浏览器登录数据、模型缓存、积分账本、签到记录、云端会话关联和媒体文件存放在这里。单独指定的工作区、上传或产物目录仍优先。官方豆包 CLI 的登录态不受影响。

**升级提示**：插件加载时确定目录，更改后需重启 DSH。插件不会自动搬移旧文件；如果此前已经设置过 `DSH_HOME`，升级后找不到原设置或额度登录态，请先备份并按需迁移旧目录中的插件数据，或重新扫码登录额度卡片。

Windows 处理登录凭据时，DPAPI 主调用和备用调用合计最多等待 15 秒。若提示本机超时，请稍后重试，不必立即重新扫码。自动签到会按原有间隔和次数限制重试。

### 前置条件

| 项目 | 要求 |
| --- | --- |
| **操作系统** | **Windows x64**（Cookie 密封依赖 Windows DPAPI，macOS / Linux 不支持） |
| **官方豆包 CLI** | 已安装 `@bytedance/doubao-cli`（插件优先使用 `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe` 原生二进制；可用环境变量 `DSH_DOUBAO_CLI_BIN` 指定） |
| **浏览器** | 本机装有 Chrome 或 Edge（仅用于额度/签到的扫码登录窗口） |
| **DeepSeek Harness** | `>=0.3.0-rc.1 <0.4.0` 或 `>=0.4.0-0 <0.5.0-0`（本次在 DSH `0.4.0-rc.1` 实测） |

---

## 2. 功能特性

### 核心能力
- **入站多模态读图与参考图生图桥接**：全量模型（含生图 `image-gen`）均声明 `input: ['text', 'image']` 并接入宿主 `attachments` 服务；通过 `src/doubao-image-input.ts` 将 Base64 图片按 SHA-256 去重落盘到 `cliWorkdir()/uploads`（单张解码后最多 768 KiB，每次请求的 Base64 合计最多 20 MiB，保留 7 天），对话模型由 CLI 自带 `Read` 工具读取（ACP 仅放行工作区内只读 `Read` 权限），生图模型则走 `FileBatchUpload` → `image_edit` 完成像素级参考图生图（最多 10 张，支持本地附件与 `http(s)` 链接）。
- **动态技能目录与最多 10 个原生 DSH 工具**：按 7 组权限管理——创意/MediaKit/办公 3 组默认开启（`doubao_generate_image`、`doubao_generate_video`、`doubao_generate_music`、`doubao_visualize`、`doubao_mediakit`、`doubao_office_doc`），飞书套件/真实浏览器自动化/云端定时任务/礼品卡兑换 4 组默认关闭按需勾选（`doubao_lark_action`、`doubao_browser_agent`、`doubao_cron`、`doubao_redeem_gift_card`，其中礼品卡强制两步确认）。配套多模态产物落盘引擎（`src/doubao-artifacts.ts`）。
- **4-Tab 设置控制台与三层对话框小卡片**：设置页升级为 Bento 摘要头 + 4-Tab（概览与额度 / 模型与倍率 / 能力与偏好 / 登录与运维）并注入自定义导航图标；对话框升级为 L1 积分胶囊（非豆包模型默认隐藏、可选迷你图标）+ L1b 模型窗口/读图徽章 + L2 3-Tab 悬浮小卡片（Pin、卡内签到、2×3 方案 A 防重复填入快捷模板、动态 ACP 指令与云端会话摘要）+ L3 条件上下文条（任务中止/Plan 审批/Goal 终止/余额告急）。
- **跨设备云端会话与 CLI 守护服务运维**：支持云端会话列表、Markdown 摘要导出插入、重命名、删除及 Plan/Goal 审批；支持后台服务启停重启与一键健康诊断。
- **安全与持久化加固**：全路由升级 DSH 0.4 `auth: 'required'` 与 `ctx.connection.admit` 软准入守卫；积分账本持久化 7 天 / 300 条（`$DSH_HOME/dsh-connect-doubao-points-ledger.json`）；签到补齐 `msToken` / `web_tab_id`，识别 `710010702`（`client_required`）并收敛失败详情为纯数字错误码。

### 使用计划、目标与技能

1. **发起计划或目标**：在对话框的豆包浮层打开「上游能力」，输入内容并点击对应按钮。每个新计划或目标都使用独立 CLI 会话，不继承当前对话历史，可能消耗积分。普通聊天或 ACP 计划模式的文本不会自动变成可审批的计划。
2. **查看和控制**：在输入框上方查看计划全文，再批准或提出修改意见。修订后必须重新审阅。收起只移除本地提示，不删除云端会话。目标可更新或终止；「已设置」只表示 CLI 已确认设置，不代表持续监控云端进度。插件重启后不恢复审批状态。
3. **取消任务**：对话、生图、原生技能和计划/目标命令共用任务列表。取消排队中的任务不会打断正在运行的任务。旧宿主未提供会话 ID 时，原生技能任务会在各对话间共享。取消本地进程不保证云端操作或扣费已撤销。若在批准或修订命令发出后取消，旧计划将不能再次批准，请先核对云端会话。
4. **核对技能**：在设置「能力与偏好」展开或刷新技能清单。数量取决于 CLI、账号和本地目录。目录只能缩小已启用工具的适用范围；本地同名、不可用和未分组技能不会自动获得原生工具权限。
5. **查找文件与费用**：正文图片保存在 `$DSH_HOME/doubao-images/`；原生技能的图片、视频、音频、文档和网页默认缓存到 `$DSH_HOME/doubao-artifacts/`，后续写入时清理超过 14 天的缓存，不清理指定输出目录中的副本。积分账本按模型、技能和工作流分别记录成功调用；无法可靠计量时显示 `--`。

### 对话、工具与速度
- **官方 CLI 模型目录与逐模型推理档位**：从 `doubao model list --json` 拉取模型清单与各模型声明的 `efforts`（如 `low/medium/high/xhigh/max`），选择器只提供该模型真正支持的档位。包含豆包系模型以及 `person-*` 第三方模型（DeepSeek、Kimi、Qwen、GLM、MiniMax 等，具体以账号菜单为准）。
- **常驻 ACP 会话池**：文本对话优先复用 `doubao acp serve`，默认最多保留 8 个会话，空闲 60 分钟后回收。模型调用按入队顺序串行执行，取消排队不影响正在运行的请求。
- **长任务不会共用一个倒计时**：对话默认没有整轮时限。CLI 执行工具期间暂停普通空闲计时，每个工具单独计时，进度更新不会延长时限。若某个工具超时，插件停止该轮、释放队列，不自动重发。云端操作可能已经执行，重试前请先核对结果。
- **`-p` 兜底**：ACP 在尚未输出内容或调用工具时遇到可回退错误，才会在新线程用完整历史重试。已有输出、执行过工具、收到终态、超时或取消时不重放。
- **多轮续聊与工具契约减负**：续聊优先复用同一线程/热会话，只发增量输入；完整工具 schema 契约只在首轮或工具列表变化时发送，续聊保留工具调用提醒并照常解析工具围栏。
- **工作区工具模拟（`toolEmulation`，默认开启）**：把 DSH 本轮声明的工具转成提示词契约，模型用 `doubao-tool` 围栏输出调用，插件解析成 OpenAI `tool_calls` 交回 DSH。真正的文件与命令执行都在 **DSH 宿主**内完成并沿用会话权限；CLI 子进程 `cwd` 固定在隔离目录 `$DSH_HOME/doubao-cli-workspace`（权限 `ask_always` 并附带禁止调用自带本地工具的约束）。
- **PTC 预设**：若本轮只声明 `run_code`，插件会在首轮和续聊中引导模型用 `doubao-tool` 围栏交给 DSH 执行。每轮只允许一个程序；普通 JSON 示例不会触发执行。若仍出现 `Function(run_code) not found`，请改用 `standard` 预设，核对已完成的操作后只重试未完成的步骤。插件不会因该错误自动重放。

### 同步删除云端会话（默认关闭）

在「登录与运维 → 跨设备云端会话」开启「同步删除豆包云端会话」。**云端删除不可撤销**。仅在开启期间为新建的模型对话建立关联，不扫描历史会话。同一个 DSH 会话重新生成或重放历史时，可能关联多个云端会话。

仅当宿主确认永久删除，并且开关仍然打开、CLI 账号与创建时一致时，插件才会删除关联会话。归档、关闭窗口、释放会话或卸载插件不会触发删除。宿主缺少会话 ID 或永久删除事件、无法核对账号或同步失败时，请在云端会话面板核对后手动处理。

### 上下文窗口与自动压缩防「爆」
- **窗口对齐上游**：按模型下发上游 `total_window_size`（豆包系 256,000 tokens，`person-*` 系列 300,000 tokens，`image-gen` 256,000），替代旧的固定 128k。
- **及时压缩与护栏**：配合 DSH `compaction-basic` 在到达窗口阈值前自动压缩本地历史（留约 3.2 万 token 余量）；全量重发 prompt 采用双上限裁剪（≤880,000 字节且 ≤235,000 Unicode 码点，远离 CLI 1 MiB / 262,144 码点硬墙）；续聊校验已交付的完整消息前缀（`prefixHash`），一旦本地压缩/回退/改写历史立即弃用旧云端线程改开新线程，防止新旧上下文叠加撑爆。

### 流式输出与耗时统计
- 上游分段返回时，插件通过 SSE 立即转发推理和正文。可能是工具调用的围栏会暂存，等完整回复解析通过后才发送 `tool_calls`。只有上游没有提供增量、仅返回最终结果时，才按约 45 tok/s 分片发送（纯文本最多 8 秒，含工具调用最多 0.9 秒）。
- 统计卡片显示首字时间和平均整轮耗时，并把成功请求分为 CLI 排队、上游执行、后处理与发送三段。计时从调用上游开始，不含额度预检和提示词准备。首字时间与这些阶段有重叠，不能再相加。

### Seedream 生图与参考图生图
- 模型选择器中选 `image-gen`（豆包 生图 / Seedream）：纯文字自动走 `image_gen`（文生图）；直接粘贴/拖入 1–10 张参考图（或传图片 URL）自动走 `FileBatchUpload` → `image_edit` 像素级参考图生图/改图/多图融合，并自动排除原参考图链接避免回流。原生工具 `doubao_generate_image` 亦支持 `referenceImages` 与 `modelVersion` 参数。

- 如需指定处理生图指令的文本模型，在豆包设置的 **模型与倍率 → 生图调度文本模型** 选择账号目录中的模型（例如 DeepSeek）。选择后立即保存，对 `image-gen` 和 `doubao_generate_image`（含 `design`）都生效，不改变普通聊天、下方模型勾选或 Seedream 版本。模型下架或目录无法核实时，插件停止提交，不会自动切换模型。恢复默认后，`image-gen` 使用 Auto，原生图片工具使用 CLI 默认模型。
- 该设置控制插件传给 CLI 的 `--model`，不保证上游支持所选模型调用图片工具，也不限制单次积分消耗。

### 模型倍率标签
- **模型选择器按钮**：模型名旁显示紧凑数字倍率（如 `0.01x`、`0.05x`），鼠标悬停可查看完整标签原文（如 `限时优惠 0.05x`）。
- **模型下拉列表与设置卡片模型清单**：显示完整倍率/活动标签。
- 倍率读取自豆包模型菜单 `tag_list`（本地菜单缓存，60 秒内存缓存），仅作展示、不参与计费，实际扣费以豆包结算为准。
- 标签组件使用 `single` 槽位低优先级竞争并**非破坏委托**其他 provider 标签：豆包模型显示倍率，WorkBuddy 等其他插件的模型标签原样保留。没有数值倍率的条目（如菜单标「小额免费」的 Auto 或生图）不显示倍率标签。

### 积分余额胶囊与调用消耗
- 选中豆包模型时，模型选择器旁的工具栏显示 **`积分 xxx`** 余额胶囊（剩余积分优先取上游官方 `quota_remaining_amount`，回退到套餐与赠送额度剩余之和；剩余 ≤10% 时高亮提醒）。
- **点击胶囊展开明细**：
  - 可用积分总额、套餐名、剩余百分比进度条；
  - 套餐积分 / 活动赠送额度各窗口的剩余、已用/总量与到期倒计时（或「开始使用后计时」）；
  - 右上角「刷新」按钮立即强制刷新；平时每 5 分钟自动静默刷新余额。
- **积分消耗明细（可展开、可上下滑动）**：弹层下半部分可点击标题展开/收起（默认展开），展示：
  - 各模型调用次数和已测积分；今日、全部记录和各模型的汇总均区分已测与未测；
  - **可上下滚动的明细列表**（每次调用的模型名、估算消耗、时间、耗时与估算输入/输出 token）；
  - 「清空消耗记录」按钮。
- **如何读数**：插件用同一账号调用前后的整数余额差估算消耗，不使用面板缓存。`0 积分` 表示未观察到整数扣减，不代表免费。若检测到赠送额度变化、计数器重置、读数矛盾或并发消耗无法归属，该次显示 `--`，不计入已测合计。例如 `4 次 · 已测 6 积分 · 2 次未测` 只说明其中两次合计测得 6 分。
- **记录范围**：本地保留最近 7 天内最多 300 条成功调用，重启后仍可查看。上游已成功的调用即使在本地发送回复时断连，也会保留一条账本记录，但不会计为成功交付或接续该轮会话。未收到成功结果的调用不入账，不代表上游未扣费。账本不是官方账单，也不能限制单次费用。

### 额度看板与每日签到
- **只读额度面板**：打开时读取（5 分钟缓存、30 秒防连点），支持手动「刷新额度」；套餐积分与赠送额度分开显示剩余和到期时间，跟随宿主浅色/深色主题。
- **手动签到**：点击「立即签到」。若返回 `710010702`（`client_required`），请在**豆包官方客户端**签到，再回卡片点击「刷新签到状态」。无论手动还是自动签到收到此错误，插件都会暂停当天的自动重试，次日按北京时间恢复。
- **自动签到（`autoCheckin`，默认关闭，可在卡片开启）**：在宿主进程内定时（不依赖卡片是否打开），按**北京时间 09:00 后、每小时最多 1 次、每天最多 3 次**执行，成功后当天停止；登录失效或触发风控等需人工处理的错误当天不重试。1.0.0 加固内容：
  - 请求带 **15 秒超时**，网络/超时异常按小时重试、不会卡死「签到中…」；
  - 第 3 次失败**立即**结算并记录失败原因（不多等 1 小时）；
  - **手动签到成功会同步调度器**，当天不再整点补发；
  - 按签到账号分别记录当日状态，原子写入 `$DSH_HOME/dsh-connect-doubao-autocheckin.json`。热载、重启或同一账号重新登录不会清除当天的客户端签到限制；启动后约 3 秒做一次补检；
  - **卡片显示自动签到真实状态**（今日已由自动签到完成 / 今日已签到 / 尚未执行 / 重试中 / 具体失败原因）并附「刷新签到状态」按钮（卡片本身不做后台轮询）。

### 界面预览（v2.0.0）

| 悬浮弹窗「额度与消耗」 | 悬浮弹窗「上游能力」 | 悬浮弹窗「热池与状态」 |
| :---: | :---: | :---: |
| ![悬浮弹窗「额度与消耗」](docs/assets/dsh-connect-doubao-popover-quota.png) | ![悬浮弹窗「上游能力」](docs/assets/dsh-connect-doubao-popover-capabilities.png) | ![悬浮弹窗「热池与状态」](docs/assets/dsh-connect-doubao-popover-pool.png) |

![设置页「模型与倍率」：支持按厂商筛选，查看上下文长度、读图徽章、推理档位与倍率](docs/assets/dsh-connect-doubao-settings-section.png)

![设置页「登录与运维」：ACP 热池管理、跨设备云端会话与 CLI 守护服务诊断](docs/assets/dsh-connect-doubao-settings-ops.png)

---

## 3. 安装

```bash
# ① 通过 DSH CLI 安装（推荐，npm 预构建包）
dsh plugin --profile desktop add dsh-connect-doubao

# ② 先在 npm 全局安装再挂到 DSH
npm install -g dsh-connect-doubao
dsh plugin --profile desktop add dsh-connect-doubao

# ③ 本地源码开发（link: 方式，改代码后只需 npm run build）
dsh plugin --profile desktop add "E:\path\to\dsh-connect-doubao"
```

安装后在 DSH 里进入 **设置 → 豆包**（或插件配置中的豆包卡片）：
1. 在卡片**顶部**完成「登录豆包 CLI」（或终端 `doubao login`）——模型对话即可使用；
2. 如需额度卡片、积分余额与每日签到，再在卡片**底部**点「重新登录」扫码一次（Cookie 会 DPAPI 密封在本机）。

### 支持的版本与依赖约定

| 项目 | 版本/说明 |
| --- | --- |
| DeepSeek Harness (`engines.dsh`) | `>=0.3.0-rc.1 <0.4.0 \|\| >=0.4.0-0 <0.5.0-0`（已在 `0.4.0-rc.1` 实测） |
| `@earendil-works/pi-ai` | `^1.9.0`（宿主 `0.4.0-rc.1` 实测为 `1.11.0`） |
| Node.js | `^22.19.0 \|\| >=24.0.0` |

官方 `@deepseek-ai/*` 包全部声明在 `peerDependencies` 中（不打包进产物，由宿主提供）；客户端产物为 `window.__ModuleLoader__.load` 包裹的 CommonJS。

---

## 4. 配置项与环境变量

### 插件配置字段（持久化在 `$DSH_HOME/dsh-connect-doubao.settings.json`）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabledModelIds` | `[]`（全部提供） | 非空时，选择器只显示勾选的可用模型。旧模型全部下架时，请刷新并重新勾选，或清空以显示全部 |
| `imageTextModelId` | 未指定 | 生图调度文本模型 ID。留空时 `image-gen` 使用 Auto，原生图片工具使用 CLI 默认模型 |
| `toolEmulation` | `true` | 提示词模拟工具调用（`doubao-tool` 围栏 → `tool_calls`），关闭后模型不接收工具契约 |
| `autoCheckin` | `false` | 开启每天自动签到（北京时间 09:00 后，每小时最多 1 次，每天最多 3 次） |
| `syncDeleteCloudSessions` | `false` | 永久删除 DSH 会话时，同步删除同一 CLI 账号下已关联的云端会话（不可撤销） |
| `profileDir` | `""`（自动探测） | 指定豆包客户端 `User Data` 目录（仅用于读取本地菜单缓存中的上下文窗口与倍率标签） |
| `showNonDoubaoTrigger` | `false` | 非豆包模型下是否在对话框右侧显示迷你豆包技能图标（默认完全隐藏） |
| `lowPointsThresholdPercent` | `10` | 低余额高亮提醒阈值百分比（范围 `5–30`） |
| `enabledSkillGroups` | `["creative","mediakit","office"]` | 启用的上游技能分组（可选：`creative` / `mediakit` / `office` / `lark` / `browser` / `cron` / `giftcard`） |
| `extraSkillDirs` | `[]` | 额外透传给 CLI 的本地 `--skill-dir` 目录列表 |
| `acpDefaultMode` | `"default"` | ACP 默认执行模式（`default` 或 `plan`） |

### 常用环境变量

| 变量 | 作用 |
| --- | --- |
| `DSH_HOME` | DSH 数据根目录（默认 `~/.dsh`，更改后重启 DSH） |
| `DSH_DOUBAO_CLI_BIN` | 指定豆包 CLI 可执行文件路径（默认自动探测原生 `doubao.exe`） |
| `DSH_DOUBAO_CLI_CWD` | 指定 CLI 子进程隔离工作目录（默认 `$DSH_HOME/doubao-cli-workspace`） |
| `DSH_DOUBAO_IDLE_TIMEOUT_MS` | 无新输出时的空闲时限（毫秒），默认文本对话 30 分钟、`image-gen` 4 分钟；`0` 仅关闭空闲计时 |
| `DSH_DOUBAO_TOOL_TIMEOUT_MS` | 单次 CLI 工具时限（毫秒），默认 2 小时（`7200000`）；`0` 关闭此保护，卡住时需手动取消 |
| `DSH_DOUBAO_PROFILE` | 指定豆包配置目录覆盖路径 |
| `DSH_DOUBAO_DEBUG_PROMPT=1` / `DSH_DOUBAO_DEBUG_PLAN=1` | 本地诊断日志（记录长度与是否续聊，不把凭据发给第三方） |
| `DSH_DOUBAO_DIAGNOSTICS=1` | 开启本地结构化诊断：JSONL 追加到 `$DSH_HOME/doubao-diagnostics.log`，只记计数、原因码与模型窗口数值（工具拒绝、窗口来源、上下文预算/裁剪、ACP 回退、热会话废弃），不记提示词、工具参数、凭据、路径或原始错误文本；默认关闭，不改变行为 |

两项时限均接受 `0` 到 `2147483647` 的十进制整数，其他值使用各自的默认值。需要单个工具运行超过 2 小时时，可在启动 DSH 前设置 `DSH_DOUBAO_TOOL_TIMEOUT_MS=14400000`（4 小时），无需同时修改空闲时限。

ACP 和 `-p` 的单条 JSON 输出上限为 16 MiB（按 UTF-8 字节计算），不限制整轮累计输出。若工具超时或单条输出超限，插件不会自动重发。请先确认工具是否已执行，再决定是否缩小输出范围后重试。

---

## 5. 工作原理与 HTTP 路由

```
DSH (pi-ai / LlmAdapter)
  └─ doubao-adapter (PiAiAdapter)
       └─ 本机 loopback shim（仅监听 127.0.0.1，带每进程随机 Bearer 密钥）
            ├─ 文本对话：常驻 ACP 会话池（doubao acp serve）──► 豆包官方上游
            │             └─ 失败且未出字时兜底：doubao -p -（stream-json）
            ├─ 生图 image-gen：doubao -p（Seedream 提示包装 + 多路图片提取）
            └─ 模型目录：doubao model list --json + 本地菜单缓存（窗口 / 倍率）

设置卡片 / 积分胶囊 ──► /plugins/dsh-connect-doubao/* 只读/受保护路由
                          ├─ 模型/消耗记录：进程内存快照
                          └─ 额度与签到：纯 Cookie HTTP（DPAPI 密封会话）──► www.doubao.com
```

主要 HTTP 路由（均挂在 `/plugins/dsh-connect-doubao` 下，接受宿主 `webServer` 鉴权，并做回环 Host/Origin 检查；写操作 POST 还要求 `x-dsh-doubao-write: 1` 请求头）：

- `GET /quota`、`POST /quota`：读取 / 强制刷新额度（含官方 `remainingPoints`）。
- `GET /catalog`、`POST /catalog`：模型清单（含 `rate` 倍率标签与推理档位）。
- `GET /checkin`、`POST /checkin`：读取签到状态（附带 `auto` 自动签到状态）/ 手动签到。
- `GET /stats`、`POST /stats`：插件运行统计读取与清零。
- `GET /points-usage`、`POST /points-usage`：模型调用积分消耗账本读取 / 清空记录。
- `GET|POST /cli`：官方豆包 CLI 登录状态查询与卡片内扫码登录控制。
- `GET|POST /acp-pool`：常驻 ACP 热池状态快照、动态指令列表与重置。
- `GET /skills`：实时查询官方在线技能与本地 `--skill-dir` 技能清单。
- `GET|POST /tasks`：长耗时任务进度、中止与 Plan/Goal 审批状态。
- `GET|POST /cloud-sessions`：跨设备云端会话列表、导出摘要、重命名、删除与 Plan/Goal 操作。
- `GET|POST /system`：CLI 守护服务状态控制（启停重启）与一键健康诊断。

---

## 6. 命令行只读诊断（不消耗推理额度）

安装 npm 包后提供两个 bin，**都不会发送对话推理请求、不消耗模型额度**：

```bash
# 逐项打印体检结果（[OK] / [WARN] 及下一步提示），CLI 就绪退出码为 0，否则为 1
dsh-connect-doubao-doctor

# 输出 JSON 摘要（CLI 版本/登录态/模型样例、额度卡片、签到状态），CLI 登录可用退出码为 0
dsh-connect-doubao-probe
```

`doctor` 检查 7 项：豆包 CLI 二进制与版本、CLI 在线登录态、CLI 模型目录、Cookie 会话可解密性、账号接口连通性、额度读取、每日签到状态。

---

## 7. 开发与检查

```bash
npm ci
npm run typecheck   # Node 与 Client 两套 TypeScript 严格检查
npm run build       # Node ESM + Browser CJS 两套 tsdown 构建
npm run test        # Vitest 测试套件
npm run check       # 以上全部 + locale 字面量校验

# 完整的本地发布前检查（含上面的 check，会重新构建 lib/）
npm run check:compat -- --warm-cache  # 首次准备 DSH 0.3 依赖，需要联网
npm run check:release
```

Windows CI 在 Node 22.19.0 和 24.x 上执行同一套检查。除常规测试外，还验证客户端加载、市场清单、宿主兼容性、实际 npm 包及 Git 元数据。单独运行 `npm run check:package` 会对已有构建打包、离线安装并按包名导入，不执行安装钩子。随后使用已安装的包、本机回环 HTTP 和模拟 ACP 子进程，验证冷启动首轮、会话隔离、取消和工具超时后的恢复、历史编辑和资源释放，不连接真实豆包账号。桌面端验收和发布步骤见 [发布检查清单](./RELEASE-CHECKLIST.md)。

`npm run check:compat` 使用真实的 Cordis、DSH LLM 与 pi-ai 依赖，分别验证 DSH `0.3.0-rc.1` + pi-ai `1.9.0`、DSH `0.4.0-rc.1` + pi-ai `1.11.0` 的注册、模型发现与热更新、流式调用和卸载；CLI 和 HTTP 响应由测试提供，不启动桌面端，也不访问真实账号或产生扣费。可用 `npm run check:compat -- 0.4` 单测项目锁定版本。

详细架构与实测数据见 **[docs/CLI-UPSTREAM.md](./docs/CLI-UPSTREAM.md)**，逐版本变更见 **[CHANGELOG.md](./CHANGELOG.md)**。

---

## 8. 已知限制（如实说明）

- **仅支持 Windows x64**：额度与签到的 Cookie 会话用 Windows DPAPI 密封，其他系统不支持该通道。
- **首字延迟来自上游任务管线**：豆包 CLI 是任务执行管线，上游仍有排队与首字等待（热 ACP 已大幅缩短进程侧开销，但无法消除云端排队）；文本到达可能呈多段或短窗口突发，因此卡片展示首字与整轮耗时而非「逐 token 解码速度」。
- **工具调用为提示词模拟**：依赖模型按 `doubao-tool` 围栏格式输出（支持紧贴正文与多行 JSON 容错），未声明的工具会被拒绝；行为稳定性与上游模型遵循指令能力相关。
- **积分不是逐笔账单**：上游按整数积分结算，小额消耗可能显示 `0`。余额不可读、预检过期、账号切换或多轮用量无法区分时显示 `--`，不计入消耗合计。其他设备同时使用同一账号也可能影响差值。
- **倍率为菜单参考值**：来自模型菜单 `tag_list`（读取本地菜单缓存），活动标签会随官方调整变化；仅作展示，不作为实际扣费凭证。

---

## 贡献与许可证

- 欢迎通过 Fork + Pull Request 贡献代码或文档，请按 `CONTRIBUTING.md` 与 PR 模板写清「具体更新了什么」，作者审核后合并。
- 本项目不代表字节跳动或豆包官方立场；使用官方豆包 CLI 与账号额度时请遵守豆包服务条款。

[MIT License](./LICENSE) · 感谢 DeepSeek Harness 社区与官方豆包 CLI 团队。

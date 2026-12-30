# DSH Connect Doubao

[![npm version](https://img.shields.io/npm/v/dsh-connect-doubao.svg)](https://www.npmjs.com/package/dsh-connect-doubao)
[![license](https://img.shields.io/npm/l/dsh-connect-doubao.svg)](./LICENSE)
[![dshfind](https://img.shields.io/badge/dshmarket-dshfind-blueviolet)](https://dshfind.dev)

> **2.0.0 正式版**：把**豆包（Doubao）官方 CLI** 完整接入 DeepSeek Harness。支持多模型对话与工作区 `Read` 入站读图、提示词模拟工具调用、推理强度档位与常驻 ACP 会话池（附 `-p` 兜底）；映射全部 **31 项上游在线技能**并提供最多 **10 个原生 DSH 工具**、多模态产物落盘引擎、跨设备云端会话管理、CLI 守护服务控制与健康诊断、DSH 0.4 路由准入守卫、7 天持久化积分账本，以及全新 **4-Tab 设置控制台**与**三层对话框小卡片**（积分胶囊、方案 A 防重复填入悬浮面板、条件上下文条）。主支持 Windows x64；Linux / macOS 的浏览器扫码登录与 Cookie 会话（额度、签到）同样可用。

![设置页「能力与偏好」：7 大功能分组控制 31 项官方在线技能](docs/assets/dsh-connect-doubao-quota-card.png)

---

## 1. 架构与登录方式（两种登录各管各的）

1.0.0 起彻底移除了老版本使用的 `/chat/completion` Cookie 直连、CDP 页面中转、`tool_local` 任务应答和客户端缓存模型发现。插件内部只有两条互不依赖的通道：

| 通道 | 负责什么 | 怎么登录 | 鉴权/凭据落盘 |
| --- | --- | --- | --- |
| **官方豆包 CLI**（主通道） | 对话、多轮续聊、提示词模拟工具调用、推理强度选择、模型列表、Seedream 生图 | 终端执行 `doubao login`，或在 DSH 设置 → 豆包卡片**顶部**点「登录豆包 CLI」扫码 | 由官方 CLI 自己保管登录态 |
| **Cookie 会话**（辅助通道） | 设置卡片额度面板、手动/自动每日签到、积分余额与消耗查询 | DSH 设置 → 豆包卡片**底部**点「重新登录」，在拉起的独立 Chromium 窗口扫码一次 | Windows 用 **DPAPI** 密封到 `%USERPROFILE%\.dsh\doubao-credentials-browser.dpapi`；Linux 存入系统钥匙串（libsecret / `secret-tool`），macOS 存入登录 Keychain，均不写明文文件 |

- **只登录豆包 CLI 就能正常对话和生图**；Cookie 会话没登录只影响额度面板和签到，不阻塞模型调用。
- 对话过程**不需要**启动豆包桌面客户端，也不需要开调试端口。
- 插件不会把 Cookie、sessionid 或 msToken 写进日志、命令行参数或返回给前端的 JSON。

### 前置条件

| 项目 | 要求 |
| --- | --- |
| **操作系统** | 主支持 **Windows x64**；Linux / macOS 的浏览器登录与 Cookie 会话可用（Windows 用 DPAPI 密封，Linux 存入系统钥匙串，macOS 存入 Keychain） |
| **官方豆包 CLI** | 已安装 `@bytedance/doubao-cli`（插件优先使用 `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe` 原生二进制；可用环境变量 `DSH_DOUBAO_CLI_BIN` 指定） |
| **浏览器** | 本机装有 Chrome / Edge / Chromium 等 Chromium 内核浏览器（仅用于额度/签到的扫码登录窗口；没有独立浏览器时会回退到 DSH 自带 Electron 内核） |
| **系统钥匙串** | Linux：已安装 `libsecret-tools`（提供 `secret-tool`）且 Secret Service 可用（GNOME Keyring / KWallet）；macOS 使用系统自带 Keychain |
| **DeepSeek Harness** | `>=0.3.0-rc.1 <0.4.0` 或 `>=0.4.0-0 <0.5.0-0`（本次在 DSH `0.4.0-rc.1` 实测） |

---

## 2. 功能特性（2.0.0）

### 2.0.0 重点新增
- **入站多模态读图与参考图生图桥接**：全量模型（含生图 `image-gen`）均声明 `input: ['text', 'image']` 并接入宿主 `attachments` 服务；通过 `src/doubao-image-input.ts` 将 base64 图片按 SHA-256 去重落盘到 `cliWorkdir()/uploads`（上限 20 MB、保留 7 天），对话模型由 CLI 自带 `Read` 工具读取（ACP 仅放行工作区内只读 `Read` 权限），生图模型则走 `FileBatchUpload` → `image_edit` 完成像素级参考图生图（最多 10 张，支持本地附件与 `http(s)` 链接）。
- **31 项官方在线技能与最多 10 个原生 DSH 工具**：按 7 组权限管理——创意/MediaKit/办公 3 组默认开启（`doubao_generate_image`、`doubao_generate_video`、`doubao_generate_music`、`doubao_visualize`、`doubao_mediakit`、`doubao_office_doc`），飞书套件/真实浏览器自动化/云端定时任务/礼品卡兑换 4 组默认关闭按需勾选（`doubao_lark_action`、`doubao_browser_agent`、`doubao_cron`、`doubao_redeem_gift_card`，其中礼品卡强制两步确认）。配套多模态产物落盘引擎（`src/doubao-artifacts.ts`）。
- **4-Tab 设置控制台与三层对话框小卡片**：设置页升级为 Bento 摘要头 + 4-Tab（概览与额度 / 模型与倍率 / 能力与偏好 / 登录与运维）并注入自定义导航图标；对话框升级为 L1 积分胶囊（非豆包模型默认隐藏、可选迷你图标）+ L1b 模型窗口/读图徽章 + L2 3-Tab 悬浮小卡片（Pin、卡内签到、2×3 方案 A 防重复填入快捷模板、动态 ACP 指令与云端会话摘要）+ L3 条件上下文条（任务中止/Plan 审批/Goal 终止/余额告急）。
- **跨设备云端会话与 CLI 守护服务运维**：支持云端会话列表、Markdown 摘要导出插入、重命名、删除及 Plan/Goal 审批；支持后台服务启停重启与一键健康诊断。
- **安全与持久化加固**：全路由升级 DSH 0.4 `auth: 'required'` 与 `ctx.connection.admit` 软准入守卫；积分账本持久化 7 天 / 300 条（`~/.dsh/dsh-connect-doubao-points-ledger.json`）；签到补齐 `msToken` / `web_tab_id`，识别 `710010702`（`client_required`）并收敛失败详情为纯数字错误码。

### 对话、工具与速度
- **官方 CLI 模型目录与逐模型推理档位**：从 `doubao model list --json` 拉取模型清单与各模型声明的 `efforts`（如 `low/medium/high/xhigh/max`），选择器只提供该模型真正支持的档位。包含豆包系模型以及 `person-*` 第三方模型（DeepSeek、Kimi、Qwen、GLM、MiniMax 等，具体以账号菜单为准）。
- **常驻 ACP 会话池加速**：文本对话优先走常驻 `doubao acp serve` 热会话池（LRU 上限 3 个进程、空闲 20 分钟自动回收杀进程树，退出/热载自动清理），避免每轮冷启动进程。实测首轮首字（TTFT）由旧 `-p` 冷启动约 19 秒降至约 4.4–5 秒，正文按多段流式推送。
- **`-p` 安全兜底**：若 ACP 在尚未吐出任何文字前失败，自动回退到 `doubao -p --output-format stream-json` 在干净新线程用全量历史完成本轮（不重复追加到旧线程）；已吐出文字则直接报错，绝不重发。
- **多轮续聊与工具契约减负**：续聊优先复用同一线程/热会话，只发增量输入；完整工具 schema 契约只在首轮或工具列表变化时发送，续聊只带一行短提醒但照常解析工具围栏。
- **工作区工具模拟（`toolEmulation`，默认开启）**：把 DSH 本轮声明的工具转成提示词契约，模型用 `doubao-tool` 围栏输出调用，插件解析成 OpenAI `tool_calls` 交回 DSH。真正的文件与命令执行都在 **DSH 宿主**内完成并沿用会话权限；CLI 子进程 `cwd` 固定在隔离目录 `~/.dsh/doubao-cli-workspace`（权限 `ask_always` 并附带禁止调用自带本地工具的约束）。

### 上下文窗口与自动压缩防「爆」
- **窗口对齐上游**：按模型下发上游 `total_window_size`（豆包系 256,000 tokens，`person-*` 系列 300,000 tokens，`image-gen` 256,000），替代旧的固定 128k。
- **及时压缩与护栏**：配合 DSH `compaction-basic` 在到达窗口阈值前自动压缩本地历史（留约 3.2 万 token 余量）；全量重发 prompt 采用双上限裁剪（≤880,000 字节且 ≤235,000 Unicode 码点，远离 CLI 1 MiB / 262,144 码点硬墙）；续聊校验前缀消息指纹（`tailHash`），一旦本地压缩/回退/改写历史立即弃用旧云端线程改开新线程，防止新旧上下文叠加撑爆。

### 输出速度统计与流量平滑
- 豆包 CLI 的正文由上游集中返回而非逐 token 解码。为避免 DSH 原生「会话统计 → 输出速度（TPS）」把 1 毫秒集中送达算成几十万 tok/s，插件在自身 SSE 出口按目标约 45 tok/s 对输出分片做**真实时间表平滑发送**（纯文本窗口最长 8 秒、工具调用轮最长 0.9 秒；不伪造 usage 和时间戳），使原生统计稳定落在合理区间。
- 插件自身统计卡片的「响应速度」展示纯墙钟事实：**首字 TTFT + 平均整轮耗时**。

### Seedream 生图与参考图生图
- 模型选择器中选 `image-gen`（豆包 生图 / Seedream）：纯文字自动走 `image_gen`（文生图）；直接粘贴/拖入 1–10 张参考图（或传图片 URL）自动走 `FileBatchUpload` → `image_edit` 像素级参考图生图/改图/多图融合，并自动排除原参考图链接避免回流。原生工具 `doubao_generate_image` 亦支持 `referenceImages` 与 `modelVersion` 参数。

### 模型倍率标签
- **模型选择器按钮**：模型名旁显示紧凑数字倍率（如 `0.01x`、`0.05x`），鼠标悬停可查看完整标签原文（如 `限时优惠 0.05x`）。
- **模型下拉列表与设置卡片模型清单**：显示完整倍率/活动标签。
- 倍率读取自豆包模型菜单 `tag_list`（本地菜单缓存，60 秒内存缓存），仅作展示、不参与计费，实际扣费以豆包结算为准。
- 标签组件使用 `single` 槽位低优先级竞争并**非破坏委托**其他 provider 标签：豆包模型显示倍率，WorkBuddy 等其他插件的模型标签原样保留。没有数值倍率的条目（如菜单标「小额免费」的 Auto 或生图）不显示倍率标签。

### 积分余额胶囊与对话模型调用消耗
- 选中豆包模型时，模型选择器旁的工具栏显示 **`积分 xxx`** 余额胶囊（剩余积分优先取上游官方 `quota_remaining_amount`，回退到套餐与赠送额度剩余之和；剩余 ≤10% 时高亮提醒）。
- **点击胶囊展开明细**：
  - 可用积分总额、套餐名、剩余百分比进度条；
  - 套餐积分 / 活动赠送额度各窗口的剩余、已用/总量与到期倒计时（或「开始使用后计时」）；
  - 右上角「刷新」按钮立即强制刷新；平时每 5 分钟自动静默刷新余额。
- **对话模型调用消耗（可展开、可上下滑动）**：弹层下半部分可点击标题展开/收起（默认展开），展示：
  - 各模型调用次数与累计消耗积分汇总小标签；
  - **限高可上下滚动的明细列表**（每次调用的模型名、实测扣减积分 `-X 积分`、时间、耗时与估算输入/输出 token）；
  - 「清空消耗记录」按钮。
- **消耗按账户余额差值实测，不虚报**：豆包 CLI 不回传单次扣费字段，插件在每轮调用前并发读一次账户剩余积分、响应结束后后台再读差值作为本轮扣减积分（全程不阻塞回复与首字）。上游按整数积分结算，不足 1 积分的微调可能显示 `0`；记录仅保留当前插件进程内最近 100 条，重启清零，失败/取消调用不计入。

### 额度看板与每日签到
- **只读额度面板**：打开时读取（5 分钟缓存、30 秒防连点），支持手动「刷新额度」；套餐积分与赠送额度分开显示剩余和到期时间，跟随宿主浅色/深色主题。
- **手动签到**：点「立即签到」即可（上游幂等，重复调用不多发奖励）。
- **自动签到（`autoCheckin`，默认关闭，可在卡片开启）**：在宿主进程内定时（不依赖卡片是否打开），按**北京时间 09:00 后、每小时最多 1 次、每天最多 3 次**执行，成功后当天停止；登录失效或触发风控等需人工处理的错误当天不重试。1.0.0 加固内容：
  - 请求带 **15 秒超时**，网络/超时异常按小时重试、不会卡死「签到中…」；
  - 第 3 次失败**立即**结算并记录失败原因（不多等 1 小时）；
  - **手动签到成功会同步调度器**，当天不再整点补发；
  - 状态原子持久化到 `~/.dsh/dsh-connect-doubao-autocheckin.json`，热载/重启不清零次数；启动后约 3 秒做一次补检；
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
2. 如需额度卡片、积分余额与每日签到，再在卡片**底部**点「重新登录」扫码一次（Cookie 会存入本机凭据库：Windows DPAPI / Linux 系统钥匙串 / macOS Keychain）。

### 支持的版本与依赖约定

| 项目 | 版本/说明 |
| --- | --- |
| DeepSeek Harness (`engines.dsh`) | `>=0.3.0-rc.1 <0.4.0 \|\| >=0.4.0-0 <0.5.0-0`（已在 `0.4.0-rc.1` 实测） |
| `@earendil-works/pi-ai` | `^1.9.0`（宿主 `0.4.0-rc.1` 实测为 `1.11.0`） |
| Node.js | `^22.19.0 \|\| >=24.0.0` |

官方 `@deepseek-ai/*` 包全部声明在 `peerDependencies` 中（不打包进产物，由宿主提供）；客户端产物为 `window.__ModuleLoader__.load` 包裹的 CommonJS。

---

## 4. 配置项与环境变量

### 插件配置字段（持久化在 `~/.dsh/dsh-connect-doubao.settings.json`）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabledModelIds` | `[]`（全部提供） | 在 DSH 模型选择器中启用哪些条目；空数组/未配置表示全部提供 |
| `toolEmulation` | `true` | 提示词模拟工具调用（`doubao-tool` 围栏 → `tool_calls`），关闭后模型不接收工具契约 |
| `autoCheckin` | `false` | 开启每天自动签到（北京时间 09:00 后，每小时最多 1 次，每天最多 3 次） |
| `profileDir` | `""`（自动探测） | 指定豆包客户端 `User Data` 目录（仅用于读取本地菜单缓存中的上下文窗口与倍率标签） |
| `showNonDoubaoTrigger` | `false` | 非豆包模型下是否在对话框右侧显示迷你豆包技能图标（默认完全隐藏） |
| `lowPointsThresholdPercent` | `10` | 低余额高亮提醒阈值百分比（范围 `5–30`） |
| `enabledSkillGroups` | `["creative","mediakit","office"]` | 启用的上游技能分组（可选：`creative` / `mediakit` / `office` / `lark` / `browser` / `cron` / `giftcard`） |
| `extraSkillDirs` | `[]` | 额外透传给 CLI 的本地 `--skill-dir` 目录列表 |
| `acpDefaultMode` | `"default"` | ACP 默认执行模式（`default` 或 `plan`） |

### 常用环境变量

| 变量 | 作用 |
| --- | --- |
| `DSH_DOUBAO_CLI_BIN` | 指定豆包 CLI 可执行文件路径（默认自动探测原生 `doubao.exe`） |
| `DSH_DOUBAO_CLI_CWD` | 指定 CLI 子进程隔离工作目录（默认 `~/.dsh/doubao-cli-workspace`） |
| `DSH_DOUBAO_PROFILE` | 指定豆包配置目录覆盖路径 |
| `DSH_DOUBAO_DEBUG_PROMPT=1` / `DSH_DOUBAO_DEBUG_PLAN=1` | 本地诊断日志（记录长度与是否续聊，不把凭据发给第三方） |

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
                          └─ 额度与签到：纯 Cookie HTTP（凭据库密封会话：DPAPI / libsecret / Keychain）──► www.doubao.com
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
npm install
npm run typecheck   # Node 与 Client 两套 TypeScript 严格检查
npm run build       # Node ESM + Browser CJS 两套 tsdown 构建
npm run test        # Vitest 测试套件
npm run check       # 以上全部 + locale 字面量校验

# 发布前本地门禁
node scripts/client-bundle-smoke.mjs
node scripts/validate-submission.mjs
node scripts/publish-checklist.mjs
```

当前测试基线：**34 个测试文件、334 个测试全部通过**（含 **318 个中英双语 locale 键**；所有推理与 HTTP 上游在测试中用假子进程或 mock 隔离，单元测试不访问真实个人 Cookie，也不读写真实状态文件）。详细架构与实测数据见 **[docs/CLI-UPSTREAM.md](./docs/CLI-UPSTREAM.md)**，逐版本变更见 **[CHANGELOG.md](./CHANGELOG.md)**。

---

## 8. 已知限制（如实说明）

- **平台差异**：额度与签到的 Cookie 会话在 Windows 用 DPAPI 密封；Linux 存入系统钥匙串（libsecret，需要 `libsecret-tools`），macOS 存入登录 Keychain；不再写明文凭据文件。官方 CLI 的其余能力以 CLI 自身支持的平台为准。
- **首字延迟来自上游任务管线**：豆包 CLI 是任务执行管线，上游仍有排队与首字等待（热 ACP 已大幅缩短进程侧开销，但无法消除云端排队）；文本到达可能呈多段或短窗口突发，因此卡片展示首字与整轮耗时而非「逐 token 解码速度」。
- **工具调用为提示词模拟**：依赖模型按 `doubao-tool` 围栏格式输出（支持紧贴正文与多行 JSON 容错），未声明的工具会被拒绝；行为稳定性与上游模型遵循指令能力相关。
- **积分消耗为整数差值口径**：上游按整数积分入账，极小消耗可能四舍五入记为 `0`；消耗明细只统计当前插件进程完成的调用，重启清零。
- **倍率为菜单参考值**：来自模型菜单 `tag_list`（读取本地菜单缓存），活动标签会随官方调整变化；仅作展示，不作为实际扣费凭证。

---

## 贡献与许可证

- 欢迎通过 Fork + Pull Request 贡献代码或文档，请按 `CONTRIBUTING.md` 与 PR 模板写清「具体更新了什么」，作者审核后合并。
- 本项目不代表字节跳动或豆包官方立场；使用官方豆包 CLI 与账号额度时请遵守豆包服务条款。

[MIT License](./LICENSE) · 感谢 DeepSeek Harness 社区与官方豆包 CLI 团队。

# 豆包返回 710022004 时如何处理

仅凭错误码无法确认拒绝原因。先检查已完成的步骤，尤其是文件写入、移动和提交操作，避免重复执行。

| 看到的提示 | 建议操作 |
|---|---|
| 请求被拒绝，原因未明 | 暂停连续重试。用同一账号查看豆包官方页面。若有验证提示，按页面指引完成。若没有，等几分钟后在新对话中发一条简短消息。正常后回到原任务，只继续未完成的步骤。 |
| 额度查询被拒绝 | 等几分钟后点击「刷新额度」。本次查询失败无法说明额度是否用尽。 |
| 明确要求滑块验证 | 在豆包官方页面手动完成验证。 |
| 插件提示本地冷却 | 本轮未发出请求。等待提示的时间结束，或在完成验证后按下文操作。 |

如果仍然失败，请反馈发生时间、插件版本、所选模型、任务模式、官方页面能否正常对话以及是否出现验证。无需发送登录凭据、原始请求或对话内容。

## 插件如何判断

模型请求收到原因不明的 `710022004` 或 HTTP 429 时，插件停止本轮并暂停模型请求至少 60 秒。HTTP 429 指定了更长等待时间时，插件会遵守该时间。排队中的请求会报告未发送，暂停结束后由用户决定是否继续。明确要求验证时仍需人工处理。

## 1. 历史样本

以下样本包含明确的滑块判定。其环境和时间仅适用于该次记录。

| 证据 | 内容 |
|---|---|
| 抓包（M1 §7.1） | `STREAM_ERROR { error_code: 710022004, error_msg: "rate limit" }`，`extra.decision = { from: "shark_admin", type: "verify", subtype: "slide" }` |
| 本地状态（2026-11-23） | `~/.dsh/doubao-risk-circuit.json` = `{"until": 1795407412900}` → 11:16:52 打开、12:16:52 到期（默认 60 分钟熔断） |
| 配置现状 | `~/.dsh/doubao-browser-relay.json` 与 `doubao-browser-fingerprint.json` **都不存在** → 本次走的是 Node 直连，不是官方页面中继 |
| 代码自述 | `doubao-upstream.ts` 顶部注释：UA / Referer / sec-ch-ua 任一错就会把可用会话变成 `710022004 rate limited`；middleware 注释：web cookie + 桌面端 id "正是能触发 710022004 的错配" |

## 2. 如何解读历史样本

服务端未说明每次拒绝的具体原因。此前的单次验证记录无法证明其他用户也遇到了同一种限制。

## 3. 不能做什么

自动过滑块（打码平台、OCR、轨迹模拟）属于绕过人机验证，且**会让风控更严**（官方提示"反复重试会让验证更严格"）。
本仓库不实现，也不建议接第三方打码。

## 4. 已落地（本次改动）

- **扫码登录时自动抓取网页身份**：`browserLogin` 在同一浏览器、同一时刻记录 UA / Referer / sec-ch-ua / query，写进 `~/.dsh/doubao-browser-fingerprint.json`。新用户零配置；配置与 cookie 天然一致。
- `dsh-connect-doubao-doctor --fingerprint`：老用户补抓一次（或身份过期后重抓）。
- `dsh-connect-doubao-doctor --verify`：用插件自己的浏览器配置（`~/.dsh/doubao-browser-profile`）打开官方页面，由人完成滑块/扫码。
- `dsh-connect-doubao-doctor --resume`：验证完成后清掉本地熔断，下一轮立刻真正发请求。
- `dsh-connect-doubao-doctor --relay on|off`：把普通对话切到官方页面中转（真浏览器自己签名、自己选模型）；任务模式与生图仍走插件自己的通道。
- **本地熔断 ≠ 服务端风控**：`DoubaoUpstreamError.local` 标记"这轮根本没发出去"，文案分别指向 `--resume`（本地）与 `--verify`（服务端）。
- **测试与真实账号隔离**：`tests/setup-env.ts` 注入熔断/节流状态。此前 `npm run check` 会被这台机器真实的 60 分钟熔断与 8 秒节流打成 13 个红，现在 269 例全绿。

## 5. 明确要求验证时

若已安装插件命令行工具，可运行 `dsh-connect-doubao-doctor --verify` 打开官方页面，由本人完成验证。完成验证后，若插件仍提示本地冷却，可运行 `dsh-connect-doubao-doctor --resume`。仅看到错误码时无需运行这两条命令。

## 6. 直连身份对齐（已做）

```powershell
npx dsh-connect-doubao-doctor --fingerprint
```

它连上官方页面（没有就自己开一个，用完关掉），打开 `Network` 域、**reload 一次页面**，然后从页面自己发出的第一条 `www.doubao.com/...?aid=...` 请求上取：

- `User-Agent` / `Referer` / `sec-ch-ua`（页面真实值，不是桌面端常量）
- 完整 query（`aid`、`device_id`、`web_id`、`fp`、`device_platform` …）

写入 `~/.dsh/doubao-browser-fingerprint.json`，`doubao-upstream` 的 `buildHeaders` / `buildQueryUrl` 会**整体替换**桌面端常量。
只 reload、不发消息，不消耗推理额度；`msToken` / `a_bogus` / `web_tab_id` 这类一次性参数会被剔除，绝不落盘。**重启宿主后生效。**

## 7. 相关开关

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `DSH_DOUBAO_BROWSER_RELAY` | 未设 | `1` 强制走官方页面，`0` 强制直连（测试用） |
| `DSH_DOUBAO_RISK_COOLDOWN_MS` | 3600000 | 命中风控后的本地熔断时长，`0` 关闭 |
| `DSH_DOUBAO_MIN_INTERVAL_MS` | 8000 | 同一宿主内两次模型请求开始时间的最小间隔，单位为毫秒 |
| `DSH_DOUBAO_RELAY_DEBUG` | 未设 | `1` 时把中继过程写进 `~/.dsh/doubao-relay-debug.log` |

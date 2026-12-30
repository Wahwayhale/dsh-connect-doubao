# DSH Connect Doubao

[![npm version](https://img.shields.io/npm/v/dsh-connect-doubao.svg)](https://www.npmjs.com/package/dsh-connect-doubao)
[![license](https://img.shields.io/npm/l/dsh-connect-doubao.svg)](./LICENSE)
[![dshfind](https://img.shields.io/badge/dshmarket-dshfind-blueviolet)](https://dshfind.dev)

> **Version 2.0.0 (stable)**: Connects **official Doubao CLI** (`@bytedance/doubao-cli`) to DeepSeek Harness on Windows x64 (primary; Linux/macOS are supported for browser sign-in and the cookie session). Includes multi-model chat with inbound image reading via workspace `Read` staging, prompt-emulated tool calling, reasoning effort ladders, and a warm ACP session pool with safe `-p` fallback; maps all **31 official online skills** into up to **10 native DSH tools** (with two-step gift-card confirmation), multi-format artifact storage, cross-device cloud session management, CLI service controls and health diagnostics, DSH 0.4 `auth: 'required'` + `ctx.connection.admit` guards, a 7-day persisted points ledger, a redesigned **4-Tab settings console**, and **three-layer composer mini-cards** (points pill, Plan A prompt-template popover with deduplicated insertion, and conditional context banner).

![Settings — Capabilities & Preferences tab managing 7 groups across 31 official skills](docs/assets/dsh-connect-doubao-quota-card.png)

---

## 1. Architecture & Sign-in

Starting with 1.0.0, the legacy `/chat/completion` Cookie transport, CDP page relay, `tool_local` task responder and client cache discovery are removed. Two independent sign-ins serve separate parts of the plugin:

| Channel | What it serves | How to sign in | Where credentials live |
| --- | --- | --- | --- |
| **Official Doubao CLI** (model path) | Chat, multi-turn continuation, prompt-emulated tools, reasoning effort, model list, Seedream images | Run `doubao login`, or click **「登录豆包 CLI」** at the **top** of the Doubao settings card | Managed by official CLI itself |
| **Cookie session** (quota & check-in) | Quota panel, manual/automatic daily check-in, remaining points | Click **「重新登录」** at the **bottom** of the card and scan QR once in an isolated Chromium window | Windows: **DPAPI**-sealed at `%USERPROFILE%\.dsh\doubao-credentials-browser.dpapi`; Linux: system keyring via libsecret (`secret-tool`); macOS: login Keychain — no plaintext file |

- **Signing in to Doubao CLI alone enables chat and image generation**; missing Cookie session only disables quota/check-in features.
- Model turns do **not** require the Doubao desktop app or a CDP debug port.
- Cookies / `msToken` are never written to logs, command-line arguments or browser JSON responses.

### Prerequisites

| Item | Requirement |
| --- | --- |
| **OS** | **Windows x64** primary; Linux/macOS work for browser sign-in and the cookie session (DPAPI on Windows, system keyring on Linux, Keychain on macOS) |
| **Official Doubao CLI** | `@bytedance/doubao-cli` installed (native `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe` is preferred; override with `DSH_DOUBAO_CLI_BIN`) |
| **Browser** | Chrome / Edge / Chromium or another Chromium-based browser installed (only used for the quota/check-in QR window; falls back to the DSH Electron shell when none is found) |
| **Credential store** | Linux: `libsecret-tools` (`secret-tool`) with a working Secret Service (GNOME Keyring / KWallet); macOS: built-in login Keychain |
| **DeepSeek Harness** | `>=0.3.0-rc.1 <0.4.0` or `>=0.4.0-0 <0.5.0-0` (verified on `0.4.0-rc.1`) |

---

## 2. Features (2.0.0)

### What's new in 2.0.0
- **Inbound multimodal image & reference-image bridge**: all models (including `image-gen`) advertise `input: ['text', 'image']` via DSH `attachments`; `src/doubao-image-input.ts` stages decoded base64 images (SHA-256 deduplicated, 20 MB cap, 7-day TTL) into `cliWorkdir()/uploads`. Chat models read them via CLI's `Read` tool (ACP allows only read-only `Read` inside that workspace), while `image-gen` routes up to 10 reference images through `FileBatchUpload` → `image_edit` for pixel-level image-to-image editing and fusion.
- **31 official online skills & up to 10 native DSH tools**: 3 safe groups on by default (`creative`, `mediakit`, `office` -> `doubao_generate_image`, `doubao_generate_video`, `doubao_generate_music`, `doubao_visualize`, `doubao_mediakit`, `doubao_office_doc`) and 4 opt-in groups (`lark`, `browser`, `cron`, `giftcard` -> `doubao_lark_action`, `doubao_browser_agent`, `doubao_cron`, `doubao_redeem_gift_card` with mandatory two-step `confirm: true`), paired with `src/doubao-artifacts.ts`.
- **4-Tab settings console & three-layer composer mini-cards**: Bento header + 4 tabs (Overview & Quota / Models & Rates / Capabilities & Preferences / Auth & Ops) with custom `settings.section.icon`; L1 points pill (hidden on non-Doubao models by default, optional mini icon), L1b model context-window/image badges, L2 3-Tab popover (Pin, in-card check-in, 2×3 Plan A template cards with deduplicated async-editor insertion, ACP commands, cloud session import), and L3 conditional context banner (`conversation.input.above`).
- **Cloud sessions, daemon ops & DSH 0.4 hardening**: browse/export/rename/delete cross-device cloud sessions and approve/revise Plans or delete Goals; control CLI background service and run diagnostics; enforce `auth: 'required'` + `ctx.connection.admit` across routes (adding `/acp-pool`, `/skills`, `/tasks`, `/cloud-sessions`, `/system`); persist the points ledger for 7 days / 300 entries; handle check-in `710010702` (`client_required`) with `msToken` and `web_tab_id` query parameters.

### Chat, tools and speed
- **CLI model catalog with per-model effort ladders**: reads `doubao model list --json` and declares each model's supported `efforts` (`low/medium/high/xhigh/max`), including Doubao models and `person-*` third-party models (DeepSeek, Kimi, Qwen, GLM, MiniMax, etc., depending on account menu).
- **Warm ACP session pool**: text turns prefer a warm pool of `doubao acp serve` processes (max 3 processes, 20-minute idle eviction killing process trees, cleanup on exit/reload). Measured fresh-turn TTFT drops from ~19.1s (cold `-p`) to ~4.4–5.1s with multi-chunk streaming.
- **Safe `-p` fallback**: if ACP fails before emitting any text, a clean `-p` turn runs on a fresh thread with the full transcript (never appending twice to a possibly-submitted thread). Once text has been emitted, errors surface directly without replay.
- **Lean tool contract on continuations**: full tool schema contracts are sent only on a new thread or when the tool set changes; continuation turns send only the incremental input plus a short reminder while `doubao-tool` fence parsing stays enabled.
- **Workspace tool emulation (`toolEmulation`, on by default)**: converts DSH-declared tools into prompt contracts and parses matching `doubao-tool` fences (inline, multi-line, triple-backticks inside JSON strings handled safely) into OpenAI `tool_calls`. Execution stays inside the **DSH host** under session permissions; the CLI subprocess runs in isolated `~/.dsh/doubao-cli-workspace` with `ask_always` and explicit local-tool prohibition notes.

### Upstream context windows & anti-overflow guards
- **Per-model context windows**: advertises upstream `total_window_size` (256,000 for Doubao family, 300,000 for `person-*`, 256,000 for `image-gen`) instead of a fixed 128k.
- **Timely compaction and guards**: works with DSH `compaction-basic` headroom; full-transcript resends are capped by dual budgets (**≤880,000 UTF-8 bytes and ≤235,000 code points**, well below CLI's 1 MiB stdin and 262,144 code-point limits); continuation checks a prefix `tailHash` so a locally compacted/rewound transcript never `--resume`s a stale cloud thread (prevents stacked history blow-ups).

### Honest output-speed stats (stream pacing)
Doubao CLI delivers text in bursts rather than token-by-token decoding, which made DSH's native `sessionStats` TPS report absurd values (e.g. 347,000 tok/s for a 1ms burst). The plugin's SSE shim paces delta emission over a real wall-clock window (~45 tok/s target, capped at 8s for prose and 0.9s for tool-call turns; no fabricated `usage` or timestamps). Its own stats card shows measured **average TTFT and average turn duration**, and the API's `tps`/`avgTps` reports end-to-end throughput.

### Seedream image & reference-image generation
Select `image-gen` for text-to-image (`image_gen`) or attach up to 10 reference images (local attachments or `http(s)` URLs) for pixel-level image-to-image editing & multi-image fusion via `FileBatchUpload` → `image_edit`, with automatic filtering so uploaded reference URLs are never returned as outputs. The native `doubao_generate_image` tool also accepts `referenceImages` and `modelVersion`.

### Model rate tags
- **Composer model-selector trigger**: compact numeric rate next to the model name (e.g. `0.01x`), with the full tag text in its hover tooltip.
- **Model picker dropdown & settings checklist**: full rate/promo tag text (`限时优惠 0.05x`, `0.47x`, etc.), read from `tag_list` in the local menu cache (60s cache, display only — not billing).
- Non-destructive `single` slot composition: Doubao models render rate badges; non-Doubao models delegate to the previously winning label component (`PrevLabel`) so other plugins' model labels remain unchanged. Entries without a numeric multiplier tag (e.g. Auto tagged 「小额免费」 or image generation) show no rate badge.

### Points-balance pill & per-model consumption
- When a Doubao model is selected, `conversation.input.right` shows a **`Points xxx` (积分)** pill (preferring upstream `quota_remaining_amount`, with amber highlight at ≤10% remaining).
- **Click to expand**: total available points, plan, progress bar, package/bonus window breakdowns with expiry or start-on-use info, a **Refresh** button (force `POST /quota`), and silent balance refresh every 5 minutes.
- **Model call points consumption** (collapsible and vertically scrollable): expand/collapse section header with totals (`N 次 · 共耗 M 积分`), per-model summary chips, a bounded scrollable list (`max-height: 180px; overflow-y: auto`) showing model name, `-X 积分` deduction, time, duration and estimated input/output tokens, plus a **clear records** button.
- **Measured by account balance deltas**: because upstream CLI responses carry no cost field, each turn's points cost is measured from remaining-points readings taken concurrently before the call and in the background after the response finishes (zero added TTFT or turn latency). Upstream settles in integer points (sub-point turns may record `0`); records are kept in memory (last 100 entries) for the current plugin process and reset on restart. Failed/cancelled turns are not recorded.

### Quota panel & daily check-in
- **Read-only quota panel**: 5-minute cache, manual refresh, package/bonus windows with local countdowns, light/dark theme tokens (`--dsw-*`).
- **Manual check-in**: one click, idempotent upstream.
- **Automatic daily check-in (`autoCheckin`, off by default)**: runs in the host process after 09:00 Beijing time, at most hourly and 3 times per Beijing day, stopping on success or non-retryable auth/risk errors. Hardened in 1.0.0:
  - **15s request timeout**; network/timeout errors retry hourly (`network_error`) instead of hanging for minutes;
  - attempt-cap exhaustion settles **immediately** on the 3rd failure with `outcome: 'failed'` and a `reason`;
  - manual sign-in calls `markSigned` on the scheduler so the day is not retried later;
  - day state is **atomically persisted** to `~/.dsh/dsh-connect-doubao-autocheckin.json` (attempts and done survive reloads/restarts) plus a 3s startup catch-up tick;
  - **card shows real scheduler status** (signed automatically today / already signed / not run yet / retrying / failure reason in red) plus a manual **「刷新签到状态」** button (no background polling in the card).

### Screenshots (v2.0.0)

| Popover — Quota & Usage | Popover — Upstream Capabilities | Popover — Pool & Status |
| :---: | :---: | :---: |
| ![Popover Quota & Usage](docs/assets/dsh-connect-doubao-popover-quota.png) | ![Popover Upstream Capabilities](docs/assets/dsh-connect-doubao-popover-capabilities.png) | ![Popover Pool & Status](docs/assets/dsh-connect-doubao-popover-pool.png) |

![Settings — Models & Multipliers tab with vendor filters, context sizes, image badges, efforts, and multipliers](docs/assets/dsh-connect-doubao-settings-section.png)

![Settings — Login & Ops tab with ACP warm pool, cloud sessions, and CLI daemon diagnostics](docs/assets/dsh-connect-doubao-settings-ops.png)

---

## 3. Installation

```bash
# ① Recommended: DSH CLI (installs prebuilt npm package)
dsh plugin --profile desktop add dsh-connect-doubao

# ② Global npm install then attach
npm install -g dsh-connect-doubao
dsh plugin --profile desktop add dsh-connect-doubao

# ③ Local development (link: mode; rebuild after edits)
dsh plugin --profile desktop add "E:\path\to\dsh-connect-doubao"
```

After installing, open **Settings → 豆包**:
1. Sign in to **Doubao CLI** at the top of the card (or run `doubao login`) to enable chat/image turns;
2. Optionally sign in with browser QR at the bottom to enable the quota panel, points balance and daily check-in.

`engines.dsh` is `>=0.3.0-rc.1 <0.4.0 || >=0.4.0-0 <0.5.0-0` (verified on `0.4.0-rc.1`), Node `^22.19.0 || >=24.0.0`, `@earendil-works/pi-ai` `^1.9.0`. Official `@deepseek-ai/*` packages stay in `peerDependencies`; the browser bundle is CommonJS loaded via `window.__ModuleLoader__.load`.

---

## 4. Configuration & environment

| Field | Default | Description |
| --- | --- | --- |
| `enabledModelIds` | `[]` | Model picker entries to offer (`[]` = all) |
| `toolEmulation` | `true` | Prompt-emulated tool calling (`doubao-tool` fence → `tool_calls`) |
| `autoCheckin` | `false` | Automatic daily check-in (after 09:00 Beijing time, ≤3 attempts/day) |
| `profileDir` | `""` | Override Doubao `User Data` dir (used for local menu window/rate tags) |
| `showNonDoubaoTrigger` | `false` | Show a tiny Doubao skill icon on non-Doubao models (hidden by default) |
| `lowPointsThresholdPercent` | `10` | Low-balance highlight threshold percentage (`5–30`) |
| `enabledSkillGroups` | `["creative","mediakit","office"]` | Enabled upstream skill groups (`creative`, `mediakit`, `office`, `lark`, `browser`, `cron`, `giftcard`) |
| `extraSkillDirs` | `[]` | Extra local `--skill-dir` paths forwarded to Doubao CLI |
| `acpDefaultMode` | `"default"` | Default ACP execution mode (`default` or `plan`) |

Environment variables: `DSH_DOUBAO_CLI_BIN` (CLI binary path), `DSH_DOUBAO_CLI_CWD` (isolated workspace dir), `DSH_DOUBAO_PROFILE` (profile dir override), `DSH_DOUBAO_DEBUG_PROMPT=1` / `DSH_DOUBAO_DEBUG_PLAN=1` (local prompt-length diagnostics).

---

## 5. Read-only diagnostics (zero inference cost)

Both bundled binaries never send an inference prompt:

```bash
# Human-readable check lines ([OK]/[WARN] + hints); exit 0 when CLI model path is ready
dsh-connect-doubao-doctor

# JSON summary (CLI version/login/models, quota card, daily check-in); exit 0 when logged in
dsh-connect-doubao-probe
```

---

## 6. Development

```bash
npm install
npm run check   # typecheck (host+client) + tsdown build + Vitest + locale check
node scripts/client-bundle-smoke.mjs
node scripts/validate-submission.mjs
node scripts/publish-checklist.mjs
```

Baseline: **34 test files, 334 tests passing**, plus **318 zh/en locale keys**. See **[CHANGELOG.md](./CHANGELOG.md)** (Chinese release notes) and **[docs/CLI-UPSTREAM.md](./docs/CLI-UPSTREAM.md)** for detailed architecture notes.

---

## Known limitations

- Platform notes: the cookie session uses DPAPI on Windows, the system keyring via libsecret on Linux and the login Keychain on macOS; no plaintext credential file is written. Linux needs `libsecret-tools`; other CLI-backed features follow whatever platforms the official CLI supports.
- First-token latency still includes upstream task-pipeline queueing, which ACP cannot eliminate.
- Tool calling is prompt-emulated and relies on model instruction following.
- Points consumption uses integer balance deltas (sub-point turns may record `0`) and is tracked per plugin process.
- Multipliers come from local menu `tag_list` tags and are display-only reference values.

## Contributing & License

Contributions via fork + Pull Request are welcome; follow `CONTRIBUTING.md` and fill in the PR template. This plugin is not affiliated with ByteDance or Doubao. Please comply with Doubao's terms of service when using the official CLI and account quota.

[MIT License](./LICENSE)

# DSH Connect Doubao

[![npm version](https://img.shields.io/npm/v/dsh-connect-doubao.svg)](https://www.npmjs.com/package/dsh-connect-doubao)
[![license](https://img.shields.io/npm/l/dsh-connect-doubao.svg)](./LICENSE)
[![dshfind](https://img.shields.io/badge/dshmarket-dshfind-blueviolet)](https://dshfind.dev)

> **DSH Connect Doubao** connects the official Doubao CLI to DeepSeek Harness 0.3 / 0.4 on Windows x64. It supports multi-model streaming chat, workspace image input, Seedream image generation and editing, and permission-controlled native tools. Manage models, cloud sessions, tasks and points from settings and the composer.

**[What changed in 3.1.0](./CHANGELOG.md)**: Fixes `read_image` retry loops on attached images while keeping workspace image reading and third-party vision tools working, recovers bare `doubao-tool` calls missing opening backticks and stray trailing fences, and hardens CRLF streaming and Markdown code-block boundaries. Upgrading from 2.x? See the 3.0.0 notes on picker selection, the 768 KiB inline image limit and `DSH_HOME`.

![Settings — Capabilities & Preferences tab with seven permission groups and the CLI skill directory](docs/assets/dsh-connect-doubao-quota-card.png)

---

## 1. Architecture & Sign-in

Starting with 1.0.0, the legacy `/chat/completion` Cookie transport, CDP page relay, `tool_local` task responder and client cache discovery are removed. Two independent sign-ins serve separate parts of the plugin:

| Channel | What it serves | How to sign in | Where credentials live |
| --- | --- | --- | --- |
| **Official Doubao CLI** (model path) | Chat, multi-turn continuation, prompt-emulated tools, reasoning effort, model list, Seedream images | Run `doubao login`, or click **「登录豆包 CLI」** at the **top** of the Doubao settings card | Managed by official CLI itself |
| **Cookie session** (quota & check-in) | Quota panel, manual/automatic daily check-in, remaining points | Click **「重新登录」** at the **bottom** of the card and scan QR once in an isolated Chromium window | Cookies sealed with Windows **DPAPI** at `$DSH_HOME/doubao-credentials-browser.dpapi` |

- **Signing in to Doubao CLI alone enables chat and image generation**; missing Cookie session only disables quota/check-in features.
- Model turns do **not** require the Doubao desktop app or a CDP debug port.
- Cookies / `msToken` are never written to logs, command-line arguments or browser JSON responses.

### Local data directory

`$DSH_HOME` below means the DSH data directory. If `DSH_HOME` is unset or blank, it defaults to `~/.dsh`. Set it before starting DSH to relocate plugin settings, browser sign-in data, model caches, the points ledger, check-in records, cloud session links and media. Explicit workspace, upload and artifact directory overrides still take precedence. The official Doubao CLI manages its own sign-in separately.

**Upgrading:** Restart DSH after changing the directory. The plugin does not move existing files. If you already used a custom `DSH_HOME`, back up your old plugin data and move the files you need from `~/.dsh`, or scan the QR code again for quota and check-in.

The primary and fallback Windows DPAPI helpers share a 15-second timeout. A local timeout does not mean your session expired. Try again later; automatic check-in keeps its normal retry schedule and daily limit.

### Prerequisites

| Item | Requirement |
| --- | --- |
| **OS** | **Windows x64** (DPAPI is Windows-only) |
| **Official Doubao CLI** | `@bytedance/doubao-cli` installed (native `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe` is preferred; override with `DSH_DOUBAO_CLI_BIN`) |
| **Browser** | Chrome or Edge installed (only used for the quota/check-in QR window) |
| **DeepSeek Harness** | `>=0.3.0-rc.1 <0.4.0` or `>=0.4.0-0 <0.5.0-0` (verified on `0.4.0-rc.1`) |

---

## 2. Features

### Core capabilities
- **Inbound multimodal image & reference-image bridge**: all models (including `image-gen`) advertise `input: ['text', 'image']` via DSH `attachments`; `src/doubao-image-input.ts` stages decoded Base64 images (SHA-256 deduplicated, 768 KiB per decoded image, 20 MiB of Base64 per request, 7-day TTL) into `cliWorkdir()/uploads`. Chat models read them via CLI's `Read` tool (ACP allows only read-only `Read` inside that workspace), while `image-gen` routes up to 10 reference images through `FileBatchUpload` → `image_edit` for pixel-level image-to-image editing and fusion.
- **Dynamic skill directory & up to 10 native DSH tools**: 3 safe groups on by default (`creative`, `mediakit`, `office` -> `doubao_generate_image`, `doubao_generate_video`, `doubao_generate_music`, `doubao_visualize`, `doubao_mediakit`, `doubao_office_doc`) and 4 opt-in groups (`lark`, `browser`, `cron`, `giftcard` -> `doubao_lark_action`, `doubao_browser_agent`, `doubao_cron`, `doubao_redeem_gift_card` with mandatory two-step `confirm: true`), paired with `src/doubao-artifacts.ts`.
- **4-Tab settings console & three-layer composer mini-cards**: Bento header + 4 tabs (Overview & Quota / Models & Rates / Capabilities & Preferences / Auth & Ops) with custom `settings.section.icon`; L1 points pill (hidden on non-Doubao models by default, optional mini icon), L1b model context-window/image badges, L2 3-Tab popover (Pin, in-card check-in, 2×3 Plan A template cards with deduplicated async-editor insertion, ACP commands, cloud session import), and L3 conditional context banner (`conversation.input.above`).
- **Cloud sessions, daemon ops & DSH 0.4 hardening**: browse/export/rename/delete cross-device cloud sessions and approve/revise Plans or delete Goals; control CLI background service and run diagnostics; enforce `auth: 'required'` + `ctx.connection.admit` across routes (adding `/acp-pool`, `/skills`, `/tasks`, `/cloud-sessions`, `/system`); persist the points ledger for 7 days / 300 entries; handle check-in `710010702` (`client_required`) with `msToken` and `web_tab_id` query parameters.

### Plans, goals and skills

1. **Start a plan or goal** from the skills tab of the composer popover. Each starts a separate CLI session without the current chat history and may spend points. Ordinary chat and ACP plan mode do not create approvable plans from free text.
2. **Review the full plan** above the composer before approving it. Revisions require a fresh review. Dismissing a plan hides it locally without deleting the cloud session. Goals can be updated or terminated. Acknowledgement of a goal is not live cloud progress. Restarting the plugin clears pending approvals.
3. **Cancel work** from the task banner for chat, images, native skills or workflows. Cancelling a queued turn does not stop the active turn. Older hosts without a session ID share native skill tasks across chats. Stopping a local process does not undo cloud operations or charges. Cancelling a dispatched approval or revision retires the previous plan. Check the cloud session before retrying.
4. **Inspect skills** under Capabilities & Preferences. Counts vary with the CLI, account and local directories. Discovery can narrow the enabled tool variants, not grant new permissions. Unavailable, ungrouped or conflicting local names do not automatically become native tools.
5. **Find files and costs**: reply images go to `$DSH_HOME/doubao-images/`. Native skill images, videos, audio, documents and web files are cached under `$DSH_HOME/doubao-artifacts/`. Subsequent writes clean up cache entries older than 14 days, never the copies delivered to your output folder. Successful model, skill and workflow calls appear in the ledger; unknown costs show as `--`.

### Chat, tools and speed
- **CLI model catalog with per-model effort ladders**: reads `doubao model list --json` and declares each model's supported `efforts` (`low/medium/high/xhigh/max`), including Doubao models and `person-*` third-party models (DeepSeek, Kimi, Qwen, GLM, MiniMax, etc., depending on account menu).
- **Warm ACP session pool**: text turns reuse `doubao acp serve` sessions (up to 8 by default, evicted after 60 minutes idle). The CLI runs queued turns one at a time in arrival order. Cancelling a queued turn does not interrupt the running turn.
- **Long-running work**: chat turns have no overall deadline by default. Each CLI tool has its own timer, which progress updates cannot extend. The idle timer pauses until all tools have finished. A tool timeout ends the turn and releases the queue without replay. Check the remote result before retrying: the operation may have completed.
- **Safe `-p` fallback**: eligible ACP failures can restart on a fresh thread with the full history. There is no replay after output, a tool invocation, a terminal reply, a timeout or cancellation.
- **Lean tool contract on continuations**: full tool schema contracts are sent only on a new thread or when the tool set changes; continuation turns send only the incremental input plus a short reminder while `doubao-tool` fence parsing stays enabled.
- **Workspace tool emulation (`toolEmulation`, on by default)**: converts DSH-declared tools into prompt contracts and parses matching `doubao-tool` fences (inline, multi-line, triple-backticks inside JSON strings handled safely) into OpenAI `tool_calls`. Execution stays inside the **DSH host** under session permissions; the CLI subprocess runs in isolated `$DSH_HOME/doubao-cli-workspace` with `ask_always` and explicit local-tool prohibition notes.
- **PTC preset**: When `run_code` is the only declared tool, the plugin prompts the model to use a `doubao-tool` fence on both initial and follow-up turns. DSH executes at most one program per turn. Ordinary JSON examples do not trigger execution. If you still see `Function(run_code) not found`, switch to `standard`, check what has already run, and retry only unfinished steps. The plugin does not automatically replay this error.

### Sync cloud deletions (off by default)

Enable **Sync deletions from DSH to Doubao** under **Auth & Ops → Cross-device cloud sessions**. **Cloud deletion is irreversible.** The plugin links new model conversations only while enabled. It does not import past chats. Regeneration or replay can link multiple cloud conversations to one DSH session.

The host must confirm permanent deletion, the setting must still be on, and the signed-in CLI account must match. Archiving, closing a window, releasing a session or unloading the plugin does not trigger deletion. If the host lacks session IDs or permanent deletion events, the account cannot be verified, or sync fails, review the cloud sessions panel and delete manually if needed.

### Upstream context windows & anti-overflow guards
- **Per-model context windows**: advertises upstream `total_window_size` (256,000 for Doubao family, 300,000 for `person-*`, 256,000 for `image-gen`) instead of a fixed 128k.
- **Timely compaction and guards**: works with DSH `compaction-basic` headroom; full-transcript resends are capped by dual budgets (**≤880,000 UTF-8 bytes and ≤235,000 code points**, well below CLI's 1 MiB stdin and 262,144 code-point limits); continuation checks the full delivered message prefix (`prefixHash`) so a locally compacted/rewound transcript never `--resume`s a stale cloud thread (prevents stacked history blow-ups).

### Streaming and timing
- The shim forwards live reasoning and prose over SSE as they arrive. It holds potential tool fences until the complete reply can be parsed into `tool_calls`. If the upstream returns only a final reply, the shim paces it at about 45 tokens/s, capped at 8 seconds for text and 0.9 seconds for tool turns.
- The stats card shows time to first token and average turn duration. Successful turns are split into CLI queue time, upstream execution, and post-processing and delivery. Timing starts at the upstream call, after quota preflight and prompt preparation. Time to first token overlaps those stages and is not a fourth stage.

### Seedream image & reference-image generation
Select `image-gen` for text-to-image (`image_gen`) or attach up to 10 reference images (local attachments or `http(s)` URLs) for pixel-level image-to-image editing & multi-image fusion via `FileBatchUpload` → `image_edit`, with automatic filtering so uploaded reference URLs are never returned as outputs. The native `doubao_generate_image` tool also accepts `referenceImages` and `modelVersion`.

To choose the text model that handles image instructions, go to **Models → Text model for image generation** and select a model from your CLI account, such as DeepSeek. This saves immediately for `image-gen` and `doubao_generate_image` (including `design`). It does not change chat, the model checklist, or the Seedream version. If the model disappears or the catalog cannot be verified, the plugin stops rather than switching models. Resetting restores Auto for `image-gen` and the CLI default for the native image tool.

This setting controls the CLI `--model` argument. It does not guarantee upstream image tool support or cap the points charged for a request.

### Model rate tags
- **Composer model-selector trigger**: compact numeric rate next to the model name (e.g. `0.01x`), with the full tag text in its hover tooltip.
- **Model picker dropdown & settings checklist**: full rate/promo tag text (`限时优惠 0.05x`, `0.47x`, etc.), read from `tag_list` in the local menu cache (60s cache, display only — not billing).
- Non-destructive `single` slot composition: Doubao models render rate badges; non-Doubao models delegate to the previously winning label component (`PrevLabel`) so other plugins' model labels remain unchanged. Entries without a numeric multiplier tag (e.g. Auto tagged 「小额免费」 or image generation) show no rate badge.

### Points-balance pill & per-model consumption
- When a Doubao model is selected, `conversation.input.right` shows a **`Points xxx` (积分)** pill (preferring upstream `quota_remaining_amount`, with amber highlight at ≤10% remaining).
- **Click to expand**: total available points, plan, progress bar, package/bonus window breakdowns with expiry or start-on-use info, a **Refresh** button (force `POST /quota`), and silent balance refresh every 5 minutes.
- **Usage details**: expand the scrollable list to see the model, estimated cost, time, duration and estimated token counts for each call, or clear the records. Daily, overall and per-model summaries distinguish measured costs from unknowns.
- **Reading the estimates**: the ledger compares the same account’s whole-point balances before and after a call, not cached panel data. `0 pts` means no whole-point change was observed, not that the call was free. Grant changes, counter resets, conflicting readings and unattributable concurrent usage can make a cost unknown (`--`). For example, `Calls: 4 · 6 pts measured · 2 unknown` means only two calls contributed to the 6 points.
- **Retention**: up to 300 successful calls from the past 7 days are kept locally across restarts. If a model call succeeds but the local connection drops during delivery, the ledger still records the call once. The plugin does not count it as a delivered reply or resume that failed turn. Calls without a confirmed success are excluded but may still incur charges. This is neither a provider invoice nor a spending cap.

### Quota panel & daily check-in
- **Read-only quota panel**: 5-minute cache, manual refresh, package/bonus windows with local countdowns, light/dark theme tokens (`--dsw-*`).
- **Manual check-in**: If Doubao returns `710010702` (`client_required`), check in using the **official Doubao client**, then refresh the check-in status on the card. This error stops automatic retries for the rest of the Beijing day, whether it came from a manual or scheduled attempt.
- **Automatic daily check-in (`autoCheckin`, off by default)**: runs in the host process after 09:00 Beijing time, at most hourly and 3 times per Beijing day, stopping on success or non-retryable auth/risk errors. Hardened in 1.0.0:
  - **15s request timeout**; network/timeout errors retry hourly (`network_error`) instead of hanging for minutes;
  - attempt-cap exhaustion settles **immediately** on the 3rd failure with `outcome: 'failed'` and a `reason`;
  - manual sign-in calls `markSigned` on the scheduler so the day is not retried later;
  - daily state is saved atomically per check-in account in `$DSH_HOME/dsh-connect-doubao-autocheckin.json`. Reloading, restarting or signing in again with the same account preserves a client-only restriction for that day. A catch-up check runs about 3 seconds after startup;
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
| `enabledModelIds` | `[]` | A non-empty list shows only selected models. If all were retired, refresh and select again, or clear the list to show all. |
| `imageTextModelId` | Unset | Text model ID for image requests. Leave blank for Auto on `image-gen` and the CLI default on native image tools. |
| `toolEmulation` | `true` | Prompt-emulated tool calling (`doubao-tool` fence → `tool_calls`) |
| `autoCheckin` | `false` | Automatic daily check-in (after 09:00 Beijing time, ≤3 attempts/day) |
| `syncDeleteCloudSessions` | `false` | Permanently deleting a DSH session also deletes linked cloud conversations on the same CLI account. This cannot be undone. |
| `profileDir` | `""` | Override Doubao `User Data` dir (used for local menu window/rate tags) |
| `showNonDoubaoTrigger` | `false` | Show a tiny Doubao skill icon on non-Doubao models (hidden by default) |
| `lowPointsThresholdPercent` | `10` | Low-balance highlight threshold percentage (`5–30`) |
| `enabledSkillGroups` | `["creative","mediakit","office"]` | Enabled upstream skill groups (`creative`, `mediakit`, `office`, `lark`, `browser`, `cron`, `giftcard`) |
| `extraSkillDirs` | `[]` | Extra local `--skill-dir` paths forwarded to Doubao CLI |
| `acpDefaultMode` | `"default"` | Default ACP execution mode (`default` or `plan`) |

Environment variables: `DSH_HOME` (data directory, defaults to `~/.dsh`), `DSH_DOUBAO_CLI_BIN` (CLI binary path), `DSH_DOUBAO_CLI_CWD` (isolated workspace dir), `DSH_DOUBAO_PROFILE` (profile dir override), `DSH_DOUBAO_DEBUG_PROMPT=1` / `DSH_DOUBAO_DEBUG_PLAN=1` (local prompt-length diagnostics). Set `DSH_DOUBAO_DIAGNOSTICS=1` to append opt-in structured diagnostics (counts, reason codes and window numbers only — never prompts, tool arguments, credentials, paths or raw upstream messages) to `$DSH_HOME/doubao-diagnostics.log`; off by default with no behavior change.

| Timeout variable | Default | Set to `0` to disable |
| --- | --- | --- |
| `DSH_DOUBAO_IDLE_TIMEOUT_MS` | 30 minutes for chat, 4 minutes for `image-gen` | Idle detection only |
| `DSH_DOUBAO_TOOL_TIMEOUT_MS` | 2 hours per CLI tool (`7200000` ms) | Tool deadline; a stalled tool may need manual cancellation |

Both accept integer milliseconds from `0` to `2147483647`. Invalid values use the respective default. To allow a single four-hour build, set `DSH_DOUBAO_TOOL_TIMEOUT_MS=14400000` before starting DSH. No idle-timeout change is needed.

ACP and `-p` accept up to 16 MiB per JSON record (UTF-8 bytes), not per turn. If a tool times out or a record exceeds this limit, the plugin does not replay the request. Check whether the tool already ran before retrying with less output.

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
npm ci
npm run check   # typecheck (host+client) + tsdown build + Vitest + locale check
npm run check:compat -- --warm-cache  # first run only: fetch the 0.3 dependencies
npm run check:release  # includes check and rebuilds lib/
```

Windows CI runs the same release checks on Node 22.19.0 and 24.x. These also cover the client loader, marketplace manifest, host compatibility, npm package and Git metadata. Run `npm run check:package` after building to pack, install offline without lifecycle hooks and import the installed package by name. The installed package then runs against a local HTTP listener and mock ACP workers to verify the first turn at startup, session isolation, recovery after cancellation and tool timeouts, history edits and cleanup. It does not contact a real Doubao account. See the [release checklist](./RELEASE-CHECKLIST.md) for manual desktop checks.

The compatibility probe loads the actual Cordis, DSH LLM and pi-ai packages for DSH `0.3.0-rc.1` with pi-ai `1.9.0` and DSH `0.4.0-rc.1` with pi-ai `1.11.0`. It verifies registration, discovery, live model updates, streaming and disposal with simulated CLI and HTTP responses. It does not launch the desktop app, use an account or incur charges. Run `npm run check:compat -- 0.4` for just the locked host version.

See **[CHANGELOG.md](./CHANGELOG.md)** (Chinese release notes) and **[docs/CLI-UPSTREAM.md](./docs/CLI-UPSTREAM.md)** for detailed architecture notes.

---

## Known limitations

- Windows x64 only (DPAPI cookie sealing).
- First-token latency still includes upstream task-pipeline queueing, which ACP cannot eliminate.
- Tool calling is prompt-emulated and relies on model instruction following.
- Points are integer balance differences, not itemized charges. Small deductions may show `0`. Unavailable or stale readings, account changes and indistinguishable overlapping calls show `--` and are excluded from the points total. Activity on other devices can affect the difference.
- Multipliers come from local menu `tag_list` tags and are display-only reference values.

## Contributing & License

Contributions via fork + Pull Request are welcome; follow `CONTRIBUTING.md` and fill in the PR template. This plugin is not affiliated with ByteDance or Doubao. Please comply with Doubao's terms of service when using the official CLI and account quota.

[MIT License](./LICENSE)

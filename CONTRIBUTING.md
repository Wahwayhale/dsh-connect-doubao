# 贡献指南 · Contributing Guide

感谢你愿意为 `dsh-connect-doubao` 做贡献。**本仓库允许所有人贡献**：你可以 Fork 本仓库、修改代码或文档，然后向本仓库提交 Pull Request（PR）。

本文规定贡献流程，以及一条硬性规则：**每个 PR 都必须清楚说明更新了什么。**

---

## 一、贡献与合并方式

1. **所有人都可以提交 PR**：任何人都可以 Fork [`Wahwayhale/dsh-connect-doubao`](https://github.com/Wahwayhale/dsh-connect-doubao)，在自己的 Fork 上开发，再向上游仓库的 `main` 分支发起 PR。
2. **作者本人检查并合并**：所有贡献都通过 PR 提交给作者（[@Wahwayhale](https://github.com/Wahwayhale)），由作者本人查看代码改动、更新说明和验证结果，决定是否合并。
   - 贡献者只需把 PR 开好并响应作者评论。
   - **不要自行合并 PR**，也不要把自己的改动直接推到上游 `main`（GitHub 权限本身也不允许非维护者直接推送）。
   - 如果你的 Fork 里有多个无关改动，请拆成多个独立的 PR，一个 PR 只做一件事，方便作者检查。
3. **审核标准**：
   - 是否写清了「更新了什么」；
   - 代码是否与说明一致、是否引入回归；
   - 是否通过项目检查（见下文）；
   - 是否符合平台与安全边界。

---

## 二、硬性要求：PR 必须说明更新了什么

**没有写清更新内容的 PR，作者有权要求补充或直接关闭；补充清楚之前一律不合并。**

GitHub 已为本仓库配置 `.github/PULL_REQUEST_TEMPLATE.md`：你打开 New Pull Request 时，描述框会自动填入模板。请不要删掉「更新内容」段落，按模板逐项填写：

1. **具体更新了什么（必填）**
   - 写清楚新增了什么能力、修改了什么行为、修复了什么现象。
   - ❌ 不合格写法：「优化代码」「修了个 bug」「更新了一下」「如图」「略」。
   - ✅ 合格写法：「当上游返回不带 `extra.decision` 的 `710022004` 时，不再提示滑块验证，改为读取额度并区分模型限流与额度用尽」「修复 Windows 11 下浏览器退出时误报会话已关闭的问题」。
2. **改动了哪些文件 / 模块（必填）**
   - 列出主要改动的文件（如 `src/doubao-upstream.ts`、`tests/risk-umbrella.test.ts`）以及各自改了什么，不要让审核者只靠通读全部 diff 去猜。
3. **行为前后对比（必填）**
   - 改之前用户/接口表现是什么，改之后变成什么；涉及界面时建议附文字说明或截图。
4. **为什么改 / 关联 Issue**
   - 说明动机；若修复仓库 Issue，写 `Closes #<编号>` 或 `Fixes #<编号>`。
5. **验证结果与影响面**
   - 跑了哪些测试/检查、结果如何（粘贴关键输出或通过数量）；是否真实宿主环境验证过。
   - 是否影响 DSH 版本范围（`engines.dsh` / `peerDependencies`）、配置项、HTTP 路由、客户端 Slot、`cordis.patch.yml` 或本地持久化文件格式；没有影响请明确写「无」，不要留空。

> 小改动（例如只改 README 一个错别字）同样走这个规则，只需把「具体更新了什么」写清楚即可，不需要长篇大论。

---

## 三、提交流程（Fork → PR）

```bash
# 1. 在 GitHub 页面点右上角 Fork（或先 Fork 再克隆自己的 Fork）
git clone https://github.com/<你的用户名>/dsh-connect-doubao.git
cd dsh-connect-doubao

# 2. 基于最新上游 main 切功能分支（分支名建议用 feat/...、fix/...、docs/... 前缀）
git remote add upstream https://github.com/Wahwayhale/dsh-connect-doubao.git
git fetch upstream
git checkout -b fix/short-topic upstream/main

# 3. 安装依赖并开发与测试
npm ci --ignore-scripts --no-audit --no-fund
npm run check:compat -- --warm-cache  # 首次准备旧版宿主依赖
npm run check:release  # 会重建 lib/；桌面端链接本仓库时请在独立副本执行
git status --short -uall  # 核对新增源码、测试、脚本和 CI 文件

# 4. 提交并推送到你自己的 Fork
git add <你修改的文件>
git commit -m "fix: 一句话概括本次具体更新"
git push -u origin fix/short-topic

# 5. 打开 GitHub，向 Wahwayhale/dsh-connect-doubao 的 main 分支创建 PR，按模板写清更新内容
```

---

## 四、本项目特有的工程约束

- **官方包必须走 `peerDependencies`**：所有 `@deepseek-ai/*` 包只能声明在 `peerDependencies` 中，**禁止放进 `dependencies`**，构建时不得打进产物（市场规则 R11）。
- **`lib/` 不入库**：`lib/`、`node_modules/`、`*.tgz` 已在 `.gitignore` 中（或本地产物），不要强行 `git add -f` 提交；发布与源码构建由脚本处理。
- **客户端产物必须是 CJS**：桌面/Web 外壳用 `<script>` 通过 `window.__ModuleLoader__.load` 加载 `client.js`。不要改成 ESM，也不要引入外壳未注册的全局依赖；相关回归测试已钉住该格式。
- **版本号由作者统一管理**：普通功能/修复/文档 PR 默认**不要修改 `package.json` 的 `version`**（也不要顺带升级无关依赖）；发版版本号由作者统一提升。如果是专门的版本兼容适配 PR，请在「更新内容」里单独写明。
- **不要破坏宿主接口边界**：修改 `ctx.llm`、`webServer`、`settings` 或客户端 Slot 的调用前，请核对目标 DSH 版本的实际接口；移除或改动 `engines.dsh` / `peerDependencies` 范围时必须附验证依据。
- **严禁提交凭据与隐私**：不要提交 Cookie、`sessionid`、`msToken`、`.dpapi` 密文文件、账号密码、API Key，或包含上述信息的抓包/日志截图。
- **平台与测试预期**：插件会话密封依赖 Windows DPAPI，主支持平台为 Windows x64。跨平台支持 PR 欢迎提交，但必须说明实测环境，且不能破坏 Windows 现有登录与密封逻辑；测试默认使用 mock，不要写依赖真实个人 Cookie 才能通过的单元测试。

---

## 五、English Summary

**Contributions from everyone are welcome.** Please fork `Wahwayhale/dsh-connect-doubao`, work on a branch cut from the latest upstream `main`, and open a Pull Request back to `main`.

- **The author reviews and decides on every merge.** Submit your changes as PRs addressed to `@Wahwayhale`; do not self-merge or bypass review. Keep each PR focused on one topic.
- **Every PR must state what was updated (required).** Fill in all sections of the auto-loaded PR template:
  1. **What changed**: the concrete features added, behavior modified, or bugs fixed (not vague phrases like "optimized code" or "fixed a bug").
  2. **Files/modules touched**: the main files changed and what changed in each.
  3. **Before/after behavior**: how the plugin behaved before versus after this change.
  4. **Motivation / linked issues**, **verification results**, and **compatibility impact** (`engines.dsh`, peer ranges, config fields, HTTP routes, slots, `cordis.patch.yml`, stored data — write `None` if none).
- **PRs without a clear description of what changed will not be merged.** The author may close them or ask you to update the PR body first. Small typo fixes are fine too — just describe the change plainly.
- Before pushing, run `npm run check:release` (rebuilds `lib/`). On a cold cache, run `npm run check:compat -- --warm-cache` first. If Desktop links to this folder, verify a separate copy. Review untracked files with `git status --short -uall`.
- Project rules: official `@deepseek-ai/*` packages belong in `peerDependencies` (never `dependencies`); do not commit `lib/`, `node_modules/`, or `*.tgz` build outputs; keep the browser bundle in the `__ModuleLoader__` CommonJS format; do not bump `package.json` `version` in ordinary PRs; never commit cookies, tokens, DPAPI blobs, or private logs.

# CodeBaton

*Pass the task. Keep the context.*

CodeBaton 是一个面向 **macOS** 的 Antigravity 本地插件与共用 CLI，让你在 Antigravity（Gemini）和 Codex 之间接力完成规划、互审、编码与独立 Review，并在任一端不可用时支持单端接管。

- **显式编排 + 活跃任务粘性**：平时不提 Codex 时保持纯 Antigravity 原生体验，零打扰；一旦显式开启协同或当前会话存在未关闭任务，自动保持双端护栏直至 `close`。
- **单目录唯一写入方**：按 `git worktree` 隔离写锁，支持多窗口 / 多 worktree 并行开发，互不串状态。
- **零反代、零私有库写入**：按需调用官方 `codex app-server --stdio`（白名单环境变量），不抽订阅 token、不开放网络端口、不自动 `git commit` / `push`。

---

## 环境要求（macOS）

- macOS + Git
- **Node.js 22.18+**（使用内置 `node:sqlite`，运行时无需安装 `node_modules`）
- **Antigravity** 桌面端
- **ChatGPT / Codex 桌面端**（本机已登录即可；**Codex 侧无需安装任何插件**）

---

## 1 分钟安装

### 方式 A：一行命令安装（推荐）

```bash
curl -fsSL https://raw.githubusercontent.com/caipengbo/codebaton/main/install.sh | bash
```

*(若仓库为私有，可克隆仓库后执行 `./install.sh`，或已登录 `gh` CLI 后直接运行 `install.sh`。)*

### 方式 B：下载 Release 压缩包安装

从 [Releases](https://github.com/caipengbo/codebaton/releases) 下载 `codebaton-v0.1.0.zip`（约 250 KB，免 `npm install`）：

```bash
# 直接通过压缩包安装
./install.sh --from codebaton-v0.1.0.zip

# 或解压后运行其中的安装脚本 / agy CLI
unzip codebaton-v0.1.0.zip
./codebaton/install.sh
```

安装完成后重启一次 Antigravity（左侧 **Plugins → Installed** 可查看 **CodeBaton**）。

### 一行环境自检（`doctor`）

```bash
node ~/.gemini/config/plugins/codebaton/scripts/codebaton-cli.mjs doctor
```

自检只读校验 Node 版本、Git、本机 Codex 二进制与版本、App Server 连通性与登录态、共享任务库路径；全部通过时返回 `"ok": true`。

---

## 日常怎么用（直接说自然语言即可）

1. **双端独立规划 → 互审 → 执行 → 独立 Review（交人终审）**：
   > `[CTS-042]` 需求是…… 请和 Codex 各自独立设计方案，交叉评审达成一致后再让 Codex 实现、你来独立 Review，直到可以给我审核。
2. **先在 Codex 改完代码 → 切到 agy 独立 Review**：
   > 我刚在 Codex 里改完 `[CTS-042]`，帮我列出本目录候选线程让我确认后绑定，独立 Review 一下；有问题打回原线程返工。
3. **在 agy 内查看 Codex 执行详情（不用切窗口）**：
   > 查看 `[CTS-042]` 最新状态和 Codex 上一轮执行的命令、改动文件与结论摘要。
4. **收口清理侧边栏**：
   > `[CTS-042]` 没问题了，关闭任务吧。
   *(释放目录占用并默认调用官方 `thread/archive` 归档 Codex 线程，不删除历史记录。)*
5. **单端兜底（仅 Codex 可用时）**：
   ```bash
   node ~/.gemini/config/plugins/codebaton/scripts/codebaton-cli.mjs status --task CTS-042
   node ~/.gemini/config/plugins/codebaton/scripts/codebaton-cli.mjs takeover --task CTS-042 --actor codex
   ```

---

## 架构与数据路径

- **MCP 工具（全部 eager）**：`task_status`、`task_run`、`task_pause`、`task_review`，由原生 `PreToolUse` Hook（`scripts/context.mjs`）自动注入 `rootConversationId ?? conversationId` 与 `workspacePaths`。
- **共享任务库 `bridge.sqlite` 解析顺序**：`CODEBATON_DATA_DIR` → `PLUGIN_DATA` → `XDG_DATA_HOME/codebaton` → 全局安装时自动对齐 `~/.gemini/antigravity/plugin_data/codebaton`（未全局安装时使用 `~/.local/share/codebaton`），保证全局 MCP 与单端 CLI 零配置读写同一份库。只读查询不建目录、不建库。

---

## 本地开发与验证

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm test
agy plugin validate --strict .
```

修改 `src/` 后执行 `npm run build` 重新生成 `scripts/codebaton.mjs` 与 `scripts/codebaton-cli.mjs`，并同步到全局插件目录。`scripts/import-p0.mjs` 和 `tests/probe.mjs` 仅用于已有测试回执的本地集成验证。请勿提交本地任务库、回执、日志或登录信息。

## 来源与许可

Codex RPC 客户端、协议类型与打包脚本沿用 [agy-codex-orchestrator](https://github.com/saiichi/agy-codex-orchestrator/tree/477dbaced41cb417dec953b9775264762aa55859)。详见 [MIT 许可](LICENSE) 和 [依赖许可说明](THIRD-PARTY-NOTICES.txt)。

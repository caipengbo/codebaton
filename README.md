# CodeBaton

*Pass the task. Keep the context.*

CodeBaton 是一个面向 **macOS** 的 Antigravity 本地插件与共用 CLI，让你在 Antigravity（Gemini）和 Codex 之间接力完成规划、互审、编码与独立 Review，并在任一端不可用时支持单端接管。

- **显式编排 + 活跃任务粘性**：平时不提 Codex 时保持纯 Antigravity 原生体验，零打扰；一旦显式开启协同或当前会话存在未关闭任务，自动保持双端护栏直至 `close`。
- **按任务独立隔离，支持同工作区多任务并行**：以 `(repo, task)`、`thread_id` 与 `seq` 隔离每个任务的状态和写入权，支持在同一个 workspace（如 `artifacts/` 多子目录 + 多 worktree 布局）及多窗口中同时推进多个任务，互不串状态。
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

从 [Releases](https://github.com/caipengbo/codebaton/releases) 下载 `codebaton-v0.2.0.zip`（约 360 KB，免 `npm install`）：

```bash
# 直接通过压缩包安装
./install.sh --from codebaton-v0.2.0.zip

# 或解压后运行其中的安装脚本 / agy CLI
unzip codebaton-v0.2.0.zip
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
3. **在 Antigravity 右侧边栏实时查看 CodeBaton 监视与审阅台（零写锁冲突）**：
   - **自动展开 / 手动打开**：派发 Codex 任务时 Gemini 可自动在右侧边栏打开/刷新 **CodeBaton** 面板；你也可以随时点击右侧边栏的 **`+` 菜单 → CodeBaton** 手动打开，或在对话里说「打开右侧 CodeBaton 面板」。
   - **三个直观视图标签**：
     - **`概览`**：当前阶段引导卡（一句话说明进展与下一步；运行中提供实时执行画面、执行计划、**中途插话**与二次确认 **停止 Codex**；非运行态提供二次确认 **关闭任务**；遇写锁冲突时展示 **待修复清单 + 一键复制**，遇脱离状态时提供 **立即收敛状态**）、Codex 最新结论（Markdown 排版）、改动文件速览与最近交接动态；
     - **`改动`**：纯粹的代码审阅视图（支持 Git 变更及 `extraWritablePaths` 下的非 Git 产物文件、`+新增 / -删除` 统计、折叠预览 + **按需加载完整 Diff**、点击文件名直接在 Antigravity 右侧新标签打开源码、一键 **带入左侧对话**）；
     - **`记录`**：带真实时间戳、耗时与 Token 消耗的中文双端交接时间线（`Gemini ⇄ Codex`）+ 各轮命令执行记录（支持一键筛选失败命令）；`seq`、`effort`、沙箱可写目录与 `revision` 等技术参数收纳在右上角 **`详情`** 抽屉中。
   - **终端纯只读备选（`watch`）**：
     ```bash
     node ~/.gemini/config/plugins/codebaton/scripts/codebaton-cli.mjs watch --task CTS-042
     # 仅查看一次快照 / 输出 JSON：
     node ~/.gemini/config/plugins/codebaton/scripts/codebaton-cli.mjs watch --task CTS-042 --once
     ```
   *(提示：你可以一直开着 Codex 桌面端处理其他会话；但请勿在桌面端点开当前正在由 agy 调度的这条会话，否则桌面端会缓存其写锁，需要彻底 `⌘Q` 退出桌面端才会释放。)*
4. **收口、跨对话续接与重开**：
   - 关闭归档：「`[CTS-042]` 没问题了，关闭任务吧」（或在右侧面板二次确认关闭）——释放任务并默认调用官方 `thread/archive` 归档 Codex 线程，不删除历史记录。
   - 跨对话接管：开了新的 Antigravity 对话想继续处理同一工作区的活跃任务，直接说「把 `[CTS-042]` 换绑到当前对话」（调用 `task_run(action="claim")`）。
   - 闭单重开：已关闭任务需要沿用原 Codex 线程继续修改，直接说「重开 `[CTS-042]`」（调用 `task_run(action="reopen")`，默认取消归档原线程并将返工计数清零）。
   - 中途插话：Codex 正在后台运行时，可在左侧直接补充要求（`task_run(action="steer")`）或在右侧面板实时执行画面底部直接发送插话，无需打断重跑。
5. **单端兜底（仅 Codex 可用时）**：
   ```bash
   node ~/.gemini/config/plugins/codebaton/scripts/codebaton-cli.mjs status --task CTS-042
   node ~/.gemini/config/plugins/codebaton/scripts/codebaton-cli.mjs takeover --task CTS-042 --actor codex
   ```

---

## 架构与数据路径

- **MCP 工具与右侧边栏 UI（MCP App）**：
  - 模型可见工具（全部 eager）：`task_status`、`task_run`、`task_pause`、`task_review`、`open_codex_panel`，由原生 `PreToolUse` Hook（`scripts/context.mjs`）自动注入 `rootConversationId ?? conversationId` 与 `workspacePaths`。
  - 右侧边栏面板（`aux_pane`）：基于 Antigravity 官方 MCP Apps 协议提供 `ui://codebaton/panel.html` 自包含单文件 HTML（零外部请求、自适应深浅主题、零额外端口）与面板专用工具（`visibility: ["app"]`，对模型隐藏、零上下文 Token 开销），运行中自动启用轻量内存遥测轮询节流（大部分 2s 心跳零子进程开销）。
  - **两层超时解耦（分段等待 + 进度刷新空闲看门狗）**：`task_run` / `task_review(reject)` 的 `waitSeconds` 上限为 120s（避开 MCP 180s 超时），到期返回 `running_timeout` + 实时活跃进度（`lastActivityAt`、`idleSeconds`、`latestActivity`）且**绝不中断**后台轮次；后台看门狗持续监听 Codex 进度事件自动续期，仅在连续无进度超过 `idleTimeoutSeconds`（默认 240s）或总时长超过 `maxTurnDurationSeconds`（默认 1800s）时才自动中断卡死轮次。
  - **默认继承原 Session `effort` 与可选 `model` 覆盖**：调用 `task_run` / `task_review(reject)` 省略 `effort`/`model` 或传 `"inherit"` 时，自动沿用原 Codex 线程既有设置（不覆盖、不降档），并在 `task_run` / `task_status` 中透出 `threadEffort` 与 `effectiveEffort`。
  - **跨目录与测试网络沙箱**：涉及相邻仓库或 gitignored 产物目录时，可在 `task_run` 或 `task_review(reject)` 声明 `extraWritablePaths: [...]`（禁止系统目录、敏感凭据目录及状态库目录；同时纳入 Codex 沙箱可写根目录与 `revision` 摘要计算）；需要本地 `127.0.0.1` 端口测试时可按任务显式传 `networkAccess: true`（默认关闭；注意当前 Codex 沙箱下 `true` 会开放完整出网能力且在任务内持续生效，测完建议显式传 `networkAccess: false` 关闭）。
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

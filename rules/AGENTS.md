# CodeBaton 协作规则

- **显式编排 + 活跃任务粘性**：默认按 Antigravity 原生单端流程直接处理，不擅自调用 Codex；仅当用户明确要求使用 Codex / CodeBaton / 双端规划 / 独立 Review，或当前会话已绑定未关闭的 CodeBaton 任务（粘性保持直至 `close`）时，才进入协同流程。简单咨询或纯读代码绝不创建空的 Codex 线程。
- **双端独立规划与交叉评审**：当用户要求双端各自设计规划，或协同任务涉及高风险模块（数据删除、持久化、复制位点、故障切换）时，首轮 `task_run(action="analyze")` 只给 Codex 原始需求、客观事实与边界约束（不喂 Gemini 草稿，防锚定）；Gemini 独立出方案并评审 Codex 方案后，在同一线程再调 `task_run(action="analyze")` 交由 Codex 反审分歧；互审最多 2 轮收敛，仍存分歧或关键取舍时列证据交用户拍板。
- **执行与独立评审（交人终审）**：常规协同开发或双端方案达成一致后，在同线程用 `task_run(action="implement")`（明确目标、范围、约束与验收标准）派 Codex 实现并自测；Gemini 独立阅读真实 `git diff` 并复跑正反例，调用 `task_review` 记录结论：
  - `pass` 必须核对当前 `revision` 与 `turnId`，并将最终方案、改动与实测证据汇总交用户最终人审；
  - 阻断项 `reject` 打回原线程返工（自动返工上限 2 次，达上限交用户决定）；
  - 关键测试无法执行标 `unverified`，严禁判 `pass`；Gemini 参与过当前版本代码修改时只能标 `self` 或 `human`，禁止标 `independent`。
- **Codex 先改完交 agy 独立 Review**：先调 `task_status(listCandidates=true)` 只读列出本目录候选线程请用户确认（严禁自动猜绑），确认后用 `task_run(action="bind", bindThreadId=...)` 零轮次绑定进 `review` 态，再独立审查并按结果 `pass` / `reject`（打回原线程返工） / `close`。
- **上下文与异常护栏**：调用 `task_status` / `task_run` / `task_pause` / `task_review` 严禁手填 `bridgeContext`（由 `PreToolUse` Hook 自动注入）；遇 `running_timeout`、`needs_inspection` 或 `manual_turns_detected` 先用 `task_status` 核查或确认用户新增约束，严禁盲目重派或新建替代线程；遇 `active_writer_conflict` 等待桌面端释放写锁，不强制解锁。
- **收口、摘要与单端兜底**：`pass` 仅表示当前版本验收通过，不自动提交、推送、发起 CR 或发布；任务结束调 `task_review(verdict="close")` 默认自动归档对应 Codex 线程（传 `archiveThread: false` 可保留）；查看 Codex 执行细节调 `task_status(includeSummary=true)`；单端接管使用 `task_run(action="takeover")` 或本地 CLI `scripts/codebaton-cli.mjs`，不依赖另一端登录。

import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { CodexClient } from "./codex/app-server-client.js";
import type { CodexThread, CodexTurn, Project } from "./codex/protocol.js";
import { computeRevision, inspectWorkspace } from "./git.js";
import { context } from "./status.js";
import { TaskStore, type ReviewKind, type RunRecord, type TaskRecord } from "./store.js";

const ACTIVE_TURN_STATUSES = new Set(["inProgress", "running", "pending", "queued"]);
const CODE_WRITE_ACTIONS = new Set(["implement", "resume", "fix", "checkpoint"]);

export interface BridgeContext {
  conversationId: string;
  workspacePaths: string[];
}

export interface ReviewIssue {
  id?: string;
  location?: string;
  expected: string;
  actual: string;
  verify?: string;
}

export interface TaskRunInput {
  task?: string;
  title?: string;
  action: "analyze" | "implement" | "resume" | "takeover" | "bind";
  goal?: string;
  scope?: string[];
  constraints?: string[];
  acceptance?: string[];
  prompt?: string;
  expectedSeq?: number;
  requestId?: string;
  worktree?: string;
  projectId?: string;
  bindThreadId?: string;
  ackTurnId?: string;
  effort?: string;
  waitSeconds?: number;
}

export interface TaskPauseInput {
  task: string;
  expectedSeq: number;
  turnId?: string;
  reason?: string;
  requestId?: string;
  worktree?: string;
}

export interface TaskReviewInput {
  task: string;
  expectedSeq: number;
  verdict: "pass" | "reject" | "close" | "unverified";
  revision?: string;
  turnId?: string;
  reviewKind?: ReviewKind;
  evidence?: string;
  issues?: ReviewIssue[];
  archiveThread?: boolean;
  requestId?: string;
  worktree?: string;
  waitSeconds?: number;
}

export interface ServiceOptions {
  dbPath: string;
  createClient: () => CodexClient;
  pollIntervalMs?: number;
}

function samePath(a: string | undefined | null, b: string): boolean {
  if (!a) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

function isWithinOrEqual(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function resolveAuthorizedWorktree(ctx: BridgeContext, explicitWorktree?: string): string {
  const roots = ctx.workspacePaths.map((p) => realpathSync(p));
  if (explicitWorktree) {
    const target = realpathSync(explicitWorktree);
    if (!roots.some((r) => isWithinOrEqual(target, r))) {
      throw Error("指定工作目录不在当前会话获准的工作区范围内。");
    }
    return target;
  }
  if (roots.length !== 1) {
    throw Error("当前会话包含多个工作区目录，请显式指定 worktree。");
  }
  return roots[0]!;
}

function extractTurnText(turn: CodexTurn | undefined, itemType: string): string {
  if (!turn?.items) return "";
  return turn.items
    .filter((i) => i.type === itemType)
    .map((i) => i.text ?? i.content?.map((c) => c.text ?? "").join("") ?? "")
    .filter(Boolean)
    .join("\n")
    .trim();
}

function summarizeManualTurn(turn: CodexTurn) {
  return {
    turnId: turn.id,
    status: turn.status ?? "unknown",
    userPreview: extractTurnText(turn, "userMessage").slice(0, 400),
    agentPreview: extractTurnText(turn, "agentMessage").slice(0, 400),
  };
}

function buildHandoffPrompt(task: string, title: string, input: TaskRunInput): string {
  const lines: string[] = [`[${task}] ${title}`];
  lines.push(`动作：${input.action === "analyze" ? "只读分析（禁止修改文件）" : input.action}`);
  if (input.goal) lines.push(`目标：${input.goal}`);
  if (input.scope?.length) lines.push(`允许范围：${input.scope.join("；")}`);
  if (input.constraints?.length) lines.push(`约束：${input.constraints.join("；")}`);
  if (input.acceptance?.length) lines.push(`验收标准：${input.acceptance.join("；")}`);
  if (input.prompt) lines.push(`补充说明：${input.prompt}`);
  lines.push("结束时请简要汇报：根因/改动文件、验证命令与结果、未验证项。");
  return lines.join("\n");
}

function buildFixPrompt(task: string, issues: ReviewIssue[], evidence?: string): string {
  const lines: string[] = [`[${task}] Review 退回返工（请仅修复以下阻断项并补齐验证）：`];
  issues.forEach((issue, idx) => {
    const id = issue.id || `R-${idx + 1}`;
    const parts = [`${id}`];
    if (issue.location) parts.push(`位置=${issue.location}`);
    parts.push(`预期=${issue.expected}`);
    parts.push(`实测=${issue.actual}`);
    if (issue.verify) parts.push(`验证=${issue.verify}`);
    lines.push(`- ${parts.join(" | ")}`);
  });
  if (evidence) lines.push(`补充证据：${evidence}`);
  return lines.join("\n");
}

function serializeBrief(input: Pick<TaskRunInput, "goal" | "scope" | "constraints" | "acceptance" | "prompt">, prev?: string | null): string | null {
  const hasNew = Boolean(input.goal || input.scope?.length || input.constraints?.length || input.acceptance?.length || input.prompt);
  if (!hasNew) return prev ?? null;
  let base: Record<string, unknown> = {};
  if (prev) {
    try { base = JSON.parse(prev) as Record<string, unknown>; } catch { base = { summary: prev }; }
  }
  return JSON.stringify({
    ...base,
    ...(input.goal ? { goal: input.goal } : {}),
    ...(input.scope?.length ? { scope: input.scope } : {}),
    ...(input.constraints?.length ? { constraints: input.constraints } : {}),
    ...(input.acceptance?.length ? { acceptance: input.acceptance } : {}),
    ...(input.prompt ? { prompt: input.prompt } : {}),
  });
}

function verifyThreadMatches(thread: CodexThread, expectedId: string, expectedProjectId: string | null, worktree: string): void {
  if (thread.id !== expectedId) throw Error("Codex 线程 ID 不匹配，已停止操作。");
  if (thread.ephemeral) throw Error("Codex 线程为临时线程（ephemeral），拒绝绑定或续接。");
  if (expectedProjectId && thread.projectId !== expectedProjectId) {
    throw Error("Codex 线程所属项目不匹配，已停止操作。");
  }
  if (!thread.cwd || !samePath(thread.cwd, worktree)) {
    throw Error("Codex 线程工作目录与当前任务不匹配，已停止操作。");
  }
}

function projectMatchesRoots(project: Project, repo: string, worktree: string): boolean {
  return (project.roots ?? []).some((r) => samePath(r.path, repo) || samePath(r.path, worktree));
}

function isDesktopProject(project: Project): boolean {
  return Boolean(project.metadata && typeof project.metadata["codex.localProjectId"] === "string" && project.metadata["codex.localProjectId"].trim());
}

function isActiveWriterError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("already has an active writer");
}

function attachFailClosedServerRequestHandler(client: CodexClient, onBlocked: (reason: string) => void): () => void {
  return client.onServerRequest((id, method, params) => {
    const detail = typeof params === "object" && params !== null ? JSON.stringify(params).slice(0, 300) : "";
    onBlocked(`Codex 请求未授权的交互/提权操作（${method}）：${detail}`);
    if (method.includes("Approval") || method.includes("approval")) {
      client.respondToServerRequest(id, { decision: "decline" });
    } else if (method.includes("elicitation")) {
      client.respondToServerRequest(id, { action: "decline", content: null, _meta: null });
    } else {
      client.respondErrorToServerRequest(id, -32601, `CodeBaton declined unsupported request: ${method}`);
    }
  });
}

function listWriteActorsSinceLastPass(runs: RunRecord[]): Set<string> {
  let startIdx = 0;
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i]!;
    if (r.action === "review" && r.status === "completed" && r.summary?.startsWith("pass:")) {
      startIdx = i + 1;
      break;
    }
  }
  const actors = new Set<string>();
  for (let i = startIdx; i < runs.length; i++) {
    const r = runs[i]!;
    if (CODE_WRITE_ACTIONS.has(r.action) && r.status !== "failed" && r.status !== "blocked") {
      actors.add(r.actor);
    }
  }
  return actors;
}

export class CodeBatonService {
  private readonly dbPath: string;
  private readonly createClient: () => CodexClient;
  private readonly pollIntervalMs: number;

  constructor(options: ServiceOptions) {
    this.dbPath = options.dbPath;
    this.createClient = options.createClient;
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
  }

  private async resolveProjectId(
    client: CodexClient,
    store: TaskStore,
    repo: string,
    worktree: string,
    explicitProjectId: string | undefined,
    existingProjectId: string | null,
  ): Promise<
    | { ok: true; projectId: string | null }
    | { ok: false; candidates: Array<{ id: string; name: string; isDesktopProject: boolean }>; reason: string }
  > {
    const candidateId = existingProjectId ?? explicitProjectId ?? store.findProjectIdForRepo(repo);
    if (candidateId) {
      const { project } = await client.projectRead({ projectId: candidateId });
      if (!project || !projectMatchesRoots(project, repo, worktree)) {
        throw Error(`Codex 项目 ${candidateId} 根目录与当前仓库不匹配。`);
      }
      return { ok: true, projectId: project.id };
    }

    const listed = await client.projectList({ limit: 100 });
    const matches = (listed.data ?? []).filter((p) => projectMatchesRoots(p, repo, worktree));
    if (matches.length > 1) {
      return {
        ok: false,
        candidates: matches.map((p) => ({
          id: p.id,
          name: p.name,
          isDesktopProject: isDesktopProject(p),
        })),
        reason: "同一仓库命中了多个 Codex 项目，禁止按名称猜选，请显式传入 projectId（带 isDesktopProject=true 的为桌面端已注册项目）。",
      };
    }
    if (matches.length === 1) {
      const { project } = await client.projectRead({ projectId: matches[0]!.id });
      if (!projectMatchesRoots(project, repo, worktree)) {
        throw Error("Codex 项目校验失败，根目录不匹配。");
      }
      return { ok: true, projectId: project.id };
    }

    // Do not auto-create orphan backend projects; match native Desktop threads (projectId=null, grouped by cwd).
    return { ok: true, projectId: null };
  }

  private async executeCodexTurn(params: {
    store: TaskStore;
    client: CodexClient;
    task: TaskRecord;
    seq: number;
    requestId: string;
    action: "analyze" | "implement" | "resume" | "fix";
    promptText: string;
    explicitProjectId?: string;
    effort?: string;
    waitSeconds: number;
  }) {
    const { store, client, task, seq, requestId, action, promptText, explicitProjectId, effort, waitSeconds } = params;
    const sandbox = action === "analyze" ? "read-only" : "workspace-write";
    let threadId = task.thread_id;
    let projectId = task.project_id;

    if (!threadId) {
      const resolved = await this.resolveProjectId(
        client,
        store,
        task.repo,
        task.worktree,
        explicitProjectId,
        projectId,
      );
      if (!resolved.ok) {
        const done = store.finishRun({
          repo: task.repo,
          task: task.task,
          seq,
          status: "blocked",
          summary: resolved.reason,
          taskPatch: { state: "paused", writer: null },
        });
        return {
          status: "project_ambiguous",
          task: task.task,
          seq: done.task.seq,
          state: done.task.state,
          reason: resolved.reason,
          candidates: resolved.candidates,
        };
      }
      projectId = resolved.projectId;
      const started = await client.threadStart({
        cwd: task.worktree,
        ...(projectId ? { projectId } : {}),
        threadSource: "user",
        ephemeral: false,
        sandbox,
        approvalPolicy: "never",
      });
      verifyThreadMatches(started.thread, started.thread.id, projectId, task.worktree);
      threadId = started.thread.id;
      store.recordRunProgress(task.repo, task.task, seq, "pending", null, {
        thread_id: threadId,
        project_id: projectId,
      });
      await client.threadSetName({ threadId, name: `[${task.task}] ${task.title}` }).catch(() => {});
    } else {
      try {
        const resumed = await client.threadResume({
          threadId,
          cwd: task.worktree,
          sandbox,
          approvalPolicy: "never",
        });
        verifyThreadMatches(resumed.thread, threadId, projectId, task.worktree);
      } catch (err) {
        if (isActiveWriterError(err)) {
          const reason = "原 Codex 线程仍被占用（already has an active writer），未创建新线程、未派发轮次。请先离开或关闭桌面端会话后重试。";
          const done = store.finishRun({
            repo: task.repo,
            task: task.task,
            seq,
            status: "blocked",
            summary: reason,
            taskPatch: { state: "paused", writer: null },
          });
          return {
            status: "active_writer_conflict",
            task: task.task,
            threadId,
            seq: done.task.seq,
            state: done.task.state,
            reason,
          };
        }
        throw err;
      }
    }

    let completedTurn: CodexTurn | null = null;
    let blockedReason: string | null = null;
    let targetTurnId: string | null = null;
    const earlyCompleted = new Map<string, CodexTurn>();

    const offNotif = client.onNotification((method, notifParams) => {
      if (method !== "turn/completed" || !notifParams || typeof notifParams !== "object") return;
      const p = notifParams as { threadId?: string; turn?: CodexTurn };
      if (p.threadId !== threadId || !p.turn?.id) return;
      if (targetTurnId && p.turn.id === targetTurnId) {
        completedTurn = p.turn;
      } else {
        earlyCompleted.set(p.turn.id, p.turn);
      }
    });
    const offReq = attachFailClosedServerRequestHandler(client, (reason) => {
      if (!blockedReason) blockedReason = reason;
    });

    client.markTurnActive(1);
    try {
      const startedTurn = await client.turnStart({
        threadId,
        cwd: task.worktree,
        input: [{ type: "text", text: promptText }],
        effort: effort ?? null,
        approvalPolicy: "never",
      });
      targetTurnId = startedTurn.turn.id;
      store.recordRunProgress(task.repo, task.task, seq, "running", targetTurnId);

      if (earlyCompleted.has(targetTurnId)) {
        completedTurn = earlyCompleted.get(targetTurnId)!;
      }

      if (waitSeconds <= 0 && !completedTurn) {
        return {
          status: "running",
          task: task.task,
          threadId,
          threadUrl: `codex://threads/${threadId}`,
          projectId,
          turnId: targetTurnId,
          seq,
          state: "running",
        };
      }

      const deadline = Date.now() + Math.min(waitSeconds, 600) * 1000;
      while (!completedTurn && Date.now() < deadline) {
        await sleep(Math.min(this.pollIntervalMs, Math.max(10, deadline - Date.now())));
      }

      if (!completedTurn) {
        return {
          status: "running_timeout",
          task: task.task,
          threadId,
          threadUrl: `codex://threads/${threadId}`,
          projectId,
          turnId: targetTurnId,
          seq,
          state: "running",
          reason: "等待完成超时，原轮次可能仍在执行。请先用 task_status 核查或用 task_pause 中断，禁止盲目重派。",
        };
      }

      await client.threadUnsubscribe({ threadId }).catch(() => {});

      const finalTurn: CodexTurn = completedTurn;
      let summary = extractTurnText(finalTurn, "agentMessage");
      if (!summary) {
        const page = await client.threadTurnsList({
          threadId,
          sortDirection: "desc",
          limit: 1,
          itemsView: "full",
        }).catch(() => null);
        const latest = (page?.data ?? page?.turns)?.[0];
        if (latest?.id === finalTurn.id) {
          summary = extractTurnText(latest, "agentMessage");
        }
      }

      const rev = computeRevision(task.worktree, task.base_sha);
      const revHash = rev.ok ? rev.revision : null;

      let runStatus: "completed" | "failed" | "interrupted" | "blocked";
      let nextState: "ready" | "review" | "paused";
      if (blockedReason) {
        runStatus = "blocked";
        nextState = "paused";
      } else if (finalTurn.status === "completed") {
        runStatus = "completed";
        nextState = action === "analyze" ? "ready" : "review";
      } else if (finalTurn.status === "interrupted") {
        runStatus = "interrupted";
        nextState = "paused";
      } else {
        runStatus = "failed";
        nextState = "paused";
      }

      const done = store.finishRun({
        repo: task.repo,
        task: task.task,
        seq,
        status: runStatus,
        turnId: finalTurn.id,
        summary: blockedReason ?? (summary || finalTurn.error?.message || finalTurn.status || null),
        taskPatch: {
          state: nextState,
          writer: null,
          last_turn: finalTurn.id,
          revision: revHash,
          ...(nextState === "review" ? { review_kind: "pending" as ReviewKind } : {}),
        },
      });

      return {
        status: runStatus,
        appliedToTask: done.appliedToTask,
        task: task.task,
        worktree: task.worktree,
        threadId,
        threadUrl: `codex://threads/${threadId}`,
        projectId,
        turnId: finalTurn.id,
        turnStatus: finalTurn.status ?? "unknown",
        seq: done.task.seq,
        state: done.task.state,
        revision: revHash,
        revisionError: rev.ok ? undefined : rev.reason,
        blockedReason: blockedReason ?? undefined,
        summary: summary.slice(0, 2000),
      };
    } finally {
      client.markTurnActive(-1);
      offNotif();
      offReq();
    }
  }

  async taskRun(input: TaskRunInput, rawContext: unknown) {
    const ctx = context.parse(rawContext);
    const worktree = resolveAuthorizedWorktree(ctx, input.worktree);
    const ws = inspectWorkspace(worktree);
    const store = TaskStore.open(this.dbPath);

    try {
      let existing: TaskRecord | null = null;
      let taskId = input.task?.trim();
      if (taskId) {
        existing = store.getTask(ws.repo, taskId);
      } else {
        existing = store.findTaskByGeminiId(ctx.conversationId);
        if (existing) {
          taskId = existing.task;
        } else {
          taskId = `CB-${randomBytes(3).toString("hex")}`;
        }
      }

      if (existing) {
        if (existing.gemini_id && existing.gemini_id !== ctx.conversationId) {
          throw Error("此任务已绑定其他 Gemini 会话。");
        }
        if (existing.worktree !== ws.worktree) {
          throw Error(`任务 ${existing.task} 已绑定工作目录 ${existing.worktree}，与当前目录 ${ws.worktree} 不符。`);
        }
        if (existing.state === "closed") {
          throw Error(`任务 ${existing.task} 已关闭，请核对目录与分支后显式重开或使用新任务号。`);
        }
      }

      // Single-agent Gemini takeover: never spawns Codex App Server.
      if (input.action === "takeover") {
        const rev = computeRevision(ws.worktree, existing?.base_sha ?? ws.headSha);
        const brief = serializeBrief(input, existing?.brief);
        if (!existing) {
          const created = store.createTask({
            repo: ws.repo,
            task: taskId,
            title: input.title?.trim() || taskId,
            gemini_id: ctx.conversationId,
            worktree: ws.worktree,
            branch: ws.branch,
            base_sha: ws.headSha,
            state: "ready",
            writer: "gemini",
            revision: rev.ok ? rev.revision : null,
            review_kind: "pending",
            brief,
          });
          return {
            status: "taken_over",
            task: created.task,
            repo: created.repo,
            worktree: created.worktree,
            branch: created.branch,
            baseSha: created.base_sha,
            seq: created.seq,
            state: created.state,
            writer: created.writer,
            revision: created.revision,
            conversationId: ctx.conversationId,
          };
        }
        if (input.expectedSeq === undefined) {
          throw Error(`已有任务 ${existing.task}（seq=${existing.seq}），接管时必须传入 expectedSeq。`);
        }
        const requestId = input.requestId?.trim() || randomUUID();
        const reserved = store.reserveRun({
          repo: existing.repo,
          task: existing.task,
          expectedSeq: input.expectedSeq,
          requestId,
          actor: "gemini",
          action: "takeover",
          writer: "gemini",
          nextState: "ready",
          patch: {
            gemini_id: ctx.conversationId,
            brief,
            revision: rev.ok ? rev.revision : existing.revision,
          },
        });
        if (reserved.duplicate) {
          return {
            status: "duplicate",
            task: reserved.task.task,
            seq: reserved.task.seq,
            state: reserved.task.state,
            writer: reserved.task.writer,
            run: reserved.run,
          };
        }
        const done = store.finishRun({
          repo: existing.repo,
          task: existing.task,
          seq: reserved.seq,
          status: "completed",
          summary: "Gemini 单端接管写入权",
        });
        return {
          status: "taken_over",
          task: done.task.task,
          worktree: done.task.worktree,
          seq: done.task.seq,
          state: done.task.state,
          writer: done.task.writer,
          revision: done.task.revision,
          conversationId: ctx.conversationId,
        };
      }

      // Lightweight bind of an existing Codex thread straight into `review` state (0 extra turns).
      if (input.action === "bind") {
        if (!input.bindThreadId) {
          throw Error("action=bind 必须显式传入 bindThreadId，禁止自动猜选线程。");
        }
        if (existing) {
          if (existing.thread_id && existing.thread_id !== input.bindThreadId) {
            throw Error("此任务已绑定其他 Codex 线程，禁止覆盖。");
          }
          if (input.expectedSeq === undefined) {
            throw Error(`已有任务 ${existing.task}（seq=${existing.seq}），绑定时必须传入 expectedSeq。`);
          }
        }
        const requestId = input.requestId?.trim() || randomUUID();
        if (existing) {
          const dup = store.listRuns(existing.repo, existing.task).find((r) => r.request_id === requestId);
          if (dup) {
            return {
              status: "duplicate",
              task: existing.task,
              seq: existing.seq,
              state: existing.state,
              threadId: existing.thread_id,
              run: dup,
            };
          }
        }
        const rev = computeRevision(ws.worktree, existing?.base_sha ?? ws.headSha);
        if (!rev.ok) throw Error(rev.reason);

        const client = this.createClient();
        let threadId: string;
        let projectId: string | null;
        let latestTurnId: string | null;
        let threadName: string | null;
        try {
          const { thread } = await client.threadRead({ threadId: input.bindThreadId, includeTurns: false });
          if (thread.archived) throw Error("目标 Codex 线程已归档，请先取消归档或选择活跃线程。");
          verifyThreadMatches(thread, input.bindThreadId, input.projectId ?? existing?.project_id ?? null, ws.worktree);
          if (thread.projectId) {
            const { project } = await client.projectRead({ projectId: thread.projectId });
            if (!projectMatchesRoots(project, ws.repo, ws.worktree)) {
              throw Error("待绑定线程所属 Codex 项目根目录与当前仓库不匹配。");
            }
          }
          const page = await client.threadTurnsList({
            threadId: thread.id,
            sortDirection: "desc",
            limit: 1,
          });
          const latest = (page.data ?? page.turns)?.[0];
          if (latest?.status && ACTIVE_TURN_STATUSES.has(latest.status)) {
            throw Error("目标 Codex 线程仍有运行中的轮次，请等待完成或暂停后再绑定审查。");
          }
          threadId = thread.id;
          projectId = thread.projectId ?? null;
          latestTurnId = latest?.id ?? null;
          threadName = thread.name?.trim() || null;
        } finally {
          await client.close();
        }

        const brief = serializeBrief(input, existing?.brief);
        let taskRecord = existing;
        if (!taskRecord) {
          taskRecord = store.createTask({
            repo: ws.repo,
            task: taskId,
            title: input.title?.trim() || threadName || taskId,
            gemini_id: ctx.conversationId,
            thread_id: threadId,
            project_id: projectId,
            worktree: ws.worktree,
            branch: ws.branch,
            base_sha: ws.headSha,
            state: "ready",
            writer: null,
            last_turn: latestTurnId,
            revision: rev.revision,
            review_kind: "pending",
            brief,
          });
        }
        const expectedSeq = existing ? input.expectedSeq! : 0;
        const reserved = store.reserveRun({
          repo: taskRecord.repo,
          task: taskRecord.task,
          expectedSeq,
          requestId,
          actor: "codex",
          action: "bind",
          writer: null,
          nextState: "review",
          patch: {
            gemini_id: ctx.conversationId,
            thread_id: threadId,
            project_id: projectId,
            last_turn: latestTurnId,
            revision: rev.revision,
            review_kind: "pending",
            brief,
          },
        });
        if (reserved.duplicate) {
          return {
            status: "duplicate",
            task: reserved.task.task,
            seq: reserved.task.seq,
            state: reserved.task.state,
            threadId: reserved.task.thread_id,
            run: reserved.run,
          };
        }
        const done = store.finishRun({
          repo: taskRecord.repo,
          task: taskRecord.task,
          seq: reserved.seq,
          status: "completed",
          turnId: latestTurnId,
          summary: "绑定已有 Codex 线程进入待审状态",
        });
        return {
          status: "bound_for_review",
          task: done.task.task,
          worktree: done.task.worktree,
          threadId,
          threadUrl: `codex://threads/${threadId}`,
          projectId,
          turnId: latestTurnId,
          seq: done.task.seq,
          state: done.task.state,
          revision: done.task.revision,
          reviewKind: done.task.review_kind,
          conversationId: ctx.conversationId,
        };
      }

      // Codex dispatch actions: analyze | implement | resume.
      const requestId = input.requestId?.trim() || randomUUID();
      if (existing) {
        if (input.expectedSeq === undefined) {
          throw Error(`已有任务 ${existing.task}（seq=${existing.seq}），必须传入 expectedSeq 防止并发覆盖。`);
        }
        // Check idempotent replay BEFORE failing on unconfirmed previous runs.
        const priorRuns = store.listRuns(existing.repo, existing.task);
        const dup = priorRuns.find((r) => r.request_id === requestId);
        if (dup) {
          return {
            status: "duplicate",
            task: existing.task,
            seq: existing.seq,
            state: existing.state,
            run: dup,
          };
        }
        const latestRun = priorRuns.at(-1);
        if (latestRun && (latestRun.status === "pending" || latestRun.status === "running" || latestRun.status === "unverified")) {
          return {
            status: "needs_inspection",
            task: existing.task,
            seq: existing.seq,
            state: existing.state,
            pendingRun: latestRun,
            reason: "上一次派发尚未确认结束，禁止自动重派或新建线程。请先使用 task_status 核查或 task_pause 中断。",
          };
        }
      }

      const client = this.createClient();
      try {
        // Explicit existing-thread binding on first creation.
        let boundThreadId: string | null = existing?.thread_id ?? null;
        let boundProjectId: string | null = existing?.project_id ?? null;
        let boundLastTurn: string | null = existing?.last_turn ?? null;

        if (!existing && input.bindThreadId) {
          const { thread } = await client.threadRead({ threadId: input.bindThreadId, includeTurns: false });
          verifyThreadMatches(thread, input.bindThreadId, input.projectId ?? null, ws.worktree);
          if (thread.projectId) {
            const { project } = await client.projectRead({ projectId: thread.projectId });
            if (!projectMatchesRoots(project, ws.repo, ws.worktree)) {
              throw Error("待绑定线程所属 Codex 项目根目录与当前仓库不匹配。");
            }
          }
          const turnsPage = await client.threadTurnsList({
            threadId: thread.id,
            sortDirection: "desc",
            limit: 1,
          });
          boundThreadId = thread.id;
          boundProjectId = thread.projectId ?? null;
          boundLastTurn = (turnsPage.data ?? turnsPage.turns)?.[0]?.id ?? null;
        }

        // Pre-check existing bound thread for active turns or unacknowledged manual turns BEFORE reserving/sending.
        if (existing?.thread_id) {
          const { thread } = await client.threadRead({ threadId: existing.thread_id, includeTurns: false });
          verifyThreadMatches(thread, existing.thread_id, existing.project_id, existing.worktree);
          const page = await client.threadTurnsList({
            threadId: existing.thread_id,
            sortDirection: "desc",
            limit: 20,
            itemsView: "full",
          });
          const turns = page.data ?? page.turns ?? [];
          const latest = turns[0];
          if (latest?.status && ACTIVE_TURN_STATUSES.has(latest.status)) {
            return {
              status: "running",
              task: existing.task,
              threadId: existing.thread_id,
              turnId: latest.id,
              turnStatus: latest.status,
              seq: existing.seq,
              state: existing.state,
              reason: "Codex 线程当前仍有活动轮次，禁止并发派发。",
            };
          }
          if (existing.last_turn && latest?.id && latest.id !== existing.last_turn) {
            if (input.ackTurnId !== latest.id) {
              const newTurns: CodexTurn[] = [];
              for (const t of turns) {
                if (t.id === existing.last_turn) break;
                newTurns.push(t);
              }
              return {
                status: "manual_turns_detected",
                task: existing.task,
                threadId: existing.thread_id,
                knownLastTurn: existing.last_turn,
                latestTurnId: latest.id,
                seq: existing.seq,
                newTurns: newTurns.reverse().map(summarizeManualTurn),
                reason: "检测到 Codex 线程中存在未确认的新增人工轮次。已阻止旧指令派发，请先核对新增约束后再带 ackTurnId 续派。",
              };
            }
          }
        }

        const brief = serializeBrief(input, existing?.brief);
        let taskRecord = existing;
        if (!taskRecord) {
          const rev = computeRevision(ws.worktree, ws.headSha);
          taskRecord = store.createTask({
            repo: ws.repo,
            task: taskId,
            title: input.title?.trim() || taskId,
            gemini_id: ctx.conversationId,
            thread_id: boundThreadId,
            project_id: boundProjectId,
            worktree: ws.worktree,
            branch: ws.branch,
            base_sha: ws.headSha,
            state: "ready",
            writer: null,
            last_turn: boundLastTurn,
            revision: rev.ok ? rev.revision : null,
            review_kind: "pending",
            brief,
          });
        }

        const expectedSeq = existing ? input.expectedSeq! : 0;
        const reserved = store.reserveRun({
          repo: taskRecord.repo,
          task: taskRecord.task,
          expectedSeq,
          requestId,
          actor: "codex",
          action: input.action,
          writer: input.action === "analyze" ? null : "codex",
          nextState: "running",
          patch: {
            gemini_id: ctx.conversationId,
            brief,
            ...(input.ackTurnId ? { last_turn: input.ackTurnId } : {}),
          },
        });
        if (reserved.duplicate) {
          return {
            status: "duplicate",
            task: reserved.task.task,
            seq: reserved.task.seq,
            state: reserved.task.state,
            run: reserved.run,
          };
        }

        const promptText = buildHandoffPrompt(reserved.task.task, reserved.task.title, input);
        try {
          return await this.executeCodexTurn({
            store,
            client,
            task: reserved.task,
            seq: reserved.seq,
            requestId,
            action: input.action,
            promptText,
            explicitProjectId: input.projectId,
            effort: input.effort,
            waitSeconds: input.waitSeconds ?? 120,
          });
        } catch (err) {
          store.finishRun({
            repo: reserved.task.repo,
            task: reserved.task.task,
            seq: reserved.seq,
            status: "unverified",
            summary: err instanceof Error ? err.message : String(err),
            taskPatch: { state: "paused", writer: null },
          });
          throw err;
        }
      } finally {
        await client.close();
      }
    } finally {
      store.close();
    }
  }

  async taskPause(input: TaskPauseInput, rawContext: unknown) {
    const ctx = context.parse(rawContext);
    const worktree = resolveAuthorizedWorktree(ctx, input.worktree);
    const ws = inspectWorkspace(worktree);
    const store = TaskStore.open(this.dbPath);

    try {
      const existing = store.getTask(ws.repo, input.task);
      if (!existing) throw Error(`未找到任务 ${input.task}。`);
      if (existing.gemini_id && existing.gemini_id !== ctx.conversationId) {
        throw Error("此任务已绑定其他 Gemini 会话。");
      }
      if (existing.worktree !== ws.worktree) {
        throw Error("任务工作目录与当前工作区不匹配。");
      }

      const requestId = input.requestId?.trim() || randomUUID();
      const reserved = store.reserveRun({
        repo: existing.repo,
        task: existing.task,
        expectedSeq: input.expectedSeq,
        requestId,
        actor: "gemini",
        action: "pause",
        writer: null,
        nextState: "paused",
        allowWhileRunning: true,
      });
      if (reserved.duplicate) {
        return {
          status: "duplicate",
          task: reserved.task.task,
          seq: reserved.task.seq,
          state: reserved.task.state,
          run: reserved.run,
        };
      }

      let interruptedTurnId: string | null = null;
      let confirmedStopped = true;
      let latestTurnId = existing.last_turn;

      if (existing.thread_id) {
        const client = this.createClient();
        try {
          const page = await client.threadTurnsList({
            threadId: existing.thread_id,
            sortDirection: "desc",
            limit: 1,
          });
          const latest = (page.data ?? page.turns)?.[0];
          const targetTurn = input.turnId ?? (latest?.status && ACTIVE_TURN_STATUSES.has(latest.status) ? latest.id : null);
          if (targetTurn) {
            interruptedTurnId = targetTurn;
            await client.turnInterrupt({ threadId: existing.thread_id, turnId: targetTurn });
            const deadline = Date.now() + 5000;
            confirmedStopped = false;
            while (Date.now() < deadline) {
              const check = await client.threadTurnsList({
                threadId: existing.thread_id,
                sortDirection: "desc",
                limit: 1,
              });
              const cur = (check.data ?? check.turns)?.[0];
              if (cur?.id) latestTurnId = cur.id;
              if (!cur?.status || !ACTIVE_TURN_STATUSES.has(cur.status)) {
                confirmedStopped = true;
                break;
              }
              await sleep(Math.min(this.pollIntervalMs, 250));
            }
          } else if (latest?.id) {
            latestTurnId = latest.id;
          }
          await client.threadUnsubscribe({ threadId: existing.thread_id }).catch(() => {});
        } finally {
          await client.close();
        }
      }

      const done = store.finishRun({
        repo: existing.repo,
        task: existing.task,
        seq: reserved.seq,
        status: confirmedStopped ? "completed" : "unverified",
        turnId: interruptedTurnId ?? latestTurnId,
        summary: input.reason ?? (confirmedStopped ? "已暂停并确认停止" : "已禁止新派发，但中断状态待核实"),
        taskPatch: {
          state: "paused",
          writer: null,
          ...(latestTurnId ? { last_turn: latestTurnId } : {}),
        },
      });

      return {
        status: confirmedStopped ? "paused" : "pause_unverified",
        task: done.task.task,
        worktree: done.task.worktree,
        threadId: done.task.thread_id,
        interruptedTurnId,
        confirmedStopped,
        seq: done.task.seq,
        state: done.task.state,
      };
    } finally {
      store.close();
    }
  }

  async taskReview(input: TaskReviewInput, rawContext: unknown) {
    const ctx = context.parse(rawContext);
    const worktree = resolveAuthorizedWorktree(ctx, input.worktree);
    const ws = inspectWorkspace(worktree);
    const store = TaskStore.open(this.dbPath);

    try {
      const existing = store.getTask(ws.repo, input.task);
      if (!existing) throw Error(`未找到任务 ${input.task}。`);
      if (existing.gemini_id && existing.gemini_id !== ctx.conversationId) {
        throw Error("此任务已绑定其他 Gemini 会话。");
      }
      if (existing.worktree !== ws.worktree) {
        throw Error("任务工作目录与当前工作区不匹配。");
      }
      if (existing.seq !== input.expectedSeq) {
        throw Error(`任务序号已变化（期望 ${input.expectedSeq}，当前 ${existing.seq}，状态 ${existing.state}），请先刷新状态。`);
      }

      const requestId = input.requestId?.trim() || randomUUID();

      if (input.verdict === "close") {
        if (existing.state === "running") {
          throw Error("任务仍在执行中，请先等待结束或调用 task_pause 后再关闭。");
        }
        const reserved = store.reserveRun({
          repo: existing.repo,
          task: existing.task,
          expectedSeq: input.expectedSeq,
          requestId,
          actor: "gemini",
          action: "review",
          writer: null,
          nextState: "closed",
        });
        if (reserved.duplicate) {
          return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, state: reserved.task.state };
        }
        const done = store.finishRun({
          repo: existing.repo,
          task: existing.task,
          seq: reserved.seq,
          status: "completed",
          summary: `close:${input.evidence ?? ""}`,
          taskPatch: {
            state: "closed",
            writer: null,
            ...(input.evidence ? { evidence: input.evidence } : {}),
          },
        });
        let archivedThread = false;
        let archiveError: string | undefined;
        if (existing.thread_id && input.archiveThread !== false) {
          const client = this.createClient();
          try {
            await client.threadArchive({ threadId: existing.thread_id });
            archivedThread = true;
          } catch (err) {
            archiveError = err instanceof Error ? err.message : String(err);
          } finally {
            await client.close();
          }
        }
        return {
          status: "closed",
          task: done.task.task,
          seq: done.task.seq,
          state: done.task.state,
          reviewKind: done.task.review_kind,
          archivedThread,
          ...(archiveError ? { archiveError } : {}),
        };
      }

      if (input.verdict === "unverified") {
        const reserved = store.reserveRun({
          repo: existing.repo,
          task: existing.task,
          expectedSeq: input.expectedSeq,
          requestId,
          actor: "gemini",
          action: "review",
          writer: null,
          nextState: "paused",
        });
        if (reserved.duplicate) {
          return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, state: reserved.task.state };
        }
        const done = store.finishRun({
          repo: existing.repo,
          task: existing.task,
          seq: reserved.seq,
          status: "unverified",
          summary: `unverified:${input.evidence ?? "关键检查无法执行"}`,
          taskPatch: {
            state: "paused",
            writer: null,
            review_kind: "pending",
            ...(input.evidence ? { evidence: input.evidence } : {}),
          },
        });
        return {
          status: "unverified",
          task: done.task.task,
          seq: done.task.seq,
          state: done.task.state,
          reviewKind: done.task.review_kind,
        };
      }

      // Pass or Reject: strictly verify workspace revision and latest Codex turn.
      if (!input.revision) {
        throw Error("提交 pass/reject 结论必须传入当前核验过的 revision。");
      }
      const rev = computeRevision(existing.worktree, existing.base_sha);
      if (!rev.ok) {
        throw Error(`无法可靠计算当前代码版本摘要，禁止通过或退回：${rev.reason}`);
      }
      if (rev.revision !== input.revision) {
        throw Error(`工作区代码版本已变化（提交审查 ${input.revision}，当前 ${rev.revision}），旧 Review 结论已失效，请重新取差异后复审。`);
      }
      if (existing.revision && existing.revision !== rev.revision) {
        throw Error(`工作区代码已偏离已记录检查点（记录 ${existing.revision}，当前 ${rev.revision}），请先更新检查点再复审。`);
      }

      let latestTurnId = existing.last_turn;
      if (existing.thread_id) {
        const client = this.createClient();
        try {
          const page = await client.threadTurnsList({
            threadId: existing.thread_id,
            sortDirection: "desc",
            limit: 1,
          });
          const latest = (page.data ?? page.turns)?.[0];
          if (!latest?.id || !latest.status) throw Error("无法确认 Codex 最新轮次，已停止验收。");
          if (ACTIVE_TURN_STATUSES.has(latest.status)) {
            throw Error("Codex 仍在执行中，不能提交 Review 结论。");
          }
          const expectedTurn = input.turnId ?? existing.last_turn;
          if (expectedTurn && latest.id !== expectedTurn) {
            throw Error(`Codex 轮次已变化（期望 ${expectedTurn}，最新 ${latest.id}），旧 Review 结论已失效。`);
          }
          latestTurnId = latest.id;
        } finally {
          await client.close();
        }
      }

      if (input.verdict === "pass") {
        const reviewKind: ReviewKind = input.reviewKind ?? "independent";
        if (reviewKind === "pending") {
          throw Error("pass 结论不能使用 reviewKind=pending。");
        }
        if (reviewKind === "independent") {
          const writeActors = listWriteActorsSinceLastPass(store.listRuns(existing.repo, existing.task));
          if (writeActors.has("gemini")) {
            throw Error("Gemini 已参与当前版本代码修改，不能标为 independent 独立评审，请改为 self 或交由 human 复核。");
          }
        }
        const reserved = store.reserveRun({
          repo: existing.repo,
          task: existing.task,
          expectedSeq: input.expectedSeq,
          requestId,
          actor: "gemini",
          action: "review",
          writer: null,
          nextState: "passed",
        });
        if (reserved.duplicate) {
          return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, state: reserved.task.state };
        }
        const done = store.finishRun({
          repo: existing.repo,
          task: existing.task,
          seq: reserved.seq,
          status: "completed",
          turnId: latestTurnId,
          summary: `pass:${reviewKind}:${rev.revision}`,
          taskPatch: {
            state: "passed",
            writer: null,
            revision: rev.revision,
            review_kind: reviewKind,
            ...(latestTurnId ? { last_turn: latestTurnId } : {}),
            ...(input.evidence ? { evidence: input.evidence } : {}),
          },
        });
        return {
          status: "passed",
          task: done.task.task,
          seq: done.task.seq,
          state: done.task.state,
          revision: done.task.revision,
          turnId: latestTurnId,
          reviewKind: done.task.review_kind,
        };
      }

      // verdict === "reject"
      if (!input.issues?.length) {
        throw Error("退回返工（reject）必须至少提供一条阻断问题（issues）。");
      }
      if (existing.fixes >= 2) {
        throw Error("已达到最大自动返工次数（2 次），已阻止第三次自动返工，请汇总分歧和证据交由用户处理。");
      }

      const nextFixes = existing.fixes + 1;
      // Single-agent mode without Codex thread: record rework state without spawning Codex.
      if (!existing.thread_id) {
        const reserved = store.reserveRun({
          repo: existing.repo,
          task: existing.task,
          expectedSeq: input.expectedSeq,
          requestId,
          actor: "gemini",
          action: "review",
          writer: existing.writer,
          nextState: "ready",
          patch: { fixes: nextFixes, review_kind: "pending", evidence: input.evidence ?? existing.evidence },
        });
        if (reserved.duplicate) {
          return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, state: reserved.task.state };
        }
        const done = store.finishRun({
          repo: existing.repo,
          task: existing.task,
          seq: reserved.seq,
          status: "completed",
          summary: `reject:single-agent:fix#${nextFixes}`,
        });
        return {
          status: "rework_recorded",
          task: done.task.task,
          seq: done.task.seq,
          state: done.task.state,
          fixes: done.task.fixes,
        };
      }

      const reserved = store.reserveRun({
        repo: existing.repo,
        task: existing.task,
        expectedSeq: input.expectedSeq,
        requestId,
        actor: "codex",
        action: "fix",
        writer: "codex",
        nextState: "running",
        patch: {
          fixes: nextFixes,
          review_kind: "pending",
          ...(input.evidence ? { evidence: input.evidence } : {}),
        },
      });
      if (reserved.duplicate) {
        return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, state: reserved.task.state };
      }

      const client = this.createClient();
      try {
        const result = await this.executeCodexTurn({
          store,
          client,
          task: reserved.task,
          seq: reserved.seq,
          requestId,
          action: "fix",
          promptText: buildFixPrompt(existing.task, input.issues, input.evidence),
          waitSeconds: input.waitSeconds ?? 120,
        });
        return { ...result, fixes: nextFixes };
      } catch (err) {
        store.finishRun({
          repo: reserved.task.repo,
          task: reserved.task.task,
          seq: reserved.seq,
          status: "unverified",
          summary: err instanceof Error ? err.message : String(err),
          taskPatch: { state: "paused", writer: null },
        });
        throw err;
      } finally {
        await client.close();
      }
    } finally {
      store.close();
    }
  }
}

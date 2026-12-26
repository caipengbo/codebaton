import { realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { CodexClient } from "./codex/app-server-client.js";
import type { CodexTurn } from "./codex/protocol.js";
import { computeRevision, inspectWorkspace } from "./git.js";
import { readTasksReadOnly } from "./store.js";

export const context = z.object({
  conversationId: z.string().uuid(),
  workspacePaths: z.array(z.string().startsWith("/")).min(1),
}).strict();

export const binding = z.object({
  task: z.string().min(1),
  worktree: z.string().startsWith("/"),
  project_id: z.string().uuid().nullable(),
  thread_id: z.string().uuid(),
  gemini_id: z.string().uuid().nullable(),
  last_turn: z.string().uuid().nullable(),
});

const ACTIVE_TURN_STATUSES = new Set(["inProgress", "running", "pending", "queued"]);

type Reader = Pick<CodexClient, "threadRead" | "threadTurnsList"> & Partial<Pick<CodexClient, "threadList">>;

export interface StatusOptions {
  waitSeconds?: number;
  pollIntervalMs?: number;
  includeSummary?: boolean;
  includeBrief?: boolean;
  summaryTurns?: number;
  listCandidates?: boolean;
}

export interface TaskSandboxConfig {
  workspaceRoot?: string;
  extraWritablePaths: string[];
  networkAccess: boolean;
}

export interface SandboxCapabilities {
  mode: "read-only" | "workspace-write";
  writableRoots: string[];
  extraWritablePaths: string[];
  networkAccess: boolean;
  networkScope: "full" | "none";
  loopbackBindAllowed: boolean;
}

export function expandLookupRoots(workspacePaths: string[]): Set<string> {
  const roots = new Set<string>();
  for (const p of workspacePaths) {
    const canon = realpathSync(p);
    roots.add(canon);
    const ws = inspectWorkspace(canon);
    if (ws.isGit) roots.add(ws.worktree);
  }
  return roots;
}

export function parseSandboxConfig(raw: string | null | undefined): TaskSandboxConfig {
  if (!raw) return { extraWritablePaths: [], networkAccess: false };
  try {
    const parsed = JSON.parse(raw) as { workspaceRoot?: unknown; extraWritablePaths?: unknown; networkAccess?: unknown };
    const extraWritablePaths = Array.isArray(parsed.extraWritablePaths)
      ? parsed.extraWritablePaths.filter((p): p is string => typeof p === "string" && p.startsWith("/"))
      : [];
    const workspaceRoot =
      typeof parsed.workspaceRoot === "string" && parsed.workspaceRoot.startsWith("/")
        ? parsed.workspaceRoot
        : undefined;
    return {
      ...(workspaceRoot ? { workspaceRoot } : {}),
      extraWritablePaths,
      networkAccess: parsed.networkAccess === true,
    };
  } catch {
    return { extraWritablePaths: [], networkAccess: false };
  }
}

export function describeSandboxCapabilities(
  worktree: string,
  cfg: TaskSandboxConfig,
  mode: "read-only" | "workspace-write" = "workspace-write",
): SandboxCapabilities {
  if (mode === "read-only") {
    return {
      mode,
      writableRoots: [],
      extraWritablePaths: cfg.extraWritablePaths,
      networkAccess: false,
      networkScope: "none",
      loopbackBindAllowed: false,
    };
  }
  const primaryRoot = cfg.workspaceRoot ?? worktree;
  const writableRoots = [primaryRoot, ...cfg.extraWritablePaths.filter((p) => p !== primaryRoot)];
  return {
    mode,
    writableRoots,
    extraWritablePaths: cfg.extraWritablePaths,
    networkAccess: cfg.networkAccess,
    networkScope: cfg.networkAccess ? "full" : "none",
    loopbackBindAllowed: cfg.networkAccess,
  };
}

export function truncatePreservingTail(text: string, maxChars = 6000, headChars = 2000): string {
  if (text.length <= maxChars) return text;
  const tailBudget = Math.max(500, maxChars - headChars - 40);
  const omitted = text.length - headChars - tailBudget;
  return `${text.slice(0, headChars)}\n…[中间省略 ${omitted} 字符，已保留结尾完整结论]…\n${text.slice(-tailBudget)}`;
}

function sameCanonicalPath(target: string | undefined | null, roots: Set<string>): boolean {
  if (!target) return false;
  try {
    return roots.has(realpathSync(target));
  } catch {
    return false;
  }
}

function tailSnippet(text: string | undefined | null, maxChars = 300): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.length <= maxChars) return trimmed;
  return `…${trimmed.slice(-maxChars)}`;
}

export function summarizeTurn(turn: CodexTurn) {
  const items = turn.items ?? [];
  const userPrompt = items
    .filter((i) => i.type === "userMessage")
    .map((i) => i.text ?? i.content?.map((c) => c.text ?? "").join("") ?? "")
    .filter(Boolean)
    .join("\n")
    .trim()
    .slice(0, 300);

  const agentSummaryRaw = items
    .filter((i) => i.type === "agentMessage")
    .map((i) => i.text ?? i.content?.map((c) => c.text ?? "").join("") ?? "")
    .filter(Boolean)
    .join("\n")
    .trim();
  const agentSummary = truncatePreservingTail(agentSummaryRaw, 6000, 2000);

  const commands = items
    .filter((i) => i.type === "commandExecution")
    .slice(0, 20)
    .map((i) => {
      const outputTail = tailSnippet(i.aggregatedOutput, 300);
      return {
        command: (i.command ?? "").slice(0, 300),
        status: i.status ?? "unknown",
        exitCode: i.exitCode ?? null,
        ...(typeof i.durationMs === "number" ? { durationMs: i.durationMs } : {}),
        ...(outputTail ? { outputTail } : {}),
      };
    });

  const changedFileSet = new Set<string>();
  for (const item of items) {
    if (item.type === "fileChange" && Array.isArray(item.changes)) {
      for (const ch of item.changes) {
        if (ch.path) changedFileSet.add(ch.path);
      }
    }
  }

  return {
    ...(userPrompt ? { userPrompt } : {}),
    agentSummary,
    commands,
    changedFiles: [...changedFileSet].slice(0, 100),
    error: turn.error?.message ?? null,
  };
}

export async function readCodexThreadProgress(
  client: Reader,
  params: {
    threadId: string;
    projectId: string | null;
    worktree: string;
    expectedCwd?: string;
    waitSeconds?: number;
    pollIntervalMs?: number;
    includeSummary?: boolean;
    summaryTurns?: number;
  },
) {
  const { thread } = await client.threadRead({ threadId: params.threadId, includeTurns: false });
  const threadCanon = thread.cwd ? (() => { try { return realpathSync(thread.cwd); } catch { return null; } })() : null;
  const cwdOk =
    threadCanon !== null &&
    (threadCanon === params.worktree || (params.expectedCwd !== undefined && threadCanon === params.expectedCwd));
  if (
    thread.id !== params.threadId ||
    (params.projectId && thread.projectId !== params.projectId) ||
    !cwdOk
  ) {
    throw Error("Codex 线程、项目或目录不匹配，已停止查询。");
  }

  const waitMs = Math.min(Math.max(0, params.waitSeconds ?? 0), 60) * 1000;
  const pollMs = Math.max(50, params.pollIntervalMs ?? 500);
  const deadline = Date.now() + waitMs;
  const summaryTurns = params.includeSummary
    ? Math.min(Math.max(1, Math.trunc(params.summaryTurns ?? 1)), 10)
    : 1;
  let turns: CodexTurn[] = [];
  let latest: CodexTurn | undefined;

  for (;;) {
    const page = await client.threadTurnsList({
      threadId: params.threadId,
      sortDirection: "desc",
      limit: summaryTurns,
      ...(params.includeSummary ? { itemsView: "full" as const } : {}),
    });
    turns = page.data ?? page.turns ?? [];
    latest = turns[0];
    if (!latest?.id || !latest.status) throw Error("无法确认最新轮次。");
    if (!ACTIVE_TURN_STATUSES.has(latest.status) || Date.now() >= deadline) break;
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
  }

  const recentTurns = params.includeSummary && summaryTurns > 1
    ? [...turns].reverse().map((t) => ({
        turnId: t.id,
        status: t.status ?? "unknown",
        ...summarizeTurn(t),
      }))
    : undefined;

  return {
    thread,
    latest: latest!,
    lastTurnSummary: params.includeSummary ? summarizeTurn(latest!) : undefined,
    recentTurns,
  };
}

export async function status(
  reader: Reader | (() => Reader),
  dbPath: string,
  task: string,
  input: unknown,
  options: StatusOptions = {},
) {
  // Hook output is routing context, never permission to modify anything.
  const { conversationId, workspacePaths } = context.parse(input);
  const roots = expandLookupRoots(workspacePaths);
  const unbound = { task, conversationId, state: "unbound" };
  const matches = readTasksReadOnly(dbPath, task, roots);
  if (!matches.length) {
    if (!options.listCandidates) return unbound;
    const client = typeof reader === "function" ? reader() : reader;
    if (!client.threadList) throw Error("当前客户端不支持列举候选 Codex 线程。");
    const listed = await client.threadList({ archived: false, limit: 50 });
    const candidates = (listed.data ?? [])
      .filter((t) => !t.archived && !t.ephemeral && sameCanonicalPath(t.cwd, roots))
      .slice(0, 10)
      .map((t) => ({
        threadId: t.id,
        name: t.name ?? null,
        cwd: t.cwd ?? null,
        projectId: t.projectId ?? null,
        reasoningEffort: t.reasoningEffort ?? null,
        updatedAt: t.updatedAt ?? null,
        threadUrl: `codex://threads/${t.id}`,
      }));
    return { ...unbound, candidates };
  }
  if (matches.length !== 1) throw Error("同一任务号命中了多个工作目录，请缩小工作区。");

  const row = matches[0]!;
  if (row.gemini_id && row.gemini_id !== conversationId) {
    throw Error("此任务已绑定其他 Gemini 会话。");
  }

  const sandboxCfg = parseSandboxConfig(row.sandbox_config);
  const sandbox = describeSandboxCapabilities(row.worktree, sandboxCfg);
  const rev = row.revision ? computeRevision(row.worktree, row.base_sha, sandboxCfg.extraWritablePaths) : null;
  const revisionMeta = row.revision
    ? {
        revision: row.revision,
        currentRevision: rev?.ok ? rev.revision : null,
        revisionChanged: rev?.ok ? rev.revision !== row.revision : true,
      }
    : {};

  // Single-agent task (no Codex thread bound yet): never spawn Codex App Server.
  if (!row.thread_id) {
    return {
      task,
      conversationId,
      state: row.state,
      writer: row.writer,
      seq: row.seq,
      fixes: row.fixes,
      reviewKind: row.review_kind,
      geminiBound: row.gemini_id !== null,
      threadId: null,
      lastTurn: row.last_turn,
      sandbox,
      ...revisionMeta,
      ...(options.includeSummary ? { evidence: row.evidence } : {}),
      ...(options.includeBrief ? { brief: row.brief } : {}),
    };
  }

  const b = binding.parse({
    task: row.task,
    worktree: row.worktree,
    project_id: row.project_id,
    thread_id: row.thread_id,
    gemini_id: row.gemini_id,
    last_turn: row.last_turn,
  });

  const client = typeof reader === "function" ? reader() : reader;
  const progress = await readCodexThreadProgress(client, {
    threadId: b.thread_id,
    projectId: b.project_id,
    worktree: b.worktree,
    expectedCwd: sandboxCfg.workspaceRoot,
    waitSeconds: options.waitSeconds,
    pollIntervalMs: options.pollIntervalMs,
    includeSummary: options.includeSummary,
    summaryTurns: options.summaryTurns,
  });

  const threadEffort = progress.thread.reasoningEffort ?? null;
  const changedSinceCheckpoint = b.last_turn !== null ? progress.latest.id !== b.last_turn : true;
  let nextAction: string | undefined;
  if (row.state === "running" && progress.latest.status && ACTIVE_TURN_STATUSES.has(progress.latest.status)) {
    nextAction = `Codex 轮次仍在执行中；请调用 task_status(task="${task}", waitSeconds=60, includeSummary=true) 继续等待并自动收敛状态，或调用 task_pause(task="${task}", expectedSeq=${row.seq}) 主动中断。`;
  } else if (changedSinceCheckpoint && row.state !== "running") {
    nextAction = `检测到未登记的新轮次 ${progress.latest.id}；下次调用 task_run 如需基于该轮次续派，请携带 expectedSeq=${row.seq} 与 ackTurnId="${progress.latest.id}"。`;
  }

  return {
    task,
    conversationId,
    state: row.state,
    writer: row.writer,
    seq: row.seq,
    fixes: row.fixes,
    reviewKind: row.review_kind,
    geminiBound: b.gemini_id !== null,
    threadId: progress.thread.id,
    threadUrl: `codex://threads/${progress.thread.id}`,
    threadEffort,
    effectiveEffort: threadEffort,
    lastTurn: progress.latest.id,
    turnStatus: progress.latest.status,
    changedSinceCheckpoint,
    sandbox,
    ...revisionMeta,
    ...(nextAction ? { nextAction } : {}),
    ...(options.includeSummary
      ? {
          lastTurnSummary: progress.lastTurnSummary,
          ...(progress.recentTurns ? { recentTurns: progress.recentTurns } : {}),
          evidence: row.evidence,
        }
      : {}),
    ...(options.includeBrief ? { brief: row.brief } : {}),
  };
}

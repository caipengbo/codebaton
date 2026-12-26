import { realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { CodexClient } from "./codex/app-server-client.js";
import type { CodexTurn } from "./codex/protocol.js";
import { computeRevision } from "./git.js";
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
  listCandidates?: boolean;
}

function sameCanonicalPath(target: string | undefined | null, roots: Set<string>): boolean {
  if (!target) return false;
  try {
    return roots.has(realpathSync(target));
  } catch {
    return false;
  }
}

export function summarizeTurn(turn: CodexTurn) {
  const items = turn.items ?? [];
  const agentSummary = items
    .filter((i) => i.type === "agentMessage")
    .map((i) => i.text ?? i.content?.map((c) => c.text ?? "").join("") ?? "")
    .filter(Boolean)
    .join("\n")
    .trim()
    .slice(0, 2000);

  const commands = items
    .filter((i) => i.type === "commandExecution")
    .slice(0, 20)
    .map((i) => ({
      command: (i.command ?? "").slice(0, 300),
      status: i.status ?? "unknown",
      exitCode: i.exitCode ?? null,
    }));

  const changedFileSet = new Set<string>();
  for (const item of items) {
    if (item.type === "fileChange" && Array.isArray(item.changes)) {
      for (const ch of item.changes) {
        if (ch.path) changedFileSet.add(ch.path);
      }
    }
  }

  return {
    agentSummary,
    commands,
    changedFiles: [...changedFileSet].slice(0, 100),
    error: turn.error?.message ?? null,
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
  const roots = new Set(workspacePaths.map((p) => realpathSync(p)));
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

  const rev = row.revision ? computeRevision(row.worktree, row.base_sha) : null;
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
      ...revisionMeta,
      ...(options.includeSummary ? { brief: row.brief, evidence: row.evidence } : {}),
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
  const { thread } = await client.threadRead({ threadId: b.thread_id, includeTurns: false });
  if (
    thread.id !== b.thread_id ||
    (b.project_id && thread.projectId !== b.project_id) ||
    !thread.cwd ||
    realpathSync(thread.cwd) !== b.worktree
  ) {
    throw Error("Codex 线程、项目或目录不匹配，已停止查询。");
  }

  const waitMs = Math.min(Math.max(0, options.waitSeconds ?? 0), 60) * 1000;
  const pollMs = Math.max(50, options.pollIntervalMs ?? 500);
  const deadline = Date.now() + waitMs;
  let latest: CodexTurn | undefined;

  for (;;) {
    const page = await client.threadTurnsList({
      threadId: b.thread_id,
      sortDirection: "desc",
      limit: 1,
      ...(options.includeSummary ? { itemsView: "full" as const } : {}),
    });
    latest = (page.data ?? page.turns)?.[0];
    if (!latest?.id || !latest.status) throw Error("无法确认最新轮次。");
    if (!ACTIVE_TURN_STATUSES.has(latest.status) || Date.now() >= deadline) break;
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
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
    threadId: thread.id,
    threadUrl: `codex://threads/${thread.id}`,
    lastTurn: latest.id,
    turnStatus: latest.status,
    changedSinceCheckpoint: b.last_turn !== null ? latest.id !== b.last_turn : true,
    ...revisionMeta,
    ...(options.includeSummary ? { lastTurnSummary: summarizeTurn(latest), brief: row.brief, evidence: row.evidence } : {}),
  };
}

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { CodexClient } from "./codex/app-server-client.js";
import type { CodexThread, CodexTurn, Project, SandboxPolicy } from "./codex/protocol.js";
import { computeRevision, inspectWorkspace } from "./git.js";
import {
  context,
  describeSandboxCapabilities,
  expandLookupRoots,
  parseSandboxConfig,
  status,
  truncatePreservingTail,
  type SandboxCapabilities,
  type StatusOptions,
  type TaskSandboxConfig,
} from "./status.js";
import {
  readLatestRunReadOnly,
  readTasksReadOnly,
  TaskStore,
  type ReviewKind,
  type RunRecord,
  type TaskRecord,
  type TaskState,
} from "./store.js";

const ACTIVE_TURN_STATUSES = new Set(["inProgress", "running", "pending", "queued"]);
const CODE_WRITE_ACTIONS = new Set(["implement", "resume", "fix", "checkpoint"]);
const MAX_DISPATCH_WAIT_SECONDS = 120;
const DEFAULT_IDLE_TIMEOUT_SECONDS = 240;
const DEFAULT_COMMAND_IDLE_TIMEOUT_SECONDS = 480;
const DEFAULT_MAX_TURN_DURATION_SECONDS = 1800;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 5000;
const PENDING_REJECT_PREFIX = "active_writer_conflict_reject:";
const NON_PROGRESS_NOTIFICATION_METHODS = new Set([
  "thread/readState/changed",
  "thread/status/changed",
  "thread/name/updated",
  "thread/section/changed",
]);

export interface TurnActivitySnapshot {
  startedAt: string;
  lastActivityAt: string;
  elapsedSeconds: number;
  idleSeconds: number;
  idleTimeoutSeconds: number;
  effectiveIdleTimeoutSeconds: number;
  maxTurnDurationSeconds: number;
  activityCount: number;
  currentCommand: string | null;
  latestActivity: string;
}

interface ActiveTurnSession {
  client: CodexClient;
  threadId: string;
  turnId: string;
  seq: number;
  action: "analyze" | "implement" | "resume" | "fix";
  threadEffort: string | null;
  effectiveEffort: string | null;
  done: Promise<Record<string, unknown>>;
  isSettled: () => boolean;
  getActivitySnapshot: () => TurnActivitySnapshot;
  interrupt: () => Promise<{ confirmedStopped: boolean; latestTurnId: string | null }>;
}

export interface TaskStatusInput extends StatusOptions {
  task: string;
}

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
  idleTimeoutSeconds?: number;
  maxTurnDurationSeconds?: number;
  extraWritablePaths?: string[];
  networkAccess?: boolean;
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
  extraWritablePaths?: string[];
  networkAccess?: boolean;
  effort?: string;
  waitSeconds?: number;
  idleTimeoutSeconds?: number;
  maxTurnDurationSeconds?: number;
}

export interface ServiceOptions {
  dbPath: string;
  createClient: () => CodexClient;
  pollIntervalMs?: number;
  idleTimeoutMs?: number;
  commandIdleTimeoutMs?: number;
  maxTurnDurationMs?: number;
  interruptTimeoutMs?: number;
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

function verifyThreadMatches(
  thread: CodexThread,
  expectedId: string,
  expectedProjectId: string | null,
  worktree: string,
  expectedCwd?: string,
): void {
  if (thread.id !== expectedId) throw Error("Codex 线程 ID 不匹配，已停止操作。");
  if (thread.ephemeral) throw Error("Codex 线程为临时线程（ephemeral），拒绝绑定或续接。");
  if (expectedProjectId && thread.projectId !== expectedProjectId) {
    throw Error("Codex 线程所属项目不匹配，已停止操作。");
  }
  const cwdMatches =
    Boolean(thread.cwd) &&
    (samePath(thread.cwd, worktree) || (expectedCwd !== undefined && samePath(thread.cwd, expectedCwd)));
  if (!cwdMatches) {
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

function isTurnAlreadyStoppedError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("thread not found") ||
    msg.includes("not loaded") ||
    msg.includes("no active turn") ||
    msg.includes("already completed") ||
    msg.includes("already interrupted") ||
    msg.includes("turn not found")
  );
}

function tryRealpath(p: string): string | null {
  try { return realpathSync(p); } catch { return null; }
}

function buildSensitiveBlockedRoots(dbPath?: string): Array<{ path: string; label: string }> {
  const blocked: Array<{ path: string; label: string }> = [
    { path: "/", label: "系统根目录" },
    { path: "/etc", label: "系统配置目录" },
    { path: "/private/etc", label: "系统配置目录" },
    { path: "/usr", label: "系统目录" },
    { path: "/System", label: "系统目录" },
    { path: "/Library", label: "系统库目录" },
    { path: "/var/db", label: "系统数据目录" },
    { path: "/var/root", label: "系统目录" },
    { path: "/private/var/db", label: "系统数据目录" },
    { path: "/private/var/root", label: "系统目录" },
  ];
  const home = tryRealpath(homedir());
  if (home) {
    blocked.push({ path: home, label: "用户主目录" });
    for (const sub of [".ssh", ".codex", ".gemini", ".aws", ".gnupg", ".kube", ".config/gh"]) {
      const full = join(home, sub);
      blocked.push({ path: tryRealpath(full) ?? full, label: `敏感凭据/配置目录 ~/${sub}` });
    }
  }
  if (dbPath) {
    const dataDir = dirname(dbPath);
    blocked.push({ path: tryRealpath(dataDir) ?? dataDir, label: "CodeBaton 状态库目录" });
  }
  return blocked;
}

function normalizeExtraWritablePaths(
  paths: string[] | undefined,
  primaryRoot: string,
  dbPath?: string,
): string[] {
  if (!paths?.length) return [];
  const blockedRoots = buildSensitiveBlockedRoots(dbPath);
  const normalized = new Set<string>();
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!isAbsolute(trimmed)) {
      throw Error(`extraWritablePaths 必须使用绝对路径：${trimmed}`);
    }
    if (!existsSync(trimmed)) {
      throw Error(`extraWritablePaths 路径不存在：${trimmed}`);
    }
    const canon = realpathSync(trimmed);
    if (!statSync(canon).isDirectory()) {
      throw Error(`extraWritablePaths 必须是已存在的目录：${canon}`);
    }
    for (const b of blockedRoots) {
      if (canon === b.path) {
        throw Error(`禁止将${b.label}作为 extraWritablePaths：${canon}`);
      }
      if (b.path !== "/" && b.path !== tryRealpath(homedir()) && (isWithinOrEqual(canon, b.path) || isWithinOrEqual(b.path, canon))) {
        throw Error(`禁止将包含或位于${b.label}的路径作为 extraWritablePaths：${canon}`);
      }
    }
    if (canon !== primaryRoot) normalized.add(canon);
  }
  return [...normalized].sort();
}

function resolveTaskSandboxConfig(
  input: { extraWritablePaths?: string[]; networkAccess?: boolean },
  existingRaw: string | null | undefined,
  worktree: string,
  authorizedRoot: string,
  dbPath?: string,
): { config: TaskSandboxConfig; serialized: string | null } {
  const prev = parseSandboxConfig(existingRaw);
  const workspaceRoot =
    authorizedRoot !== worktree
      ? authorizedRoot
      : prev.workspaceRoot;
  const primaryRoot = workspaceRoot ?? worktree;
  const extraWritablePaths = input.extraWritablePaths !== undefined
    ? normalizeExtraWritablePaths(input.extraWritablePaths, primaryRoot, dbPath)
    : prev.extraWritablePaths;
  const networkAccess = input.networkAccess !== undefined ? Boolean(input.networkAccess) : prev.networkAccess;
  const config: TaskSandboxConfig = {
    ...(workspaceRoot ? { workspaceRoot } : {}),
    extraWritablePaths,
    networkAccess,
  };
  const hasExplicitOrPrev =
    Boolean(workspaceRoot) ||
    input.extraWritablePaths !== undefined ||
    input.networkAccess !== undefined ||
    Boolean(existingRaw);
  return {
    config,
    serialized: hasExplicitOrPrev ? JSON.stringify(config) : null,
  };
}

function buildTurnSandboxPolicy(
  action: "analyze" | "implement" | "resume" | "fix",
  worktree: string,
  cfg: TaskSandboxConfig,
): SandboxPolicy {
  if (action === "analyze") {
    return { type: "readOnly", networkAccess: false };
  }
  const primaryRoot = cfg.workspaceRoot ?? worktree;
  return {
    type: "workspaceWrite",
    writableRoots: [primaryRoot, ...cfg.extraWritablePaths.filter((p) => p !== primaryRoot)],
    networkAccess: cfg.networkAccess,
  };
}

function extractPendingRejectFromRuns(runs: RunRecord[]): { issues: ReviewIssue[]; evidence?: string } | null {
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i]!;
    if ((r.action === "fix" && (r.status === "blocked" || r.status === "failed")) && r.summary?.startsWith(PENDING_REJECT_PREFIX)) {
      try {
        const parsed = JSON.parse(r.summary.slice(PENDING_REJECT_PREFIX.length)) as {
          issues?: unknown;
          evidence?: unknown;
        };
        if (Array.isArray(parsed.issues) && parsed.issues.length) {
          const issues = parsed.issues.filter(
            (item): item is ReviewIssue =>
              Boolean(item) &&
              typeof item === "object" &&
              typeof (item as ReviewIssue).expected === "string" &&
              typeof (item as ReviewIssue).actual === "string",
          );
          if (issues.length) {
            return {
              issues,
              evidence: typeof parsed.evidence === "string" && parsed.evidence ? parsed.evidence : undefined,
            };
          }
        }
      } catch {
        // ignore malformed summary
      }
    }
    // Stop scanning once we cross a completed write or pass boundary.
    if (r.status === "completed" && (CODE_WRITE_ACTIONS.has(r.action) || (r.action === "review" && r.summary?.startsWith("pass:")))) {
      break;
    }
  }
  return null;
}

function formatRunSummaryForStatus(summary: string | null): string | null {
  if (!summary) return null;
  if (summary.startsWith(PENDING_REJECT_PREFIX)) {
    return "上次退回返工未能派发（已保留待修复 issues，未消耗返工次数）。";
  }
  return summary;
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

function normalizeEffortOverride(effort?: string): string | undefined {
  if (!effort) return undefined;
  const trimmed = effort.trim();
  if (!trimmed || trimmed.toLowerCase() === "inherit") return undefined;
  return trimmed;
}

function parseEnvSeconds(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function describeProgressNotification(
  method: string,
  notifParams: unknown,
  threadId: string,
  currentCommand: string | null,
): { label: string; command?: string | null } | null {
  if (NON_PROGRESS_NOTIFICATION_METHODS.has(method)) return null;
  const isThreadScopedPrefix =
    method.startsWith("item/") ||
    method.startsWith("turn/") ||
    method.startsWith("thread/") ||
    method.startsWith("codex/");
  if (!isThreadScopedPrefix) return null;
  const p = (notifParams && typeof notifParams === "object" ? notifParams : {}) as Record<string, unknown>;
  const notifThread = typeof p.threadId === "string" ? p.threadId : null;
  if (notifThread && notifThread !== threadId) return null;

  if (method === "item/started" || method === "item/completed") {
    const item = (p.item && typeof p.item === "object" ? p.item : null) as Record<string, unknown> | null;
    const itemType = typeof item?.type === "string" ? item.type : "item";
    const verb = method === "item/started" ? "started" : "completed";
    if (itemType === "commandExecution") {
      const cmd = typeof item?.command === "string" ? item.command.replace(/\s+/g, " ").trim().slice(0, 120) : "";
      return {
        label: cmd ? `command ${verb}: ${cmd}` : `command ${verb}`,
        command: method === "item/started" ? (cmd || currentCommand) : null,
      };
    }
    if (itemType === "fileChange") {
      const changes = Array.isArray(item?.changes) ? item.changes : [];
      const firstPath =
        changes[0] && typeof changes[0] === "object" && typeof (changes[0] as { path?: unknown }).path === "string"
          ? (changes[0] as { path: string }).path
          : "";
      return { label: firstPath ? `fileChange ${verb}: ${firstPath}` : `fileChange ${verb}` };
    }
    return { label: `${itemType} ${verb}` };
  }
  if (method === "item/commandExecution/outputDelta" || method === "item/commandExecution/terminalInteraction") {
    return { label: currentCommand ? `command output: ${currentCommand}` : "command output" };
  }
  if (method === "item/agentMessage/delta") return { label: "agentMessage delta" };
  if (method === "item/plan/delta" || method === "turn/plan/updated") return { label: "plan updated" };
  if (method === "item/fileChange/outputDelta" || method === "item/fileChange/patchUpdated" || method === "turn/diff/updated") {
    return { label: "fileChange updated" };
  }
  if (method === "item/mcpToolCall/progress") return { label: "mcpToolCall progress" };
  if (method.startsWith("item/reasoning/")) return { label: "reasoning" };
  if (method === "thread/tokenUsage/updated") return { label: "tokenUsage updated" };
  if (method === "thread/compacted") return { label: "thread compacted" };
  if (method === "turn/started") return { label: "turn started" };
  // Any other future item/turn/thread/codex progress event still refreshes watchdog activity.
  return { label: method };
}

export class CodeBatonService {
  private readonly dbPath: string;
  private readonly createClient: () => CodexClient;
  private readonly pollIntervalMs: number;
  private readonly defaultIdleTimeoutMs: number;
  private readonly defaultCommandIdleTimeoutMs: number | undefined;
  private readonly defaultMaxTurnDurationMs: number;
  private readonly interruptTimeoutMs: number;
  private readonly activeTurns = new Map<string, ActiveTurnSession>();

  constructor(options: ServiceOptions) {
    this.dbPath = options.dbPath;
    this.createClient = options.createClient;
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.defaultIdleTimeoutMs =
      options.idleTimeoutMs ??
      parseEnvSeconds("CODEBATON_IDLE_TIMEOUT_SECONDS", DEFAULT_IDLE_TIMEOUT_SECONDS, 30, 1800) * 1000;
    this.defaultCommandIdleTimeoutMs = options.commandIdleTimeoutMs;
    this.defaultMaxTurnDurationMs =
      options.maxTurnDurationMs ??
      parseEnvSeconds("CODEBATON_MAX_TURN_SECONDS", DEFAULT_MAX_TURN_DURATION_SECONDS, 60, 7200) * 1000;
    this.interruptTimeoutMs = options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
  }

  private taskKey(repo: string, task: string): string {
    return `${repo}\0${task}`;
  }

  async shutdown(): Promise<void> {
    const sessions = [...this.activeTurns.values()];
    this.activeTurns.clear();
    await Promise.all(sessions.map((s) => s.interrupt().catch(() => {})));
  }

  private attachLatestRunDiagnostics(res: Record<string, unknown>, row: TaskRecord): Record<string, unknown> {
    if (row.state === "closed") return res;
    const latestRun = readLatestRunReadOnly(this.dbPath, row.repo, row.task);
    if (!latestRun) return res;
    if (latestRun.status === "pending" || latestRun.status === "unverified") {
      return {
        ...res,
        pendingRun: latestRun,
        lastRunStatus: latestRun.status,
        lastRunAction: latestRun.action,
        lastRunSummary: formatRunSummaryForStatus(latestRun.summary),
        nextAction:
          (typeof res.nextAction === "string" ? res.nextAction : null) ??
          `检测到未收敛的 ${latestRun.action} 记录（seq=${latestRun.seq}, status=${latestRun.status}）；请调用 task_pause(task="${row.task}", expectedSeq=${row.seq}) 清理后再继续。`,
      };
    }
    if (latestRun.status === "interrupted" || latestRun.status === "blocked" || latestRun.status === "failed") {
      return {
        ...res,
        lastRunStatus: latestRun.status,
        lastRunAction: latestRun.action,
        lastRunSummary: formatRunSummaryForStatus(latestRun.summary),
      };
    }
    return res;
  }

  async taskStatus(input: TaskStatusInput, rawContext: unknown) {
    const ctx = context.parse(rawContext);
    const roots = expandLookupRoots(ctx.workspacePaths);
    const matches = readTasksReadOnly(this.dbPath, input.task, roots);

    // Pure read-only fast path for unbound, ambiguous, single-agent, or non-running tasks.
    if (matches.length !== 1 || matches[0]!.state !== "running" || !matches[0]!.thread_id) {
      const holder: { client: CodexClient | null } = { client: null };
      try {
        const res = (await status(
          () => {
            if (!holder.client) holder.client = this.createClient();
            return holder.client;
          },
          this.dbPath,
          input.task,
          ctx,
          input,
        )) as Record<string, unknown>;
        if (matches.length === 1) {
          return this.attachLatestRunDiagnostics(res, matches[0]!);
        }
        return res;
      } finally {
        if (holder.client) await holder.client.close();
      }
    }

    const row = matches[0]!;
    if (row.gemini_id && row.gemini_id !== ctx.conversationId) {
      throw Error("此任务已绑定其他 Gemini 会话。");
    }

    const key = this.taskKey(row.repo, row.task);
    const session = this.activeTurns.get(key);
    const waitMs = Math.min(Math.max(0, input.waitSeconds ?? 0), 60) * 1000;

    if (session) {
      if (!session.isSettled() && waitMs > 0) {
        const ac = new AbortController();
        await Promise.race([
          session.done.then(() => { ac.abort(); }).catch(() => { ac.abort(); }),
          sleep(waitMs, undefined, { signal: ac.signal }).catch(() => {}),
        ]);
      }
      if (!session.isSettled()) {
        // Still running in background: use an independent read-only client to avoid racing with cleanupClient().
        const readHolder: { client: CodexClient | null } = { client: null };
        try {
          const live = (await status(
            () => {
              if (!readHolder.client) readHolder.client = this.createClient();
              return readHolder.client;
            },
            this.dbPath,
            input.task,
            ctx,
            { ...input, waitSeconds: 0 },
          )) as Record<string, unknown>;
          return {
            ...live,
            threadEffort: session.threadEffort,
            effectiveEffort: session.effectiveEffort,
            ...session.getActivitySnapshot(),
          };
        } finally {
          if (readHolder.client) await readHolder.client.close();
        }
      }
      // Hosted turn settled: re-read DB cleanly and only claim reconciled=true when state actually left running.
      const holder: { client: CodexClient | null } = { client: null };
      try {
        const fresh = (await status(
          () => {
            if (!holder.client) holder.client = this.createClient();
            return holder.client;
          },
          this.dbPath,
          input.task,
          ctx,
          { ...input, waitSeconds: 0 },
        )) as Record<string, unknown>;
        if (fresh.state !== "running") {
          const updatedRow = readTasksReadOnly(this.dbPath, input.task, roots)[0] ?? row;
          return { ...this.attachLatestRunDiagnostics(fresh, updatedRow), reconciled: true };
        }
        // Defensive fallback: if state is somehow still running after settle, fall through to reconciliation below.
      } finally {
        if (holder.client) await holder.client.close();
      }
    }

    // No hosted in-process session (e.g. MCP restarted or crashed): poll & safely reconcile terminal turns.
    const holder: { client: CodexClient | null } = { client: null };
    try {
      const res = (await status(
        () => {
          if (!holder.client) holder.client = this.createClient();
          return holder.client;
        },
        this.dbPath,
        input.task,
        ctx,
        input,
      )) as Record<string, unknown>;
      const turnStatus = typeof res.turnStatus === "string" ? res.turnStatus : null;
      const lastTurn = typeof res.lastTurn === "string" ? res.lastTurn : null;
      if (turnStatus && !ACTIVE_TURN_STATUSES.has(turnStatus)) {
        const store = TaskStore.open(this.dbPath);
        try {
          const cur = store.getTask(row.repo, row.task);
          if (cur && cur.state === "running" && cur.seq === row.seq) {
            const latestRun = store.listRuns(cur.repo, cur.task).at(-1);
            const sandboxCfg = parseSandboxConfig(cur.sandbox_config);
            const rev = computeRevision(cur.worktree, cur.base_sha, sandboxCfg.extraWritablePaths);
            const revHash = rev.ok ? rev.revision : null;

            // P0-1: Only promote to review/ready when we can prove `lastTurn` actually belongs to `latestRun`!
            const runTurnMatches = Boolean(latestRun?.turn_id && lastTurn && latestRun.turn_id === lastTurn);
            if (!runTurnMatches) {
              const neverStarted = !latestRun?.turn_id && (!lastTurn || lastTurn === cur.last_turn);
              const rollbackFixes =
                neverStarted && latestRun?.action === "fix" && cur.fixes > 0 ? cur.fixes - 1 : cur.fixes;
              const diagSummary = neverStarted
                ? "上次派发在 turn/start 完成前异常中断（未在 Codex 启动新轮次），已安全收敛为 paused 并恢复状态。"
                : `检测到上次运行记录（turn_id=${latestRun?.turn_id ?? "null"}）与 Codex 最新轮次（${lastTurn ?? "null"}）不一致，已保守收敛为 unverified/paused 供人工核查。`;
              store.finishRun({
                repo: cur.repo,
                task: cur.task,
                seq: cur.seq,
                status: "unverified",
                turnId: latestRun?.turn_id ?? null,
                summary: diagSummary,
                taskPatch: {
                  state: "paused",
                  writer: null,
                  fixes: rollbackFixes,
                  revision: revHash,
                },
              });
              return {
                ...res,
                state: "paused",
                writer: null,
                fixes: rollbackFixes,
                revision: revHash,
                currentRevision: revHash,
                revisionChanged: false,
                reconciled: true,
                lastRunStatus: "unverified",
                lastRunAction: latestRun?.action ?? null,
                lastRunSummary: diagSummary,
                nextAction: neverStarted
                  ? `上次派发未真正启动已收敛为 paused（seq=${cur.seq}）；请用 expectedSeq=${cur.seq} 调用 task_pause 清理 unverified 记录后重新派发。`
                  : `检测到轮次不匹配（Codex 最新为 ${lastTurn ?? "无"}）；请核对轮次内容后用 expectedSeq=${cur.seq} 调用 task_pause 清理再续派。`,
              };
            }

            const isAnalyze = latestRun?.action === "analyze";
            const runStatus =
              turnStatus === "completed" ? "completed" : turnStatus === "interrupted" ? "interrupted" : "failed";
            const nextState: TaskState =
              turnStatus === "completed" ? (isAnalyze ? "ready" : "review") : "paused";
            const summaryText =
              (res.lastTurnSummary as { agentSummary?: string } | undefined)?.agentSummary ||
              `自动收敛已结束轮次（${turnStatus}）`;
            store.finishRun({
              repo: cur.repo,
              task: cur.task,
              seq: cur.seq,
              status: runStatus,
              turnId: lastTurn,
              summary: summaryText.slice(0, 2000),
              taskPatch: {
                state: nextState,
                writer: null,
                ...(lastTurn ? { last_turn: lastTurn } : {}),
                revision: revHash,
                ...(nextState === "review" ? { review_kind: "pending" as ReviewKind } : {}),
              },
            });
            const nextAction =
              nextState === "review"
                ? `轮次已完成并自动收敛为 review（seq=${cur.seq}）；可审查真实 git diff 后提交 task_review。`
                : nextState === "ready"
                  ? `只读分析已完成并自动收敛为 ready（seq=${cur.seq}）；可继续派发 task_run。`
                  : `轮次已停止（${turnStatus}）并自动收敛为 paused（seq=${cur.seq}）；可直接用 expectedSeq=${cur.seq} 调用 task_run(action="resume") 续派。`;
            return {
              ...res,
              state: nextState,
              writer: null,
              revision: revHash,
              currentRevision: revHash,
              revisionChanged: false,
              changedSinceCheckpoint: false,
              reconciled: true,
              ...(runStatus !== "completed"
                ? { lastRunStatus: runStatus, lastRunAction: latestRun?.action ?? null, lastRunSummary: summaryText.slice(0, 2000) }
                : {}),
              nextAction,
            };
          }
        } finally {
          store.close();
        }
      }
      return res;
    } finally {
      if (holder.client) await holder.client.close();
    }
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
    idleTimeoutSeconds?: number;
    maxTurnDurationSeconds?: number;
    sandboxConfig: TaskSandboxConfig;
    previousState: TaskState;
    previousFixes: number;
    previousReviewKind: ReviewKind;
    pendingIssues?: ReviewIssue[];
    pendingEvidence?: string;
  }): Promise<{ result: Record<string, unknown>; handedOff: boolean }> {
    const {
      store,
      client,
      task,
      seq,
      action,
      promptText,
      explicitProjectId,
      effort,
      waitSeconds,
      idleTimeoutSeconds,
      maxTurnDurationSeconds,
      sandboxConfig,
      previousState,
      previousFixes,
      previousReviewKind,
      pendingIssues,
      pendingEvidence,
    } = params;
    const sandboxMode = action === "analyze" ? "read-only" : "workspace-write";
    const sandboxPolicy = buildTurnSandboxPolicy(action, task.worktree, sandboxConfig);
    const sandbox: SandboxCapabilities = describeSandboxCapabilities(task.worktree, sandboxConfig, sandboxMode);
    const codexCwd = sandboxConfig.workspaceRoot ?? task.worktree;
    const overrideEffort = normalizeEffortOverride(effort);
    const idleTimeoutMs =
      idleTimeoutSeconds !== undefined
        ? Math.min(Math.max(idleTimeoutSeconds, 30), 1800) * 1000
        : this.defaultIdleTimeoutMs;
    const maxTurnDurationMs =
      maxTurnDurationSeconds !== undefined
        ? Math.min(Math.max(maxTurnDurationSeconds, 60), 7200) * 1000
        : this.defaultMaxTurnDurationMs;
    const commandIdleTimeoutMs = Math.min(
      maxTurnDurationMs,
      this.defaultCommandIdleTimeoutMs ??
        Math.max(idleTimeoutMs * 2, DEFAULT_COMMAND_IDLE_TIMEOUT_SECONDS * 1000),
    );
    let threadId = task.thread_id;
    let projectId = task.project_id;
    let threadEffort: string | null = null;

    const rollbackBeforeTurnStart = (err: unknown) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      const storedSummary =
        action === "fix" && pendingIssues?.length
          ? `${PENDING_REJECT_PREFIX}${JSON.stringify({ issues: pendingIssues, evidence: pendingEvidence ?? null, error: errMsg })}`
          : errMsg;
      store.finishRun({
        repo: task.repo,
        task: task.task,
        seq,
        status: "failed",
        summary: storedSummary,
        taskPatch: {
          state: previousState,
          writer: null,
          fixes: previousFixes,
          review_kind: previousReviewKind,
        },
      });
    };

    if (!threadId) {
      let resolved;
      try {
        resolved = await this.resolveProjectId(
          client,
          store,
          task.repo,
          task.worktree,
          explicitProjectId,
          projectId,
        );
      } catch (err) {
        rollbackBeforeTurnStart(err);
        throw err;
      }
      if (!resolved.ok) {
        const done = store.finishRun({
          repo: task.repo,
          task: task.task,
          seq,
          status: "blocked",
          summary: resolved.reason,
          taskPatch: { state: previousState, writer: null, fixes: previousFixes, review_kind: previousReviewKind },
        });
        return {
          handedOff: false,
          result: {
            status: "project_ambiguous",
            task: task.task,
            seq: done.task.seq,
            state: done.task.state,
            sandbox,
            reason: resolved.reason,
            candidates: resolved.candidates,
          },
        };
      }
      projectId = resolved.projectId;
      try {
        const started = await client.threadStart({
          cwd: codexCwd,
          ...(projectId ? { projectId } : {}),
          threadSource: "user",
          ephemeral: false,
          sandbox: sandboxMode,
          approvalPolicy: "never",
        });
        verifyThreadMatches(started.thread, started.thread.id, projectId, task.worktree, codexCwd);
        threadId = started.thread.id;
        threadEffort = started.reasoningEffort ?? started.thread.reasoningEffort ?? null;
      } catch (err) {
        rollbackBeforeTurnStart(err);
        throw err;
      }
      store.recordRunProgress(task.repo, task.task, seq, "pending", null, {
        thread_id: threadId,
        project_id: projectId,
      });
      await client.threadSetName({ threadId, name: `[${task.task}] ${task.title}` }).catch(() => {});
    } else {
      try {
        const resumed = await client.threadResume({
          threadId,
          cwd: codexCwd,
          sandbox: sandboxMode,
          approvalPolicy: "never",
        });
        verifyThreadMatches(resumed.thread, threadId, projectId, task.worktree, codexCwd);
        threadEffort = resumed.reasoningEffort ?? resumed.thread.reasoningEffort ?? null;
      } catch (err) {
        if (isActiveWriterError(err)) {
          const reason = "原 Codex 线程仍被桌面端占用（already has an active writer），未创建新线程、未派发轮次。Codex 桌面端会缓存点开过的会话写锁，仅切换会话通常不会释放：若需原地写回，请彻底退出（⌘Q）Codex 桌面端后重试（重开后不点开本会话即可）；或直接在桌面端粘贴修改项完成修复，再由 agy 只读复审。";
          const storedSummary =
            action === "fix" && pendingIssues?.length
              ? `${PENDING_REJECT_PREFIX}${JSON.stringify({ issues: pendingIssues, evidence: pendingEvidence ?? null })}`
              : reason;
          const done = store.finishRun({
            repo: task.repo,
            task: task.task,
            seq,
            status: "blocked",
            summary: storedSummary,
            taskPatch: {
              state: previousState,
              writer: null,
              fixes: previousFixes,
              review_kind: previousReviewKind,
            },
          });
          const nextAction =
            action === "fix"
              ? `未消耗返工次数（fixes 保持 ${done.task.fixes}，状态保持 ${done.task.state}，已保留待修复 issues）。彻底退出（⌘Q）Codex 桌面端后，用 expectedSeq=${done.task.seq} 重试 task_review(verdict="reject") 即可一键重放；或直接在桌面端修改后由 agy 只读复审。`
              : `状态已恢复为 ${done.task.state}（seq=${done.task.seq}）。彻底退出（⌘Q）Codex 桌面端后，用 expectedSeq=${done.task.seq} 重试 task_run；或在桌面端直接执行后由 agy 只读复审。`;
          return {
            handedOff: false,
            result: {
              status: "active_writer_conflict",
              task: task.task,
              threadId,
              seq: done.task.seq,
              state: done.task.state,
              fixes: done.task.fixes,
              sandbox,
              reason,
              nextAction,
              ...(action === "fix" && pendingIssues?.length ? { pendingIssues } : {}),
            },
          };
        }
        rollbackBeforeTurnStart(err);
        throw err;
      }
    }

    const effectiveEffort = overrideEffort ?? threadEffort;
    let blockedReason: string | null = null;
    let watchdogReason: string | null = null;
    let targetTurnId: string | null = null;
    const startedAtMs = Date.now();
    let lastActivityAtMs = startedAtMs;
    let activityCount = 0;
    let latestActivity = "turn starting";
    let currentCommand: string | null = null;
    const earlyCompleted = new Map<string, CodexTurn>();
    let signalResolved = false;
    type TurnSignalEvent = {
      turn?: CodexTurn;
      exitError?: string;
      forcedStop?: { confirmedStopped: boolean; reason: string };
    };
    const signal: { resolve: (ev: TurnSignalEvent) => void } = { resolve: () => {} };
    const turnSignal = new Promise<TurnSignalEvent>((resolve) => {
      signal.resolve = (ev) => {
        if (signalResolved) return;
        signalResolved = true;
        resolve(ev);
      };
    });

    const offNotif = client.onNotification((method, notifParams) => {
      if (method === "$codebaton/clientExited") {
        const msg =
          notifParams && typeof notifParams === "object" && "message" in notifParams
            ? String((notifParams as { message?: unknown }).message ?? "codex app-server exited unexpectedly")
            : "codex app-server exited unexpectedly";
        signal.resolve({ exitError: msg });
        return;
      }
      if (method === "turn/completed" && notifParams && typeof notifParams === "object") {
        const p = notifParams as { threadId?: string; turn?: CodexTurn };
        if (p.threadId !== threadId || !p.turn?.id) return;
        lastActivityAtMs = Date.now();
        activityCount++;
        latestActivity = `turn completed (${p.turn.status ?? "unknown"})`;
        if (targetTurnId && p.turn.id === targetTurnId) {
          signal.resolve({ turn: p.turn });
        } else {
          earlyCompleted.set(p.turn.id, p.turn);
        }
        return;
      }
      const progress = describeProgressNotification(method, notifParams, threadId!, currentCommand);
      if (progress) {
        lastActivityAtMs = Date.now();
        activityCount++;
        latestActivity = progress.label;
        if (progress.command !== undefined) currentCommand = progress.command;
      }
    });
    const offReq = attachFailClosedServerRequestHandler(client, (reason) => {
      if (!blockedReason) blockedReason = reason;
    });

    client.markTurnActive(1);
    let startedTurn;
    try {
      startedTurn = await client.turnStart({
        threadId,
        cwd: codexCwd,
        input: [{ type: "text", text: promptText }],
        ...(overrideEffort ? { effort: overrideEffort } : {}),
        approvalPolicy: "never",
        sandboxPolicy,
      });
    } catch (err) {
      client.markTurnActive(-1);
      offNotif();
      offReq();
      store.finishRun({
        repo: task.repo,
        task: task.task,
        seq,
        status: "unverified",
        summary: err instanceof Error ? err.message : String(err),
        taskPatch: { state: "paused", writer: null },
      });
      throw err;
    }

    targetTurnId = startedTurn.turn.id;
    lastActivityAtMs = Date.now();
    latestActivity = "turn started";
    store.recordRunProgress(task.repo, task.task, seq, "running", targetTurnId);

    if (earlyCompleted.has(targetTurnId)) {
      signal.resolve({ turn: earlyCompleted.get(targetTurnId)! });
    }

    const key = this.taskKey(task.repo, task.task);
    let settled = false;
    let cleanedUp = false;
    let watchdogTimer: NodeJS.Timeout | null = null;
    const activeThreadId = threadId;
    const activeTurnId = targetTurnId;

    const getEffectiveIdleTimeoutMs = () => (currentCommand !== null ? commandIdleTimeoutMs : idleTimeoutMs);

    const getActivitySnapshot = (): TurnActivitySnapshot => {
      const now = Date.now();
      return {
        startedAt: new Date(startedAtMs).toISOString(),
        lastActivityAt: new Date(lastActivityAtMs).toISOString(),
        elapsedSeconds: Math.round((now - startedAtMs) / 100) / 10,
        idleSeconds: Math.round((now - lastActivityAtMs) / 100) / 10,
        idleTimeoutSeconds: Math.round(idleTimeoutMs / 1000),
        effectiveIdleTimeoutSeconds: Math.round(getEffectiveIdleTimeoutMs() / 1000),
        maxTurnDurationSeconds: Math.round(maxTurnDurationMs / 1000),
        activityCount,
        currentCommand,
        latestActivity,
      };
    };

    const cleanupClient = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      client.markTurnActive(-1);
      offNotif();
      offReq();
      await client.threadUnsubscribe({ threadId: activeThreadId }).catch(() => {});
      if (this.activeTurns.get(key) === session) {
        this.activeTurns.delete(key);
      }
      await client.close().catch(() => {});
    };

    const donePromise: Promise<Record<string, unknown>> = turnSignal.then(async (ev) => {
      try {
        if (ev.forcedStop) {
          const rev = computeRevision(task.worktree, task.base_sha, sandboxConfig.extraWritablePaths);
          const revHash = rev.ok ? rev.revision : null;
          const runStatus = watchdogReason ? "interrupted" : "unverified";
          const bgStore = TaskStore.open(this.dbPath);
          let done;
          try {
            done = bgStore.finishRun({
              repo: task.repo,
              task: task.task,
              seq,
              status: runStatus,
              turnId: activeTurnId,
              summary: ev.forcedStop.reason,
              taskPatch: { state: "paused", writer: null, last_turn: activeTurnId, revision: revHash },
            });
          } finally {
            bgStore.close();
          }
          return {
            status: runStatus,
            appliedToTask: done.appliedToTask,
            task: task.task,
            worktree: task.worktree,
            threadId: activeThreadId,
            threadUrl: `codex://threads/${activeThreadId}`,
            projectId,
            threadEffort,
            effectiveEffort,
            turnId: activeTurnId,
            turnStatus: "interrupted",
            seq: done.task.seq,
            state: done.task.state,
            fixes: done.task.fixes,
            revision: revHash,
            sandbox,
            watchdogReason: watchdogReason ?? undefined,
            reason: ev.forcedStop.reason,
            nextAction: `后台轮次已强制收敛为 paused（seq=${done.task.seq}）；请调用 task_status(task="${task.task}", includeSummary=true) 核查原因后再决定续派。`,
          };
        }

        if (ev.exitError && !ev.turn) {
          const rev = computeRevision(task.worktree, task.base_sha, sandboxConfig.extraWritablePaths);
          const revHash = rev.ok ? rev.revision : null;
          const bgStore = TaskStore.open(this.dbPath);
          let done;
          try {
            done = bgStore.finishRun({
              repo: task.repo,
              task: task.task,
              seq,
              status: "unverified",
              turnId: activeTurnId,
              summary: ev.exitError,
              taskPatch: { state: "paused", writer: null, last_turn: activeTurnId, revision: revHash },
            });
          } finally {
            bgStore.close();
          }
          return {
            status: "unverified",
            appliedToTask: done.appliedToTask,
            task: task.task,
            worktree: task.worktree,
            threadId: activeThreadId,
            threadUrl: `codex://threads/${activeThreadId}`,
            projectId,
            threadEffort,
            effectiveEffort,
            turnId: activeTurnId,
            turnStatus: "unknown",
            seq: done.task.seq,
            state: done.task.state,
            fixes: done.task.fixes,
            revision: revHash,
            sandbox,
            reason: ev.exitError,
            nextAction: `Codex 进程异常退出；请调用 task_status(task="${task.task}", includeSummary=true) 核查结果，或用 expectedSeq=${done.task.seq} 调用 task_run(action="resume") 续派。`,
          };
        }

        const finalTurn = ev.turn!;
        let summary = extractTurnText(finalTurn, "agentMessage");
        if (!summary) {
          const page = await client.threadTurnsList({
            threadId: activeThreadId,
            sortDirection: "desc",
            limit: 1,
            itemsView: "full",
          }).catch(() => null);
          const latest = (page?.data ?? page?.turns)?.[0];
          if (latest?.id === finalTurn.id) {
            summary = extractTurnText(latest, "agentMessage");
          }
        }

        const rev = computeRevision(task.worktree, task.base_sha, sandboxConfig.extraWritablePaths);
        const revHash = rev.ok ? rev.revision : null;

        let runStatus: "completed" | "failed" | "interrupted" | "blocked";
        let nextState: "ready" | "review" | "paused";
        if (blockedReason) {
          runStatus = "blocked";
          nextState = "paused";
        } else if (watchdogReason) {
          runStatus = "interrupted";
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

        const bgStore = TaskStore.open(this.dbPath);
        let done;
        try {
          done = bgStore.finishRun({
            repo: task.repo,
            task: task.task,
            seq,
            status: runStatus,
            turnId: finalTurn.id,
            summary:
              blockedReason ??
              watchdogReason ??
              (truncatePreservingTail(summary, 6000, 2000) || finalTurn.error?.message || finalTurn.status || null),
            taskPatch: {
              state: nextState,
              writer: null,
              last_turn: finalTurn.id,
              revision: revHash,
              ...(nextState === "review" ? { review_kind: "pending" as ReviewKind } : {}),
            },
          });
        } finally {
          bgStore.close();
        }

        return {
          status: runStatus,
          appliedToTask: done.appliedToTask,
          task: task.task,
          worktree: task.worktree,
          threadId: activeThreadId,
          threadUrl: `codex://threads/${activeThreadId}`,
          projectId,
          threadEffort,
          effectiveEffort,
          turnId: finalTurn.id,
          turnStatus: finalTurn.status ?? "unknown",
          seq: done.task.seq,
          state: done.task.state,
          fixes: done.task.fixes,
          revision: revHash,
          revisionError: rev.ok ? undefined : rev.reason,
          sandbox,
          blockedReason: blockedReason ?? undefined,
          watchdogReason: watchdogReason ?? undefined,
          summary: truncatePreservingTail(summary, 6000, 2000),
        };
      } catch (bgErr) {
        // P0-3: Never allow an unhandled rejection from background finalization to crash the MCP server!
        const errMsg = bgErr instanceof Error ? bgErr.message : String(bgErr);
        try {
          const fallbackStore = TaskStore.open(this.dbPath);
          try {
            fallbackStore.finishRun({
              repo: task.repo,
              task: task.task,
              seq,
              status: "unverified",
              turnId: activeTurnId,
              summary: `后台轮次收尾异常：${errMsg}`,
              taskPatch: { state: "paused", writer: null, last_turn: activeTurnId },
            });
          } finally {
            fallbackStore.close();
          }
        } catch {
          // Best-effort DB fallback failed; still return structured error without crashing host process.
        }
        return {
          status: "unverified",
          task: task.task,
          worktree: task.worktree,
          threadId: activeThreadId,
          turnId: activeTurnId,
          seq,
          state: "paused",
          sandbox,
          reason: `后台轮次收尾异常：${errMsg}`,
          nextAction: `后台落盘出现异常，请调用 task_status(task="${task.task}", includeSummary=true) 核查并必要时调用 task_pause 清理。`,
        };
      } finally {
        settled = true;
        await cleanupClient();
      }
    });
    // Defensive safety net against any derived promise unhandled rejection.
    donePromise.catch(() => {});

    const session: ActiveTurnSession = {
      client,
      threadId: activeThreadId,
      turnId: activeTurnId,
      seq,
      action,
      threadEffort,
      effectiveEffort,
      done: donePromise,
      isSettled: () => settled,
      getActivitySnapshot,
      interrupt: async () => {
        if (settled) {
          return { confirmedStopped: true, latestTurnId: activeTurnId };
        }
        let confirmedStopped = false;
        let latestTurnId: string | null = activeTurnId;
        let interruptErrMsg: string | null = null;
        try {
          await client.turnInterrupt({ threadId: activeThreadId, turnId: activeTurnId });
        } catch (err) {
          if (!isTurnAlreadyStoppedError(err)) {
            interruptErrMsg = err instanceof Error ? err.message : String(err);
          }
        }
        if (!interruptErrMsg) {
          const deadline = Date.now() + this.interruptTimeoutMs;
          while (!settled && Date.now() < deadline) {
            const check = await client.threadTurnsList({
              threadId: activeThreadId,
              sortDirection: "desc",
              limit: 1,
            }).catch(() => null);
            const cur = (check?.data ?? check?.turns)?.[0];
            if (cur?.id) latestTurnId = cur.id;
            if (!cur?.status || !ACTIVE_TURN_STATUSES.has(cur.status)) {
              confirmedStopped = true;
              signal.resolve({ turn: cur ?? { id: activeTurnId, status: "interrupted" } });
              await donePromise;
              break;
            }
            await sleep(Math.min(this.pollIntervalMs, 250));
          }
        }
        if (settled) {
          confirmedStopped = true;
        } else {
          // P0-2: Always resolve turnSignal & run finishRun on timeout or interrupt RPC error so DB never sticks in running!
          const reason =
            watchdogReason
              ? (interruptErrMsg ? `${watchdogReason}（turn/interrupt 异常：${interruptErrMsg}）` : `${watchdogReason}（等待停止确认超时，已强制收敛并释放连接）`)
              : (interruptErrMsg ? `中断请求失败（${interruptErrMsg}），已强制收敛并释放连接。` : "中断等待超时（未在限期内确认停止），已强制收敛并释放连接。");
          signal.resolve({ forcedStop: { confirmedStopped: false, reason } });
          await donePromise;
        }
        return { confirmedStopped, latestTurnId };
      },
    };
    this.activeTurns.set(key, session);

    // Background activity/idle watchdog: resets on every Codex progress event; extends threshold while a silent command runs.
    const watchdogTickMs = Math.min(5000, Math.max(40, Math.floor(Math.min(idleTimeoutMs, maxTurnDurationMs) / 4)));
    let watchdogTriggered = false;
    watchdogTimer = setInterval(() => {
      if (settled || watchdogTriggered) return;
      const now = Date.now();
      const idleMs = now - lastActivityAtMs;
      const elapsedMs = now - startedAtMs;
      const currentIdleLimit = getEffectiveIdleTimeoutMs();
      if (idleMs >= currentIdleLimit) {
        watchdogTriggered = true;
        const cmdNote = currentCommand ? `（运行中命令：${currentCommand}）` : "";
        watchdogReason = `连续 ${Math.round(idleMs / 1000)}s 无任何进度事件（空闲超时阈值 ${Math.round(currentIdleLimit / 1000)}s，最后活动：${latestActivity}${cmdNote}），看门狗已自动中断卡死轮次。`;
        void session.interrupt().catch(() => {});
      } else if (elapsedMs >= maxTurnDurationMs) {
        watchdogTriggered = true;
        watchdogReason = `单轮总耗时已达 ${Math.round(elapsedMs / 1000)}s（超过安全上限 ${Math.round(maxTurnDurationMs / 1000)}s），看门狗已自动中断以防无限运行。`;
        void session.interrupt().catch(() => {});
      }
    }, watchdogTickMs);
    watchdogTimer.unref();

    const effectiveWait = Math.min(Math.max(0, waitSeconds), MAX_DISPATCH_WAIT_SECONDS);
    if (effectiveWait <= 0 && !settled) {
      return {
        handedOff: true,
        result: {
          status: "running",
          task: task.task,
          threadId: activeThreadId,
          threadUrl: `codex://threads/${activeThreadId}`,
          projectId,
          threadEffort,
          effectiveEffort,
          turnId: activeTurnId,
          seq,
          state: "running",
          fixes: task.fixes,
          sandbox,
          ...getActivitySnapshot(),
          nextAction: `后台 Codex 轮次已启动并托管执行（持续有进度会自动续期）；请调用 task_status(task="${task.task}", waitSeconds=60, includeSummary=true) 等待完成并自动收敛状态，或调用 task_pause(task="${task.task}", expectedSeq=${seq}) 中断。`,
        },
      };
    }

    const ac = new AbortController();
    const raced = await Promise.race([
      donePromise.then((res) => ({ kind: "done" as const, res })),
      sleep(effectiveWait * 1000, "timeout", { signal: ac.signal })
        .then(() => ({ kind: "timeout" as const }))
        .catch(() => ({ kind: "aborted" as const })),
    ]);
    ac.abort();

    if (raced.kind === "done") {
      return { handedOff: true, result: raced.res };
    }

    return {
      handedOff: true,
      result: {
        status: "running_timeout",
        task: task.task,
        threadId: activeThreadId,
        threadUrl: `codex://threads/${activeThreadId}`,
        projectId,
        threadEffort,
        effectiveEffort,
        turnId: activeTurnId,
        seq,
        state: "running",
        fixes: task.fixes,
        waitSeconds: effectiveWait,
        sandbox,
        ...getActivitySnapshot(),
        reason: `分段等待 ${effectiveWait}s 到期，后台 Codex 轮次仍在继续执行（未被中断；看门狗仅在连续无进度超过空闲阈值时才中断）。`,
        nextAction: `请调用 task_status(task="${task.task}", waitSeconds=60, includeSummary=true) 继续等待并在完成后自动收敛状态；如需主动终止再调用 task_pause(task="${task.task}", expectedSeq=${seq})，禁止盲目重派或为赶超时而降档 effort。`,
      },
    };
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

      const resolvedSandbox = resolveTaskSandboxConfig(input, existing?.sandbox_config, ws.worktree, worktree, this.dbPath);
      const sandboxCfg = resolvedSandbox.config;
      const expectedThreadCwd = sandboxCfg.workspaceRoot ?? ws.worktree;

      // Single-agent Gemini takeover: never spawns Codex App Server.
      if (input.action === "takeover") {
        const rev = computeRevision(ws.worktree, existing?.base_sha ?? ws.headSha, sandboxCfg.extraWritablePaths);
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
            sandbox_config: resolvedSandbox.serialized,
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
            sandbox: describeSandboxCapabilities(ws.worktree, sandboxCfg),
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
            ...(resolvedSandbox.serialized !== null ? { sandbox_config: resolvedSandbox.serialized } : {}),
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
          sandbox: describeSandboxCapabilities(ws.worktree, sandboxCfg),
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
        const rev = computeRevision(ws.worktree, existing?.base_sha ?? ws.headSha, sandboxCfg.extraWritablePaths);
        if (!rev.ok) throw Error(rev.reason);

        const client = this.createClient();
        let threadId: string;
        let projectId: string | null;
        let latestTurnId: string | null;
        let threadName: string | null;
        let threadEffort: string | null;
        try {
          const { thread } = await client.threadRead({ threadId: input.bindThreadId, includeTurns: false });
          if (thread.archived) throw Error("目标 Codex 线程已归档，请先取消归档或选择活跃线程。");
          verifyThreadMatches(thread, input.bindThreadId, input.projectId ?? existing?.project_id ?? null, ws.worktree, expectedThreadCwd);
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
          threadEffort = thread.reasoningEffort ?? null;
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
            sandbox_config: resolvedSandbox.serialized,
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
            ...(resolvedSandbox.serialized !== null ? { sandbox_config: resolvedSandbox.serialized } : {}),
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
          threadEffort,
          effectiveEffort: threadEffort,
          turnId: latestTurnId,
          seq: done.task.seq,
          state: done.task.state,
          revision: done.task.revision,
          reviewKind: done.task.review_kind,
          sandbox: describeSandboxCapabilities(ws.worktree, sandboxCfg),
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
          const nextAction =
            latestRun.status === "running"
              ? `请先调用 task_status(task="${existing.task}", waitSeconds=60, includeSummary=true) 等待该轮次完成并自动收敛，或调用 task_pause(task="${existing.task}", expectedSeq=${existing.seq}) 主动中断。`
              : `检测到未收敛的 ${latestRun.action} 记录（seq=${latestRun.seq}, status=${latestRun.status}）；请先调用 task_status(task="${existing.task}") 核查，或调用 task_pause(task="${existing.task}", expectedSeq=${existing.seq}) 清理后再续派。`;
          return {
            status: "needs_inspection",
            task: existing.task,
            seq: existing.seq,
            state: existing.state,
            pendingRun: latestRun,
            reason: "上一次派发尚未确认结束，禁止自动重派或新建线程。请先使用 task_status 核查或 task_pause 中断。",
            nextAction,
          };
        }
      }

      const client = this.createClient();
      let handedOff = false;
      try {
        // Explicit existing-thread binding on first creation.
        let boundThreadId: string | null = existing?.thread_id ?? null;
        let boundProjectId: string | null = existing?.project_id ?? null;
        let boundLastTurn: string | null = existing?.last_turn ?? null;

        if (!existing && input.bindThreadId) {
          const { thread } = await client.threadRead({ threadId: input.bindThreadId, includeTurns: false });
          verifyThreadMatches(thread, input.bindThreadId, input.projectId ?? null, ws.worktree, expectedThreadCwd);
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
          verifyThreadMatches(thread, existing.thread_id, existing.project_id, existing.worktree, expectedThreadCwd);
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
              nextAction: `请调用 task_status(task="${existing.task}", waitSeconds=60, includeSummary=true) 等待结束，或调用 task_pause(task="${existing.task}", expectedSeq=${existing.seq}) 中断。`,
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
                nextAction: `请核对 newTurns 中新增的人工约束后，携带 expectedSeq=${existing.seq} 与 ackTurnId="${latest.id}" 重新调用 task_run。`,
              };
            }
          }
        }

        const brief = serializeBrief(input, existing?.brief);
        let taskRecord = existing;
        if (!taskRecord) {
          const rev = computeRevision(ws.worktree, ws.headSha, sandboxCfg.extraWritablePaths);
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
            sandbox_config: resolvedSandbox.serialized,
          });
        }

        const previousState: TaskState = taskRecord.state;
        const previousFixes = taskRecord.fixes;
        const previousReviewKind: ReviewKind = taskRecord.review_kind;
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
            ...(resolvedSandbox.serialized !== null ? { sandbox_config: resolvedSandbox.serialized } : {}),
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
        const outcome = await this.executeCodexTurn({
          store,
          client,
          task: reserved.task,
          seq: reserved.seq,
          requestId,
          action: input.action,
          promptText,
          explicitProjectId: input.projectId,
          effort: input.effort,
          waitSeconds: input.waitSeconds ?? MAX_DISPATCH_WAIT_SECONDS,
          idleTimeoutSeconds: input.idleTimeoutSeconds,
          maxTurnDurationSeconds: input.maxTurnDurationSeconds,
          sandboxConfig: sandboxCfg,
          previousState,
          previousFixes,
          previousReviewKind,
        });
        handedOff = outcome.handedOff;
        return outcome.result;
      } finally {
        if (!handedOff) await client.close();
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
      if (existing.state === "closed") {
        throw Error(`任务 ${existing.task} 已关闭，不能再次暂停。`);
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

      try {
        const key = this.taskKey(existing.repo, existing.task);
        const activeSession = this.activeTurns.get(key);
        if (activeSession) {
          interruptedTurnId = input.turnId ?? activeSession.turnId;
          const stopped = await activeSession.interrupt();
          confirmedStopped = stopped.confirmedStopped;
          if (stopped.latestTurnId) latestTurnId = stopped.latestTurnId;
        } else if (existing.thread_id) {
          const client = this.createClient();
          try {
            const page = await client.threadTurnsList({
              threadId: existing.thread_id,
              sortDirection: "desc",
              limit: 1,
            });
            const latest = (page.data ?? page.turns)?.[0];
            if (latest?.id) latestTurnId = latest.id;
            const latestIsActive = Boolean(latest?.status && ACTIVE_TURN_STATUSES.has(latest.status));

            if (!latestIsActive) {
              // Target thread has no active turn (already completed/interrupted): idempotent success, skip turn/interrupt!
              confirmedStopped = true;
              if (input.turnId && latest?.id === input.turnId) {
                interruptedTurnId = input.turnId;
              }
            } else {
              const targetTurn = input.turnId ?? latest!.id;
              interruptedTurnId = targetTurn;
              try {
                await client.turnInterrupt({ threadId: existing.thread_id, turnId: targetTurn });
              } catch (err) {
                if (!isTurnAlreadyStoppedError(err)) {
                  throw err;
                }
              }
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
            }
            await client.threadUnsubscribe({ threadId: existing.thread_id }).catch(() => {});
          } finally {
            await client.close();
          }
        }
      } catch (err) {
        store.finishRun({
          repo: existing.repo,
          task: existing.task,
          seq: reserved.seq,
          status: "unverified",
          turnId: interruptedTurnId ?? latestTurnId,
          summary: err instanceof Error ? err.message : String(err),
          taskPatch: {
            state: "paused",
            writer: null,
            ...(latestTurnId ? { last_turn: latestTurnId } : {}),
          },
        });
        throw err;
      }

      const sandboxCfg = parseSandboxConfig(existing.sandbox_config);
      const rev = computeRevision(existing.worktree, existing.base_sha, sandboxCfg.extraWritablePaths);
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
          ...(rev.ok ? { revision: rev.revision } : {}),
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
        nextAction: confirmedStopped
          ? `任务已安全暂停（seq=${done.task.seq}）；可用 expectedSeq=${done.task.seq} 调用 task_run(action="resume") 续派，或调用 task_run(action="takeover") 切单端模式。`
          : `中断状态待核实；请调用 task_status(task="${done.task.task}") 确认线程已停止。`,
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

      const requestId = input.requestId?.trim() || randomUUID();
      const dupRun = store.listRuns(existing.repo, existing.task).find((r) => r.request_id === requestId);
      if (dupRun) {
        return { status: "duplicate", task: existing.task, seq: existing.seq, state: existing.state };
      }
      if (existing.state === "closed") {
        throw Error(`任务 ${existing.task} 已关闭，禁止再次提交 Review 结论。`);
      }
      if (existing.seq !== input.expectedSeq) {
        throw Error(`任务序号已变化（期望 ${input.expectedSeq}，当前 ${existing.seq}，状态 ${existing.state}），请先刷新状态。`);
      }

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
      const sandboxCfg = parseSandboxConfig(existing.sandbox_config);
      const rev = computeRevision(existing.worktree, existing.base_sha, sandboxCfg.extraWritablePaths);
      if (!rev.ok) {
        throw Error(`无法可靠计算当前代码版本摘要，禁止通过或退回：${rev.reason}`);
      }
      if (rev.revision !== input.revision) {
        throw Error(`工作区代码版本已变化（提交审查 ${input.revision}，当前 ${rev.revision}），旧 Review 结论已失效，请重新取差异后复审。`);
      }

      let latestTurnId = existing.last_turn;
      let acceptedNewDesktopTurn = false;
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
          // P1-2: Allow agy read-only re-review after user completed a new turn in Codex Desktop!
          if (existing.last_turn && latest.id !== existing.last_turn && input.turnId === latest.id && existing.writer !== "gemini") {
            acceptedNewDesktopTurn = true;
          }
          latestTurnId = latest.id;
        } finally {
          await client.close();
        }
      }

      if (!acceptedNewDesktopTurn && existing.revision && existing.revision !== rev.revision) {
        throw Error(`工作区代码已偏离已记录检查点（记录 ${existing.revision}，当前 ${rev.revision}），请先更新检查点再复审。`);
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
      const priorRuns = store.listRuns(existing.repo, existing.task);
      const savedPending = !input.issues?.length ? extractPendingRejectFromRuns(priorRuns) : null;
      const effectiveIssues = input.issues?.length ? input.issues : savedPending?.issues;
      const effectiveEvidence = input.evidence ?? savedPending?.evidence;

      if (!effectiveIssues?.length) {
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
          patch: { fixes: nextFixes, review_kind: "pending", evidence: effectiveEvidence ?? existing.evidence },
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

      // Allow optional sandbox expansion on reject (e.g. tasks created via action=bind).
      const rejectSandboxResolved = resolveTaskSandboxConfig(input, existing.sandbox_config, existing.worktree, worktree, this.dbPath);
      const rejectSandboxCfg = rejectSandboxResolved.config;

      const previousState = existing.state;
      const previousFixes = existing.fixes;
      const previousReviewKind = existing.review_kind;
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
          ...(acceptedNewDesktopTurn && latestTurnId ? { last_turn: latestTurnId, revision: rev.revision } : {}),
          ...(effectiveEvidence ? { evidence: effectiveEvidence } : {}),
          ...(rejectSandboxResolved.serialized !== null ? { sandbox_config: rejectSandboxResolved.serialized } : {}),
        },
      });
      if (reserved.duplicate) {
        return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, state: reserved.task.state };
      }

      const client = this.createClient();
      let handedOff = false;
      try {
        const outcome = await this.executeCodexTurn({
          store,
          client,
          task: reserved.task,
          seq: reserved.seq,
          requestId,
          action: "fix",
          promptText: buildFixPrompt(existing.task, effectiveIssues, effectiveEvidence),
          effort: input.effort,
          waitSeconds: input.waitSeconds ?? MAX_DISPATCH_WAIT_SECONDS,
          idleTimeoutSeconds: input.idleTimeoutSeconds,
          maxTurnDurationSeconds: input.maxTurnDurationSeconds,
          sandboxConfig: rejectSandboxCfg,
          previousState,
          previousFixes,
          previousReviewKind,
          pendingIssues: effectiveIssues,
          pendingEvidence: effectiveEvidence,
        });
        handedOff = outcome.handedOff;
        return {
          ...outcome.result,
          fixes: typeof outcome.result.fixes === "number" ? outcome.result.fixes : nextFixes,
        };
      } finally {
        if (!handedOff) await client.close();
      }
    } finally {
      store.close();
    }
  }
}

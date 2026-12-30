import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod/v4";
import {
  computePayloadFingerprint,
  describeBatonRun,
  escapeHtml as esc,
  formatRunTimestamp,
  renderSafeMarkdown,
  splitDisplayPath,
} from "../src/panel-format.js";

type ViewTab = "overview" | "changes" | "history";

interface SandboxInfo {
  mode: "read-only" | "workspace-write";
  writableRoots: string[];
  extraWritablePaths: string[];
  networkAccess: boolean;
  networkScope: "full" | "none";
}

interface PanelTaskItem {
  repo: string;
  task: string;
  title: string;
  worktree: string;
  branch: string;
  state: string;
  writer: string | null;
  seq: number;
  fixes: number;
  reviewKind: string;
  threadId: string | null;
  lastTurn: string | null;
  isLiveHosted: boolean;
  isCurrentConversation: boolean;
  isCurrentWorkspace: boolean;
  lastRunStatus: string | null;
  lastRunAction: string | null;
  lastRunSummary: string | null;
  sandbox: SandboxInfo;
}

interface TokenBreakdown {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

interface LiveTokenUsage {
  modelContextWindow: number | null;
  turn: TokenBreakdown | null;
  last: TokenBreakdown | null;
  total: TokenBreakdown | null;
}

interface PlanState {
  explanation: string | null;
  steps: Array<{ step: string; status: string }>;
}

interface LiveEventEntry {
  at: string;
  kind: string;
  text: string;
}

interface LiveTelemetry {
  turnId: string;
  action: string;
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
  plan: PlanState | null;
  tokenUsage: LiveTokenUsage | null;
  reasoningTail: string;
  agentTextTail: string;
  commandOutputTail: string;
  liveDiff: string;
  liveDiffTruncated: boolean;
  events: LiveEventEntry[];
}

interface FileDiffStat {
  path: string;
  absPath: string;
  status: string;
  added: number | null;
  deleted: number | null;
  diffPreview: string | null;
  truncated?: boolean;
  extraRoot?: string;
}

interface WorkspaceDiffSummary {
  isGit: boolean;
  branch: string;
  baseSha: string;
  headSha: string;
  files: FileDiffStat[];
  totalAdded: number;
  totalDeleted: number;
  truncatedFiles: number;
  diffError?: string;
}

interface PanelCommandEntry {
  id: string;
  command: string;
  cwd: string | null;
  status: string;
  exitCode: number | null;
  durationMs: number | null;
  outputTail: string | null;
  outputTruncated: boolean;
}

interface PanelTurnSummary {
  turnId: string;
  status: string;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
  userPrompt: string | null;
  agentSummary: string;
  reasoningSummary: string | null;
  commands: PanelCommandEntry[];
  fileChanges: Array<{ path: string; kind: string | null; diffPreview: string | null }>;
  changedFiles: string[];
  toolCalls: Array<{ id: string; name: string; status: string }>;
  failedCommandCount: number;
  error: string | null;
  tokenUsage: LiveTokenUsage | null;
}

interface BatonRun {
  seq: number;
  actor: string;
  action: string;
  status: string;
  turnId: string | null;
  summary: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  tokenUsage: LiveTokenUsage | null;
  pendingIssuesCount?: number;
}

interface PendingIssueItem {
  id?: string;
  location?: string;
  expected: string;
  actual: string;
  verify?: string;
}

interface PanelSelected {
  repo: string;
  task: string;
  title: string;
  worktree: string;
  branch: string;
  baseSha: string;
  state: string;
  writer: string | null;
  seq: number;
  fixes: number;
  maxFixes: number;
  reviewKind: string;
  threadId: string | null;
  threadUrl: string | null;
  projectId: string | null;
  threadEffort: string | null;
  effectiveEffort: string | null;
  lastTurn: string | null;
  turnStatus: string | null;
  changedSinceCheckpoint: boolean;
  needsReconcile: boolean;
  revision: string | null;
  currentRevision: string | null;
  revisionChanged: boolean;
  revisionError: string | null;
  sandbox: SandboxInfo;
  brief: Record<string, unknown> | null;
  evidence: string | null;
  pendingIssues?: PendingIssueItem[] | null;
  pendingEvidence?: string | null;
  lastRunStatus: string | null;
  lastRunAction: string | null;
  lastRunSummary: string | null;
  isLiveHosted: boolean;
  live: LiveTelemetry | null;
  plan: PlanState | null;
  tokenUsage: LiveTokenUsage | null;
  liveEvents: LiveEventEntry[];
  batonRuns: BatonRun[];
  turns: PanelTurnSummary[];
  workspaceDiff: WorkspaceDiffSummary | null;
  diffDeferred: boolean;
  codexReadError: string | null;
}

interface PanelPayload {
  empty: boolean;
  generatedAt?: string;
  hint?: string;
  tasks: PanelTaskItem[];
  selected: PanelSelected | null;
}

const toggleAuxPaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

const rootEl = document.getElementById("root")!;
const app = new App({ name: "CodeBaton", version: "0.2.0" }, {});

let payload: PanelPayload | null = null;
let lastRenderedFingerprint = "";
let deferredPayload: PanelPayload | null = null;
let lastSyncAtMs = Date.now();
let selectedKey: string | null = null;
let activeTab: ViewTab = "overview";
let onlyFailedCmds = false;
let autoRefresh = true;
let refreshing = false;
let pausing = false;
let confirmPauseOpen = false;
let closing = false;
let confirmCloseOpen = false;
let reconciling = false;
let steering = false;
let steerDraft = "";
let copyFallbackText: string | null = null;
let livePollTick = 0;
let envDrawerOpen = false;
let toastTimer: number | null = null;
let toastMessage: string | null = null;
let pollTimer: number | null = null;
let tickTimer: number | null = null;
let hasReceivedInitialResult = false;
let canUpdateContext = false;

const expandedTurns = new Set<string>();
const collapsedTurns = new Set<string>();
const expandedPrompts = new Set<string>();
const expandedCmds = new Set<string>();
const expandedDiffs = new Set<string>();
const collapsedSections = new Set<string>(["events"]);
const fullDiffCache = new Map<string, { revisionKey: string; diff: string; truncated: boolean }>();
const loadingDiffPaths = new Set<string>();

function taskKeyOf(repo: string, task: string): string {
  return `${repo}\0${task}`;
}

function toFileUri(absPath: string): string {
  if (/^file:\/\//i.test(absPath)) return absPath;
  const normalized = absPath.startsWith("/") ? absPath : `/${absPath}`;
  return `file://${normalized.split("/").map((seg) => encodeURIComponent(seg)).join("/")}`;
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function summarizeTokenUsage(tu: LiveTokenUsage | null | undefined): {
  short: string;
  detail: string;
  ctxLabel: string | null;
} | null {
  if (!tu) return null;
  const b = tu.turn ?? tu.last ?? tu.total;
  if (!b || b.totalTokens <= 0) return null;
  const parts: string[] = [
    `输入 ${fmtTokens(b.inputTokens)}${b.cachedInputTokens > 0 ? ` (缓存 ${fmtTokens(b.cachedInputTokens)})` : ""}`,
    `输出 ${fmtTokens(b.outputTokens)}${b.reasoningOutputTokens > 0 ? ` (推理 ${fmtTokens(b.reasoningOutputTokens)})` : ""}`,
  ];
  const ctxSource = tu.last ?? tu.turn;
  const ctxPct =
    ctxSource && tu.modelContextWindow && tu.modelContextWindow > 0
      ? Math.round((ctxSource.totalTokens / tu.modelContextWindow) * 100)
      : null;
  const ctxLabel = ctxPct !== null ? `上下文 ${ctxPct}%` : null;
  return {
    short: fmtTokens(b.totalTokens),
    detail: parts.join(" · "),
    ctxLabel,
  };
}

function fmtDuration(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}分${secs}秒`;
}

function stateOptionLabel(state: string): string {
  switch (state) {
    case "running": return "执行中";
    case "review": return "待评审";
    case "passed": return "待你验收";
    case "paused": return "已暂停";
    case "ready": return "就绪";
    case "closed": return "已关闭";
    default: return state;
  }
}

function describeTaskGuide(sel: PanelSelected): {
  tone: "info" | "ok" | "warn" | "err";
  headline: string;
  guidance: string;
  pulse?: boolean;
} {
  const fileCount = sel.workspaceDiff?.files.length ?? 0;
  const statText =
    fileCount > 0 && sel.workspaceDiff
      ? `当前共改动 ${fileCount} 个文件（+${sel.workspaceDiff.totalAdded} / -${sel.workspaceDiff.totalDeleted}）。`
      : "";

  if (sel.isLiveHosted || sel.state === "running") {
    const activity = sel.live?.currentCommand
      ? `正在运行：${sel.live.currentCommand}`
      : (sel.live?.latestActivity ? `最新进度：${sel.live.latestActivity}` : "Codex 正在后台托管执行，左侧无需一直等待。");
    return {
      tone: "info",
      headline: "Codex 正在执行",
      guidance: activity,
      pulse: true,
    };
  }
  if (sel.state === "review") {
    return {
      tone: "warn",
      headline: "Codex 已改完 · 等待左侧 Gemini 独立评审",
      guidance: `${statText}你可以先点下方文件预览改动，或在左侧直接让 Gemini Review。`,
    };
  }
  if (sel.state === "passed") {
    return {
      tone: "ok",
      headline: "Gemini 评审已通过 · 待你最终核对",
      guidance: `${statText}确认无误后，可在左侧说「关闭任务」归档，或自行提交代码。`,
    };
  }
  if (sel.state === "paused") {
    const reason = sel.lastRunSummary ? `原因：${sel.lastRunSummary}` : "任务当前已安全暂停，未提交改动均保留在工作区。";
    return {
      tone: sel.lastRunStatus === "blocked" || sel.lastRunStatus === "failed" ? "err" : "warn",
      headline: "协同已暂停",
      guidance: `${reason} 可在左侧继续派发 Codex，或由 Gemini 单端接管。`,
    };
  }
  if (sel.state === "closed") {
    return {
      tone: "ok",
      headline: "任务已结束并归档",
      guidance: "此处仅作只读历史留档查看，不再占用当前目录写锁。",
    };
  }
  return {
    tone: "info",
    headline: "任务就绪 · 等待下一步指令",
    guidance: "在左侧对话中说明需求或继续派发 Codex，右侧会自动同步最新进展。",
  };
}

function isCommandFailed(cmd: PanelCommandEntry): boolean {
  return (cmd.exitCode !== null && cmd.exitCode !== 0) || cmd.status === "failed" || cmd.status === "declined";
}

function isRunningTask(sel: PanelSelected | null): boolean {
  if (!sel) return false;
  if (sel.isLiveHosted || sel.state === "running") return true;
  return Boolean(sel.turnStatus && ["inProgress", "running", "pending", "queued"].includes(sel.turnStatus));
}

function isUserInteracting(): boolean {
  const active = document.activeElement;
  if (active && (active.tagName === "SELECT" || active.tagName === "INPUT" || active.tagName === "TEXTAREA")) return true;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return true;
  return false;
}

function iconBrand(uid = "hdr"): string {
  return `<svg width="20" height="20" viewBox="0 0 128 128" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="cb-bg-${uid}" x1="12" y1="12" x2="116" y2="116" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#1e222a"/>
        <stop offset="100%" stop-color="#0c0e12"/>
      </linearGradient>
      <linearGradient id="cb-l2-${uid}" x1="56" y1="44" x2="100" y2="84" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#38BDF8"/>
        <stop offset="52%" stop-color="#818CF8"/>
        <stop offset="100%" stop-color="#34D399"/>
      </linearGradient>
    </defs>
    <rect x="6" y="6" width="116" height="116" rx="28" fill="url(#cb-bg-${uid})"/>
    <g transform="rotate(-45 64 64)">
      <rect x="26" y="47" width="46" height="34" rx="17" stroke="#F8FAFC" stroke-width="10"/>
      <rect x="56" y="47" width="46" height="34" rx="17" stroke="url(#cb-l2-${uid})" stroke-width="10"/>
      <path d="M51 47H55A17 17 0 0 1 72 64" stroke="#111318" stroke-width="16" stroke-linecap="butt"/>
      <path d="M50 47H55A17 17 0 0 1 72 64" stroke="#F8FAFC" stroke-width="10" stroke-linecap="round"/>
    </g>
  </svg>`;
}

function iconChevron(open: boolean): string {
  return `<span class="chev ${open ? "open" : ""}" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M6 4l4 4-4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
}

function iconRefresh(spinning: boolean): string {
  return `<svg class="${spinning ? "spin" : ""}" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.35-3.5M13.2 2.8v2.6h-2.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function iconPlanStep(status: string): { cls: string; svg: string } {
  if (status === "completed") {
    return {
      cls: "plan-done",
      svg: `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.4" opacity="0.45"/><path d="M5.4 8.2l1.8 1.8 3.5-3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    };
  }
  if (status === "in_progress" || status === "inProgress") {
    return {
      cls: "plan-active",
      svg: `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.4" opacity="0.4"/><circle cx="8" cy="8" r="2.7" fill="currentColor"/></svg>`,
    };
  }
  return {
    cls: "plan-pending",
    svg: `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.3" opacity="0.65"/></svg>`,
  };
}

function showToast(msg: string): void {
  toastMessage = msg;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  renderToastOnly();
  toastTimer = window.setTimeout(() => {
    toastMessage = null;
    toastTimer = null;
    renderToastOnly();
  }, 2600);
}

function renderToastOnly(): void {
  const existing = document.getElementById("cb-toast");
  if (!toastMessage) {
    existing?.remove();
    return;
  }
  if (existing) {
    existing.textContent = toastMessage;
    return;
  }
  const el = document.createElement("div");
  el.id = "cb-toast";
  el.className = "toast";
  el.textContent = toastMessage;
  document.body.appendChild(el);
}

function parseToolPayload(result: { structuredContent?: unknown; content?: Array<{ type: string; text?: string }> }): PanelPayload | null {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as PanelPayload;
  }
  const firstText = result.content?.find((b) => b.type === "text" && typeof b.text === "string")?.text;
  if (firstText) {
    try {
      const parsed = JSON.parse(firstText);
      if (parsed && typeof parsed === "object" && "tasks" in parsed) {
        return parsed as PanelPayload;
      }
    } catch {
      // human summary text
    }
  }
  return null;
}

function updateLiveTickDom(): void {
  const live = payload?.selected?.live;
  if (!live) return;
  const deltaSec = Math.max(0, (Date.now() - lastSyncAtMs) / 1000);
  const elapsed = Math.round((live.elapsedSeconds + deltaSec) * 10) / 10;
  const idle = Math.round((live.idleSeconds + deltaSec) * 10) / 10;
  const elapsedEl = document.getElementById("live-elapsed");
  if (elapsedEl) elapsedEl.textContent = `${elapsed.toFixed(1)}s`;
  const idleEl = document.getElementById("live-idle");
  if (idleEl) idleEl.textContent = `空闲 ${idle.toFixed(0)}s / ${live.effectiveIdleTimeoutSeconds}s`;
  const fillEl = document.getElementById("live-watchdog-fill");
  if (fillEl && live.effectiveIdleTimeoutSeconds > 0) {
    const ratio = Math.min(100, Math.round((idle / live.effectiveIdleTimeoutSeconds) * 100));
    fillEl.style.width = `${ratio}%`;
    fillEl.className = `progress-fill ${ratio >= 85 ? "err" : ratio >= 60 ? "warn" : "ok"}`;
  }
}

function syncTimers(): void {
  const selectedRunning = isRunningTask(payload?.selected ?? null);
  const anyOtherRunning = Boolean(
    payload?.tasks.some(
      (t) =>
        (t.isLiveHosted || t.state === "running") &&
        (!payload?.selected || taskKeyOf(t.repo, t.task) !== taskKeyOf(payload.selected.repo, payload.selected.task)),
    ),
  );
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  if (autoRefresh && (selectedRunning || anyOtherRunning)) {
    const intervalMs = selectedRunning ? 2000 : 4000;
    pollTimer = window.setInterval(() => {
      void refreshDetail({ silent: true });
    }, intervalMs);
  }
  if (tickTimer !== null) {
    window.clearInterval(tickTimer);
    tickTimer = null;
  }
  if (payload?.selected?.live) {
    tickTimer = window.setInterval(updateLiveTickDom, 1000);
  }
}

function applyIncomingPayload(next: PanelPayload, opts: { forceRender?: boolean } = {}): void {
  const nextFp = computePayloadFingerprint(next);
  lastSyncAtMs = Date.now();
  if (next.selected) {
    const nextKey = taskKeyOf(next.selected.repo, next.selected.task);
    if (selectedKey !== nextKey) {
      confirmPauseOpen = false;
      confirmCloseOpen = false;
      copyFallbackText = null;
      steerDraft = "";
      livePollTick = 0;
    }
    selectedKey = nextKey;
    if (!isRunningTask(next.selected)) {
      confirmPauseOpen = false;
      livePollTick = 0;
    }
    if (next.selected.state === "closed" || isRunningTask(next.selected)) {
      confirmCloseOpen = false;
    }
    if (!next.selected.pendingIssues?.length) {
      copyFallbackText = null;
    }
  }

  if (!opts.forceRender && payload && nextFp === lastRenderedFingerprint) {
    payload = next;
    const tsEl = document.getElementById("footer-updated-at");
    if (tsEl) tsEl.textContent = formatRunTimestamp(next.generatedAt) || "--:--:--";
    updateLiveTickDom();
    syncTimers();
    return;
  }

  if (!opts.forceRender && isUserInteracting()) {
    deferredPayload = next;
    return;
  }

  deferredPayload = null;
  payload = next;
  render(true);
  syncTimers();
}

function flushDeferredPayload(): void {
  if (!deferredPayload || isUserInteracting()) return;
  const next = deferredPayload;
  deferredPayload = null;
  applyIncomingPayload(next, { forceRender: true });
}

async function refreshDetail(opts: { repo?: string; task?: string; silent?: boolean; forceFull?: boolean } = {}): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  if (!opts.silent) {
    livePollTick = 0;
    const refreshBtn = document.getElementById("btn-refresh") as HTMLButtonElement | null;
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.innerHTML = iconRefresh(true);
    }
  }
  try {
    const switchingTask = Boolean(
      opts.repo && opts.task && selectedKey && taskKeyOf(opts.repo, opts.task) !== selectedKey,
    );
    const canLightweight = Boolean(
      opts.silent && !opts.forceFull && !switchingTask && payload?.selected?.isLiveHosted,
    );
    const useLightweight = canLightweight && (livePollTick++ % 5) !== 0;
    const args: Record<string, unknown> = {
      turns: 6,
      includeDiff: true,
      ...(useLightweight ? { lightweight: true } : {}),
    };
    if (opts.repo && opts.task) {
      args.repo = opts.repo;
      args.task = opts.task;
    } else if (selectedKey) {
      const idx = selectedKey.indexOf("\0");
      if (idx > 0) {
        args.repo = selectedKey.slice(0, idx);
        args.task = selectedKey.slice(idx + 1);
      }
    }
    const res = await app.callServerTool({ name: "app_panel_detail", arguments: args });
    if (res.isError) {
      const errText = res.content?.find((c) => c.type === "text" && "text" in c)?.text ?? "刷新失败";
      showToast(String(errText));
      return;
    }
    const next = parseToolPayload(res as { structuredContent?: unknown; content?: Array<{ type: string; text?: string }> });
    if (next) {
      applyIncomingPayload(next, { forceRender: !opts.silent });
    }
  } catch (err) {
    if (!opts.silent) {
      showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    refreshing = false;
    const refreshBtn = document.getElementById("btn-refresh") as HTMLButtonElement | null;
    if (refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.innerHTML = iconRefresh(false);
    }
    syncTimers();
  }
}

async function openFileInSidePane(absPath: string): Promise<void> {
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri: toFileUri(absPath) },
      } as unknown as Parameters<App["request"]>[0],
      toggleAuxPaneResultSchema,
    );
    if (res?.isError) {
      showToast(`无法在侧栏打开：${absPath}`);
    } else {
      showToast(`已在右侧打开 ${absPath.split("/").pop() ?? absPath}`);
    }
  } catch {
    showToast(`当前宿主不支持侧栏直达文件：${absPath}`);
  }
}

async function attachContextToChat(label: string, description: string, bodyText: string): Promise<void> {
  if (!canUpdateContext) {
    showToast("当前视图不支持带入左侧对话");
    return;
  }
  try {
    await app.updateModelContext({
      content: [
        {
          type: "text",
          text: bodyText,
          _meta: {
            "com.google.antigravity/ui": {
              label,
              description,
            },
          },
        } as unknown as { type: "text"; text: string },
      ],
    });
    showToast("已附到左侧输入框，发下一句时 Gemini 会看到");
  } catch (err) {
    showToast(`带入失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

function buildTaskContextSummary(sel: PanelSelected): string {
  const lines: string[] = [
    `# CodeBaton 任务上下文 [${sel.task}] ${sel.title}`,
    `- 当前状态: ${stateOptionLabel(sel.state)} (${sel.state}, seq=${sel.seq}, 评审修改=${sel.fixes}/${sel.maxFixes})`,
    `- 工作目录: ${sel.worktree} (分支 ${sel.branch || "unknown"})`,
  ];
  if (sel.effectiveEffort) lines.push(`- Effort: ${sel.effectiveEffort}`);
  const tok = summarizeTokenUsage(sel.tokenUsage);
  if (tok) {
    const cum = sel.tokenUsage?.total?.totalTokens ? ` / 累计 ${fmtTokens(sel.tokenUsage.total.totalTokens)}` : "";
    lines.push(`- Codex Token 消耗: 本次 ${tok.short} (${tok.detail})${cum}`);
  }
  if (sel.lastTurn) lines.push(`- 最新轮次: ${sel.lastTurn} (${sel.turnStatus ?? "unknown"})`);
  if (sel.currentRevision) lines.push(`- 当前版本摘要: ${sel.currentRevision}${sel.revisionChanged ? " (相对记录已变更)" : ""}`);
  if (sel.lastRunSummary) lines.push(`- 最近记录摘要: ${sel.lastRunSummary}`);

  const failedCmds = sel.turns.flatMap((t) =>
    t.commands.filter(isCommandFailed).map((c) => ({ turnId: t.turnId, ...c })),
  );
  if (failedCmds.length) {
    lines.push("", "## 失败命令");
    for (const c of failedCmds.slice(0, 5)) {
      lines.push(`- \`${c.command}\` (exit=${c.exitCode ?? c.status})`);
      if (c.outputTail) lines.push("```", c.outputTail.slice(-800), "```");
    }
  }
  if (sel.workspaceDiff?.files.length) {
    lines.push("", `## 改动文件 (${sel.workspaceDiff.files.length} 个, +${sel.workspaceDiff.totalAdded}/-${sel.workspaceDiff.totalDeleted})`);
    for (const f of sel.workspaceDiff.files.slice(0, 20)) {
      lines.push(`- [${f.status}] ${f.path} (+${f.added ?? "?"}/-${f.deleted ?? "?"})`);
    }
  }
  const latestAgent = sel.turns[0]?.agentSummary || sel.live?.agentTextTail;
  if (latestAgent) {
    lines.push("", "## Codex 最新结论", latestAgent.slice(0, 2000));
  }
  return lines.join("\n");
}

async function triggerPause(): Promise<void> {
  const sel = payload?.selected;
  if (!sel || pausing) return;
  pausing = true;
  render(true);
  try {
    const res = await app.callServerTool({
      name: "app_pause_task",
      arguments: {
        repo: sel.repo,
        task: sel.task,
        expectedSeq: sel.seq,
        reason: "用户在 CodeBaton 面板手动暂停",
      },
    });
    if (res.isError) {
      const errText = res.content?.find((c) => c.type === "text" && "text" in c)?.text ?? "暂停失败";
      showToast(String(errText));
    } else {
      confirmPauseOpen = false;
      showToast("已停止 Codex 并保留未提交改动");
      await refreshDetail({ repo: sel.repo, task: sel.task, silent: false, forceFull: true });
    }
  } catch (err) {
    showToast(`暂停失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    pausing = false;
    render(true);
  }
}

async function triggerSteer(): Promise<void> {
  const sel = payload?.selected;
  const text = steerDraft.trim();
  if (!sel || !sel.isLiveHosted || steering) return;
  if (!text) {
    showToast("请先输入要补充的指令");
    return;
  }
  steering = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_steer_task",
      arguments: { repo: sel.repo, task: sel.task, text },
    });
    if (res.isError) {
      const errText = res.content?.find((c) => c.type === "text" && "text" in c)?.text ?? "注入失败";
      showToast(String(errText));
    } else {
      steerDraft = "";
      showToast("已将补充指令注入正在运行的 Codex 轮次");
      await refreshDetail({ repo: sel.repo, task: sel.task, silent: true });
    }
  } catch (err) {
    showToast(`补充指令失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    steering = false;
    render();
  }
}

async function triggerCloseTask(): Promise<void> {
  const sel = payload?.selected;
  if (!sel || closing) return;
  closing = true;
  render(true);
  try {
    const res = await app.callServerTool({
      name: "app_close_task",
      arguments: {
        repo: sel.repo,
        task: sel.task,
        expectedSeq: sel.seq,
        archiveThread: true,
      },
    });
    if (res.isError) {
      const errText = res.content?.find((c) => c.type === "text" && "text" in c)?.text ?? "关闭失败";
      showToast(String(errText));
    } else {
      confirmCloseOpen = false;
      showToast("任务已关闭并归档");
      await refreshDetail({ repo: sel.repo, task: sel.task, silent: false, forceFull: true });
    }
  } catch (err) {
    showToast(`关闭失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    closing = false;
    render(true);
  }
}

async function triggerReconcile(): Promise<void> {
  const sel = payload?.selected;
  if (!sel || reconciling) return;
  reconciling = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "app_reconcile_task",
      arguments: { repo: sel.repo, task: sel.task },
    });
    if (res.isError) {
      const errText = res.content?.find((c) => c.type === "text" && "text" in c)?.text ?? "收敛失败";
      showToast(String(errText));
    } else {
      showToast("已安全收敛任务状态");
      await refreshDetail({ repo: sel.repo, task: sel.task, silent: false, forceFull: true });
    }
  } catch (err) {
    showToast(`收敛失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    reconciling = false;
    render();
  }
}

function fullDiffCacheKey(sel: PanelSelected, absPath: string): string {
  return `${sel.repo}\0${sel.task}\0${absPath}`;
}

function currentRevisionKey(sel: PanelSelected): string {
  return sel.currentRevision ?? sel.revision ?? "";
}

async function loadFullFileDiff(sel: PanelSelected, f: FileDiffStat): Promise<void> {
  const cacheKey = fullDiffCacheKey(sel, f.absPath);
  if (loadingDiffPaths.has(cacheKey)) return;
  loadingDiffPaths.add(cacheKey);
  render();
  try {
    const res = await app.callServerTool({
      name: "app_panel_file_diff",
      arguments: { repo: sel.repo, task: sel.task, absPath: f.absPath },
    });
    if (res.isError) {
      const errText = res.content?.find((c) => c.type === "text" && "text" in c)?.text ?? "加载完整 Diff 失败";
      showToast(String(errText));
      return;
    }
    const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent;
    const diff = typeof sc?.diff === "string" ? sc.diff : null;
    const truncated = Boolean(sc?.truncated);
    if (diff !== null) {
      fullDiffCache.set(cacheKey, { revisionKey: currentRevisionKey(sel), diff, truncated });
      if (fullDiffCache.size > 30) {
        const oldest = fullDiffCache.keys().next().value;
        if (oldest !== undefined) fullDiffCache.delete(oldest);
      }
      showToast(truncated ? "已加载完整内容（超过 120KB 已截断）" : "已加载完整 Diff");
    }
  } catch (err) {
    showToast(`加载失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    loadingDiffPaths.delete(cacheKey);
    render();
  }
}

function buildPendingIssuesMarkdown(sel: PanelSelected): string {
  const issues = sel.pendingIssues ?? [];
  const lines: string[] = [
    `[${sel.task}] 请按以下 Review 阻断项修复并补齐验证：`,
  ];
  issues.forEach((issue, idx) => {
    const id = issue.id || `R-${idx + 1}`;
    const parts = [id];
    if (issue.location) parts.push(`位置=${issue.location}`);
    parts.push(`预期=${issue.expected}`);
    parts.push(`实测=${issue.actual}`);
    if (issue.verify) parts.push(`验证=${issue.verify}`);
    lines.push(`- ${parts.join(" | ")}`);
  });
  if (sel.pendingEvidence) lines.push(`补充证据：${sel.pendingEvidence}`);
  return lines.join("\n");
}

async function copyPendingIssues(sel: PanelSelected): Promise<void> {
  const text = buildPendingIssuesMarkdown(sel);
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      copyFallbackText = null;
      showToast("已复制修复清单，可直接粘贴到 Codex 桌面端");
      render();
      return;
    }
  } catch {
    // Fall through to selectable textarea fallback in sandboxed iframes
  }
  copyFallbackText = text;
  showToast("请按 ⌘C 复制下方修复清单");
  render();
  const box = document.getElementById("pending-copy-box") as HTMLTextAreaElement | null;
  if (box) {
    box.focus();
    box.select();
  }
}

function renderDiffHtml(diffText: string, scrollKey: string): string {
  const lines = diffText.split("\n");
  return `<div class="diff-pre" data-scroll-key="${esc(scrollKey)}"><div class="diff-inner">${lines
    .map((line) => {
      let cls = "diff-line";
      if (line.startsWith("+") && !line.startsWith("+++")) cls += " diff-add";
      else if (line.startsWith("-") && !line.startsWith("---")) cls += " diff-del";
      else if (line.startsWith("@@")) cls += " diff-hunk";
      else if (line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("---") || line.startsWith("+++")) {
        cls += " diff-meta";
      }
      return `<span class="${cls}">${esc(line)}</span>`;
    })
    .join("")}</div></div>`;
}

function renderStatusGuideCard(sel: PanelSelected): string {
  const guide = describeTaskGuide(sel);
  const running = isRunningTask(sel);
  const canClose = !running && sel.state !== "closed";
  const warnings: string[] = [];
  if (sel.sandbox.mode === "read-only") warnings.push(`<span class="warn-pill pill-info">当前为只读分析模式</span>`);
  if (sel.sandbox.networkAccess) warnings.push(`<span class="warn-pill pill-warn" title="当前仅放开网络访问（用于跑本地端口测试或拉依赖），文件写入仍严格限制在工作目录内；测完建议关闭">⚠ 已允许联网</span>`);
  if (sel.revisionChanged) warnings.push(`<span class="warn-pill pill-warn" title="工作区文件相对上次评审检查点有新改动">代码有新变动</span>`);
  if (sel.fixes >= sel.maxFixes) warnings.push(`<span class="warn-pill pill-warn" title="双端自动评审修改最多循环 ${sel.maxFixes} 轮，避免死循环；接下来由你决定是否通过或继续调整">已改 ${sel.fixes} 轮 · 需人工确认</span>`);

  return `
    <section class="guide-card guide-${guide.tone}">
      <div class="guide-top">
        <div class="guide-title">
          ${guide.pulse ? `<span class="pulse-dot" style="color:var(--cb-info-fg)"></span>` : `<span class="guide-dot guide-dot-${guide.tone}"></span>`}
          <span>${esc(guide.headline)}</span>
        </div>
        ${running ? `
          <div style="display:flex;align-items:center;gap:5px">
            <button type="button" class="btn btn-xs ${autoRefresh ? "btn-info" : ""}" id="btn-auto" title="切换运行中每 2 秒自动同步画面">
              ${autoRefresh ? '<span class="pulse-dot"></span>实时同步中' : "已暂停自动刷新"}
            </button>
          </div>
        ` : ""}
      </div>
      <div class="guide-desc">${esc(guide.guidance)}</div>
      ${warnings.length || running || canClose ? `
        <div class="guide-controls">
          ${warnings.join("")}
          ${running && !confirmPauseOpen ? `<button type="button" class="btn btn-xs btn-danger" id="btn-pause-ask" style="margin-left:auto">停止 Codex</button>` : ""}
          ${running && confirmPauseOpen ? `
            <span style="margin-left:auto;display:inline-flex;gap:5px">
              <button type="button" class="btn btn-xs btn-danger" id="btn-pause-confirm" ${pausing ? "disabled" : ""}>${pausing ? "停止中…" : "确认停止"}</button>
              <button type="button" class="btn btn-xs" id="btn-pause-cancel" ${pausing ? "disabled" : ""}>取消</button>
            </span>
          ` : ""}
          ${canClose && !confirmCloseOpen ? `<button type="button" class="btn btn-xs" id="btn-close-ask" style="margin-left:auto" title="关闭本协同任务并默认归档对应 Codex 线程">关闭任务</button>` : ""}
          ${canClose && confirmCloseOpen ? `
            <span style="margin-left:auto;display:inline-flex;gap:5px">
              <button type="button" class="btn btn-xs btn-danger" id="btn-close-confirm" ${closing ? "disabled" : ""}>${closing ? "关闭中…" : "确认关闭并归档"}</button>
              <button type="button" class="btn btn-xs" id="btn-close-cancel" ${closing ? "disabled" : ""}>取消</button>
            </span>
          ` : ""}
        </div>
      ` : ""}
    </section>
  `;
}

function renderPendingIssuesCard(sel: PanelSelected): string {
  const issues = sel.pendingIssues;
  if (!issues || !issues.length) return "";
  return `
    <section class="section" style="border-color:var(--cb-warn-bd)">
      <div class="section-head-static" style="background:var(--cb-warn-bg)">
        <span class="section-title" style="color:var(--cb-warn-fg)">
          <span>待修复清单（未消耗返工次数）</span>
          <span class="tab-count">${issues.length}</span>
        </span>
        <div style="display:flex;align-items:center;gap:5px">
          <button type="button" class="btn btn-xs" id="btn-copy-pending" title="复制为 Markdown 清单，可直接粘贴到 Codex 桌面端">复制修复清单</button>
          ${canUpdateContext ? `<button type="button" class="btn btn-xs btn-info" id="btn-quote-pending" title="将该修复清单附到左侧输入框">带入左侧</button>` : ""}
        </div>
      </div>
      <div class="section-body">
        <div class="muted">上次退回因写锁或派发阻塞未发出，以下阻断项已保留；可直接复制粘贴到 Codex 桌面端，或在退出桌面端后一键重放。</div>
        <ol class="pending-list">
          ${issues
            .map((it, idx) => {
              const id = it.id || `R-${idx + 1}`;
              return `<li>
                <div><strong>${esc(id)}</strong>${it.location ? ` <span class="mono">${esc(it.location)}</span>` : ""}</div>
                <div class="pending-item-meta">预期：${esc(it.expected)}</div>
                <div class="pending-item-meta">实测：${esc(it.actual)}</div>
                ${it.verify ? `<div class="pending-item-meta">验证：${esc(it.verify)}</div>` : ""}
              </li>`;
            })
            .join("")}
        </ol>
        ${copyFallbackText ? `<textarea id="pending-copy-box" class="copy-fallback" readonly>${esc(copyFallbackText)}</textarea>` : ""}
      </div>
    </section>
  `;
}

function renderPlanCard(plan: PlanState): string {
  if (!plan.steps.length) return "";
  const open = !collapsedSections.has("plan");
  const doneCount = plan.steps.filter((s) => s.status === "completed").length;
  const pct = Math.round((doneCount / plan.steps.length) * 100);
  return `
    <section class="section">
      <button type="button" class="section-head ${open ? "" : "collapsed"}" data-toggle-section="plan" aria-expanded="${open}">
        <span class="section-title">
          ${iconChevron(open)}
          <span>Codex 执行计划</span>
          <span class="tab-count">${doneCount}/${plan.steps.length}</span>
        </span>
        <span class="section-sub mono">${pct}%</span>
      </button>
      ${open ? `
        <div class="progress-track progress-track-flush">
          <div class="progress-fill ${doneCount === plan.steps.length ? "ok" : ""}" style="width:${pct}%"></div>
        </div>
        <div class="section-body">
          ${plan.explanation ? `<div class="muted">${esc(plan.explanation)}</div>` : ""}
          <ul class="plan-list">
            ${plan.steps
              .map((st) => {
                const ic = iconPlanStep(st.status);
                const textCls =
                  st.status === "completed" ? "plan-text-done"
                    : (st.status === "in_progress" || st.status === "inProgress") ? "plan-text-active"
                      : "";
                return `<li class="plan-item">
                  <span class="plan-icon ${ic.cls}">${ic.svg}</span>
                  <span class="${textCls}">${esc(st.step)}</span>
                </li>`;
              })
              .join("")}
          </ul>
        </div>
      ` : ""}
    </section>
  `;
}

function renderLiveCard(live: LiveTelemetry): string {
  const open = !collapsedSections.has("live");
  const ratio = live.effectiveIdleTimeoutSeconds > 0
    ? Math.min(100, Math.round((live.idleSeconds / live.effectiveIdleTimeoutSeconds) * 100))
    : 0;
  const barCls = ratio >= 85 ? "err" : ratio >= 60 ? "warn" : "ok";
  const eventsOpen = !collapsedSections.has("events");
  const liveTok = summarizeTokenUsage(live.tokenUsage);

  return `
    <section class="section" style="border-color:var(--cb-info-bd)">
      <button type="button" class="section-head ${open ? "" : "collapsed"}" data-toggle-section="live" aria-expanded="${open}">
        <span class="section-title">
          ${iconChevron(open)}
          <span class="pulse-dot" style="color:var(--cb-info-fg)"></span>
          <span>实时执行画面</span>
          ${liveTok ? `<span class="token-pill" title="Codex 本轮已消耗 Token：${esc(liveTok.detail)}">${esc(liveTok.short)} tok</span>` : ""}
        </span>
        <span class="section-sub mono"><span id="live-elapsed">${esc(live.elapsedSeconds.toFixed(1))}s</span></span>
      </button>
      ${open ? `
        <div class="section-body">
          <div style="display:flex;flex-direction:column;gap:4px">
            <div class="watchdog-meta">
              <span class="watchdog-latest" title="${esc(live.latestActivity)}">${esc(live.latestActivity)}</span>
              <span class="mono" id="live-idle" style="flex-shrink:0">空闲 ${esc(Math.round(live.idleSeconds))}s / ${esc(live.effectiveIdleTimeoutSeconds)}s</span>
            </div>
            <div class="progress-track">
              <div id="live-watchdog-fill" class="progress-fill ${barCls}" style="width:${ratio}%"></div>
            </div>
          </div>
          ${liveTok ? `
            <div class="token-bar">
              <span>本次已耗 <strong>${esc(liveTok.short)}</strong></span>
              <span>· ${esc(liveTok.detail)}</span>
              ${liveTok.ctxLabel ? `<span>· ${esc(liveTok.ctxLabel)}</span>` : ""}
            </div>
          ` : ""}

          ${live.currentCommand || live.commandOutputTail ? `
            <div>
              <div class="sublabel">${live.currentCommand ? `$ ${esc(live.currentCommand)}` : "命令输出"}</div>
              <pre class="mono-box" data-scroll-key="live-cmd" data-scroll-stick="bottom">${esc(live.commandOutputTail || "等待命令输出…")}</pre>
            </div>
          ` : ""}

          ${live.reasoningTail ? `
            <div>
              <div class="sublabel">实时思路</div>
              <div class="reasoning-box md-prose" data-scroll-key="live-reasoning">${renderSafeMarkdown(live.reasoningTail)}</div>
            </div>
          ` : ""}

          ${live.agentTextTail ? `
            <div>
              <div class="sublabel">Codex 正在回复</div>
              <div class="md-prose" data-scroll-key="live-agent">${renderSafeMarkdown(live.agentTextTail)}</div>
            </div>
          ` : ""}

          ${live.liveDiff ? `
            <div>
              <div class="sublabel">实时补丁预览${live.liveDiffTruncated ? "（已截断）" : ""}</div>
              ${renderDiffHtml(live.liveDiff, "live-diff")}
            </div>
          ` : ""}

          ${live.events.length ? `
            <div>
              <button type="button" class="btn btn-xs btn-ghost" data-toggle-section="events" aria-expanded="${eventsOpen}">
                ${iconChevron(eventsOpen)}
                <span>活动事件 (${live.events.length})</span>
              </button>
              ${eventsOpen ? `
                <div class="event-list">
                  ${[...live.events]
                    .reverse()
                    .slice(0, 15)
                    .map((ev) => `<div class="event-row">
                      <span class="event-time">${esc(formatRunTimestamp(ev.at))}</span>
                      <span>${esc(ev.text)}</span>
                    </div>`)
                    .join("")}
                </div>
              ` : ""}
            </div>
          ` : ""}

          <div class="steer-form">
            <input type="text" class="steer-input" id="steer-input" value="${esc(steerDraft)}" placeholder="中途补充指令（不打断当前执行，按回车发送）…" ${steering ? "disabled" : ""} />
            <button type="button" class="btn btn-xs btn-info" id="btn-steer-send" ${steering ? "disabled" : ""}>${steering ? "发送中…" : "插话"}</button>
          </div>
        </div>
      ` : ""}
    </section>
  `;
}

function renderLatestConclusionCard(sel: PanelSelected): string {
  const latestTurn = sel.turns[0];
  if (!latestTurn || (!latestTurn.agentSummary && !latestTurn.error)) return "";
  const timeStr = formatRunTimestamp(latestTurn.completedAt ?? latestTurn.startedAt);
  const durStr = fmtDuration(latestTurn.durationMs);
  const tok = summarizeTokenUsage(latestTurn.tokenUsage);
  const sub = [timeStr, durStr ? `耗时 ${durStr}` : ""].filter(Boolean).join(" · ");

  return `
    <section class="section">
      <div class="section-head-static">
        <span class="section-title">
          <span>Codex 最新结论</span>
          ${tok ? `<span class="token-pill" title="Codex 本次消耗：${esc(tok.detail)}${tok.ctxLabel ? ` · ${esc(tok.ctxLabel)}` : ""}">${esc(tok.short)} tok</span>` : ""}
        </span>
        ${sub ? `<span class="section-sub mono">${esc(sub)}</span>` : ""}
      </div>
      <div class="section-body">
        ${tok ? `<div class="token-bar"><span>本次消耗 <strong>${esc(tok.short)}</strong></span><span>· ${esc(tok.detail)}</span>${tok.ctxLabel ? `<span>· ${esc(tok.ctxLabel)}</span>` : ""}</div>` : ""}
        ${latestTurn.error ? `<div class="banner banner-err"><div class="banner-title">本轮异常</div><div class="banner-body">${esc(latestTurn.error)}</div></div>` : ""}
        ${latestTurn.agentSummary ? `<div class="md-prose">${renderSafeMarkdown(latestTurn.agentSummary)}</div>` : ""}
      </div>
    </section>
  `;
}

function renderFilesListCard(sel: PanelSelected, previewLimit?: number): string {
  const wd = sel.workspaceDiff;
  if (!wd) return "";
  const totalCount = wd.files.length;
  const shownFiles = previewLimit ? wd.files.slice(0, previewLimit) : wd.files;
  const hasMore = previewLimit !== undefined && totalCount > previewLimit;

  return `
    <section class="section">
      <div class="section-head-static">
        <span class="section-title">
          <span>改动文件</span>
          <span class="tab-count">${totalCount}</span>
          ${wd.totalAdded > 0 ? `<span class="stat-add mono">+${wd.totalAdded}</span>` : ""}
          ${wd.totalDeleted > 0 ? `<span class="stat-del mono">-${wd.totalDeleted}</span>` : ""}
        </span>
        ${hasMore
          ? `<button type="button" class="btn-link" data-switch-tab="changes">查看全部 ${totalCount} 个 ›</button>`
          : (wd.branch ? `<span class="section-sub mono">${esc(wd.branch)}</span>` : "")}
      </div>
      <div class="section-body ${shownFiles.length > 0 && !wd.diffError ? "section-body-flush" : ""}">
        ${wd.diffError ? `<div class="banner banner-warn"><div class="banner-body">${esc(wd.diffError)}</div></div>` : ""}
        ${totalCount === 0
          ? `<div class="muted">相对基准提交（${esc((sel.baseSha || wd.headSha).slice(0, 8) || "HEAD")}）当前工作区没有文件改动。</div>`
          : `<div>
              ${shownFiles
                .map((f, idx) => {
                  const diffOpen = expandedDiffs.has(f.absPath);
                  const parts = splitDisplayPath(f.path);
                  const cacheKey = fullDiffCacheKey(sel, f.absPath);
                  const cachedEntry = fullDiffCache.get(cacheKey);
                  const cachedFull = cachedEntry && cachedEntry.revisionKey === currentRevisionKey(sel) ? cachedEntry : null;
                  const isLoadingFull = loadingDiffPaths.has(cacheKey);
                  const activeDiffText = cachedFull ? cachedFull.diff : f.diffPreview;
                  const needsLoadFullBtn = !cachedFull && Boolean(f.truncated);
                  return `<div class="hairline-row">
                    <div class="file-row">
                      <span class="file-status file-status-${esc(f.status)}" title="${f.status === "F" ? "附加目录产物文件" : ""}">${esc(f.status)}</span>
                      <button type="button" class="file-link" data-open-file="${idx}" title="点击在右侧新标签打开源码：${esc(f.absPath)}">
                        <span class="file-name">${parts.extraRoot ? `<span class="file-extra-tag">${esc(parts.extraRoot)}</span>` : ""}${esc(parts.name)}</span>
                        ${parts.dir ? `<span class="file-dir">${esc(parts.dir)}</span>` : ""}
                      </button>
                      <span class="file-stats">
                        ${f.added !== null ? `<span class="stat-add">+${f.added}</span>` : ""}
                        ${f.deleted !== null && f.deleted > 0 ? `<span class="stat-del">-${f.deleted}</span>` : ""}
                      </span>
                      <button type="button" class="btn btn-xs btn-ghost" data-toggle-diff="${idx}" aria-expanded="${diffOpen}">${diffOpen ? "收起" : "Diff"}</button>
                      ${canUpdateContext && activeDiffText && !previewLimit ? `<button type="button" class="btn btn-xs btn-ghost" data-quote-file="${idx}" title="将该文件差异附到左侧输入框">带入左侧</button>` : ""}
                    </div>
                    ${diffOpen ? (
                      isLoadingFull
                        ? `<div class="diff-footer"><span>正在按需加载完整 Diff…</span></div>`
                        : activeDiffText
                          ? `${renderDiffHtml(activeDiffText, `diff:${f.absPath}`)}${needsLoadFullBtn ? `<div class="diff-footer"><span>预览已截断（4KB）</span><button type="button" class="btn btn-xs btn-info" data-load-full-diff="${idx}">加载完整 Diff</button></div>` : ""}`
                          : `<div class="diff-footer"><span>暂无内联预览</span><button type="button" class="btn btn-xs btn-info" data-load-full-diff="${idx}">按需加载内容</button></div>`
                    ) : ""}
                  </div>`;
                })
                .join("")}
              ${!previewLimit && wd.truncatedFiles > 0 ? `<div class="muted" style="padding:7px 10px">另有 ${wd.truncatedFiles} 个改动文件未展开。</div>` : ""}
            </div>`}
      </div>
    </section>
  `;
}

function renderBatonTimelineCard(sel: PanelSelected, previewLimit?: number): string {
  if (!sel.batonRuns.length) return "";
  const reversed = [...sel.batonRuns].reverse();
  const shown = previewLimit ? reversed.slice(0, previewLimit) : reversed;
  const hasMore = previewLimit !== undefined && reversed.length > previewLimit;

  return `
    <section class="section">
      <div class="section-head-static">
        <span class="section-title">
          <span>${previewLimit ? "最近交接动态" : "双端交接时间线"}</span>
          <span class="tab-count">${sel.batonRuns.length}</span>
        </span>
        ${hasMore
          ? `<button type="button" class="btn-link" data-switch-tab="history">查看全部 ›</button>`
          : `<span class="section-sub">Gemini ⇄ Codex</span>`}
      </div>
      <div class="section-body">
        <div class="timeline">
          ${shown
            .map((r) => {
              const desc = describeBatonRun(r);
              const dotCls = r.actor === "codex" ? "tl-dot-codex" : r.actor === "gemini" ? "tl-dot-gemini" : "tl-dot-human";
              const ts = formatRunTimestamp(r.finishedAt ?? r.startedAt);
              const dur = r.durationMs && r.durationMs >= 1000 ? fmtDuration(r.durationMs) : "";
              const timeMeta = ts ? (dur ? `${ts} · ${dur}` : ts) : (dur || "早期记录");
              const runTok = summarizeTokenUsage(r.tokenUsage);
              return `<div class="tl-item">
                <span class="tl-dot ${dotCls}"></span>
                <div class="tl-row">
                  <div class="tl-title">
                    <span>${esc(desc.title)}</span>
                    ${r.status !== "completed" ? `<span class="tl-status tl-status-${desc.statusTone}">${esc(desc.statusLabel)}</span>` : ""}
                    ${runTok ? `<span class="token-pill" title="Codex 本次消耗：${esc(runTok.detail)}">${esc(runTok.short)} tok</span>` : ""}
                    ${r.pendingIssuesCount ? `<span class="warn-pill pill-warn">待修 ${r.pendingIssuesCount} 项</span>` : ""}
                  </div>
                  <span class="tl-time" title="${esc(r.finishedAt ?? r.startedAt ?? "该历史记录创建于时间戳功能上线前")}">${esc(timeMeta)}</span>
                </div>
                ${!previewLimit && runTok ? `<div class="tl-token">Token ${esc(runTok.short)} · ${esc(runTok.detail)}${runTok.ctxLabel ? ` · ${esc(runTok.ctxLabel)}` : ""}</div>` : ""}
                ${desc.detail ? `<div class="tl-summary">${esc(desc.detail.slice(0, 220))}</div>` : ""}
              </div>`;
            })
            .join("")}
        </div>
      </div>
    </section>
  `;
}

function renderHistoryTurns(sel: PanelSelected): string {
  if (!sel.turns.length) {
    return `<section class="section"><div class="section-body"><div class="muted">${sel.threadId ? (sel.codexReadError ? "未能读取 Codex 历史轮次，上方已保留本地交接记录。" : "暂无 Codex 轮次执行记录。") : "当前任务未绑定 Codex 线程（单端模式）。"}</div></div></section>`;
  }

  const failedTotal = sel.turns.reduce((acc, t) => acc + t.failedCommandCount, 0);
  const cards = sel.turns
    .map((turn, tIdx) => {
      const cmds = onlyFailedCmds ? turn.commands.filter(isCommandFailed) : turn.commands;
      if (onlyFailedCmds && cmds.length === 0 && !turn.error) return "";

      const isOpen = expandedTurns.has(turn.turnId) || (tIdx === 0 && !collapsedTurns.has(turn.turnId));
      const promptOpen = expandedPrompts.has(turn.turnId);
      const accentCls =
        turn.status === "completed" ? "turn-completed"
          : turn.status === "failed" ? "turn-failed"
            : turn.status === "interrupted" ? "turn-interrupted"
              : "turn-running";

      const ts = formatRunTimestamp(turn.completedAt ?? turn.startedAt);
      const dur = fmtDuration(turn.durationMs);
      const rightMeta = [ts, dur].filter(Boolean).join(" · ") || turn.turnId.slice(0, 8);
      const turnTok = summarizeTokenUsage(turn.tokenUsage);

      return `
        <article class="turn-card ${accentCls}">
          <button type="button" class="turn-head" data-toggle-turn="${esc(turn.turnId)}" aria-expanded="${isOpen}">
            <span class="section-title">
              ${iconChevron(isOpen)}
              <span>第 ${sel.turns.length - tIdx} 轮执行</span>
              ${turnTok ? `<span class="token-pill" title="Codex 本轮消耗：${esc(turnTok.detail)}">${esc(turnTok.short)} tok</span>` : ""}
              ${turn.failedCommandCount > 0 ? `<span class="tab-count tab-count-err">${turn.failedCommandCount} 失败</span>` : ""}
              ${turn.commands.length > 0 ? `<span class="section-sub">${turn.commands.length} 命令</span>` : ""}
            </span>
            <span class="section-sub mono">${esc(rightMeta)}</span>
          </button>
          ${isOpen ? `
            <div class="turn-body">
              ${turnTok ? `<div class="token-bar"><span>本轮消耗 <strong>${esc(turnTok.short)}</strong></span><span>· ${esc(turnTok.detail)}</span>${turnTok.ctxLabel ? `<span>· ${esc(turnTok.ctxLabel)}</span>` : ""}</div>` : ""}
              ${turn.error ? `<div class="banner banner-err"><div class="banner-title">轮次错误</div><div class="banner-body">${esc(turn.error)}</div></div>` : ""}

              ${cmds.length > 0 ? `
                <div>
                  <div class="sublabel">命令执行 (${cmds.length})</div>
                  <div class="cmd-group">
                    ${cmds
                      .map((cmd, cIdx) => {
                        const failed = isCommandFailed(cmd);
                        const cmdKey = `${turn.turnId}:${cmd.id || cIdx}`;
                        const outOpen = expandedCmds.has(cmdKey) || (failed && !collapsedSections.has(`cmd-closed:${cmdKey}`));
                        const dotCls = failed ? "cmd-dot-err" : (cmd.status === "inProgress" ? "cmd-dot-run" : "");
                        return `<div class="hairline-row cmd-item ${failed ? "cmd-failed" : ""}">
                          <div class="cmd-row ${failed ? "cmd-failed-row" : ""}" data-toggle-cmd="${esc(cmdKey)}">
                            <span class="cmd-dot ${dotCls}"></span>
                            <span class="cmd-code" title="${esc(cmd.command)}">$ ${esc(cmd.command || "(command)")}</span>
                            ${failed && cmd.exitCode !== null ? `<span class="cmd-exit-err">exit ${cmd.exitCode}</span>` : ""}
                            ${cmd.durationMs !== null ? `<span class="cmd-meta">${esc(fmtDuration(cmd.durationMs))}</span>` : ""}
                            ${canUpdateContext && failed ? `<button type="button" class="btn btn-xs btn-ghost" data-quote-cmd="${tIdx}:${cIdx}" title="将该失败命令和输出附到左侧输入框">带入左侧</button>` : ""}
                          </div>
                          ${outOpen && cmd.outputTail ? `<pre class="mono-box mono-box-flush" data-scroll-key="cmd:${esc(cmdKey)}">${esc(cmd.outputTail)}</pre>` : ""}
                        </div>`;
                      })
                      .join("")}
                  </div>
                </div>
              ` : ""}

              ${!onlyFailedCmds && turn.agentSummary ? `
                <div>
                  <div class="sublabel">Codex 结论</div>
                  <div class="md-prose">${renderSafeMarkdown(turn.agentSummary)}</div>
                </div>
              ` : ""}

              ${!onlyFailedCmds && turn.reasoningSummary ? `
                <div>
                  <div class="sublabel">推理要点</div>
                  <div class="reasoning-box md-prose" data-scroll-key="reason:${esc(turn.turnId)}">${renderSafeMarkdown(turn.reasoningSummary)}</div>
                </div>
              ` : ""}

              ${!onlyFailedCmds && turn.userPrompt ? `
                <div>
                  <button type="button" class="btn btn-xs btn-ghost" data-toggle-prompt="${esc(turn.turnId)}" aria-expanded="${promptOpen}">
                    ${iconChevron(promptOpen)}
                    <span>${promptOpen ? "收起派发指令" : "查看派发指令"}</span>
                  </button>
                  ${promptOpen ? `<div class="turn-prompt" style="margin-top:5px">${esc(turn.userPrompt)}</div>` : ""}
                </div>
              ` : ""}
            </div>
          ` : ""}
        </article>
      `;
    })
    .filter(Boolean);

  return `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 2px 0">
      <span class="sublabel" style="margin:0">Codex 执行记录 (${sel.turns.length} 轮)</span>
      ${failedTotal > 0 ? `
        <div class="filter-inline">
          <button type="button" class="filter-chip ${!onlyFailedCmds ? "active" : ""}" data-cmd-filter="all">全部</button>
          <button type="button" class="filter-chip ${onlyFailedCmds ? "active" : ""}" data-cmd-filter="failed">仅看失败 (${failedTotal})</button>
        </div>
      ` : ""}
    </div>
    ${cards.length ? cards.join("") : `<section class="section"><div class="section-body"><div class="muted">当前轮次没有失败命令 ✓</div></div></section>`}
  `;
}

function renderTechDrawer(sel: PanelSelected): string {
  const roots = sel.sandbox.writableRoots.length ? sel.sandbox.writableRoots.join("\n") : "(只读，无写权限)";
  const effortLabel =
    sel.effectiveEffort && sel.threadEffort && sel.effectiveEffort !== sel.threadEffort
      ? `${sel.threadEffort} → ${sel.effectiveEffort}`
      : (sel.effectiveEffort ?? sel.threadEffort ?? "默认");
  const latestTok = summarizeTokenUsage(sel.tokenUsage);
  const totalTok = sel.tokenUsage?.total?.totalTokens ? fmtTokens(sel.tokenUsage.total.totalTokens) : null;
  const tokSummary = [
    latestTok ? `最近一轮 ${latestTok.short}` : "",
    totalTok ? `累计 ${totalTok}` : "",
    latestTok?.ctxLabel ?? "",
  ].filter(Boolean).join(" · ");
  return `
    <div class="env-drawer">
      <div class="env-kv"><span class="env-k">任务号</span><span class="env-v">${esc(sel.task)} · seq #${sel.seq} · 评审修改 ${sel.fixes}/${sel.maxFixes}</span></div>
      <div class="env-kv"><span class="env-k">推理强度</span><span class="env-v">${esc(effortLabel)}</span></div>
      ${tokSummary ? `<div class="env-kv"><span class="env-k">Codex 消耗</span><span class="env-v">${esc(tokSummary)}</span></div>` : ""}
      <div class="env-kv"><span class="env-k">工作目录</span><span class="env-v">${esc(sel.worktree)}</span></div>
      ${sel.branch ? `<div class="env-kv"><span class="env-k">Git 分支</span><span class="env-v">${esc(sel.branch)}</span></div>` : ""}
      <div class="env-kv"><span class="env-k">沙箱边界</span><span class="env-v">${esc(sel.sandbox.mode)} · 网络=${sel.sandbox.networkAccess ? "已允许联网" : "已断网"}</span></div>
      <div class="env-kv"><span class="env-k">可写目录</span><span class="env-v" style="white-space:pre-wrap">${esc(roots)}</span></div>
      ${sel.currentRevision || sel.revision ? `<div class="env-kv"><span class="env-k">版本摘要</span><span class="env-v">${esc((sel.currentRevision ?? sel.revision ?? "").slice(0, 28))}…${sel.revisionChanged ? " (相对记录已变更)" : ""}</span></div>` : ""}
      ${sel.threadId ? `<div class="env-kv"><span class="env-k">Codex 线程</span><span class="env-v">${esc(sel.threadId)}</span></div>` : ""}
    </div>
  `;
}

function captureScrollState(): { winY: number; boxes: Map<string, { top: number; left: number; atBottom: boolean }> } {
  const boxes = new Map<string, { top: number; left: number; atBottom: boolean }>();
  rootEl.querySelectorAll<HTMLElement>("[data-scroll-key]").forEach((el) => {
    const key = el.dataset.scrollKey;
    if (!key) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
    boxes.set(key, { top: el.scrollTop, left: el.scrollLeft, atBottom });
  });
  return { winY: window.scrollY, boxes };
}

function restoreScrollState(state: { winY: number; boxes: Map<string, { top: number; left: number; atBottom: boolean }> }): void {
  rootEl.querySelectorAll<HTMLElement>("[data-scroll-key]").forEach((el) => {
    const key = el.dataset.scrollKey;
    if (!key) return;
    const prev = state.boxes.get(key);
    const stickBottom = el.dataset.scrollStick === "bottom";
    if (!prev) {
      if (stickBottom) el.scrollTop = el.scrollHeight;
      return;
    }
    if (stickBottom && prev.atBottom) {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTop = prev.top;
    }
    el.scrollLeft = prev.left;
  });
  if (window.scrollY !== state.winY) {
    window.scrollTo(0, state.winY);
  }
}

function render(updateFingerprint = false): void {
  const scrollSnap = captureScrollState();
  if (updateFingerprint && payload) {
    lastRenderedFingerprint = computePayloadFingerprint(payload);
  }

  if (!payload) {
    rootEl.innerHTML = `
      <div class="empty-state">
        <div class="brand">${iconBrand("load")}</div>
        <div class="empty-title">CodeBaton</div>
        <div class="muted">正在连接只读任务视图…</div>
      </div>
    `;
    return;
  }

  if (payload.empty || !payload.selected) {
    rootEl.innerHTML = `
      <header class="topbar" style="padding-bottom:8px">
        <div class="topbar-row">
          <span class="brand">${iconBrand("hdr")}</span>
          <strong style="flex:1;font-size:12.5px">CodeBaton</strong>
          <button type="button" class="btn btn-icon" id="btn-refresh" title="刷新" ${refreshing ? "disabled" : ""}>${iconRefresh(refreshing)}</button>
        </div>
      </header>
      <main class="main">
        <div class="empty-state">
          <div class="brand">${iconBrand("empty")}</div>
          <div class="empty-title">CodeBaton · 双端协同监视台</div>
          <div class="empty-steps">
            <div><strong>做什么：</strong>在右侧只读查看 Codex 干活现场、结论与代码改动（永不抢占 Codex 桌面端写锁）。</div>
            <div><strong>怎么开始：</strong>在左侧对话说「和 Codex 一起做某需求」，或说「绑定我在 Codex 里改完的会话」。</div>
            <div><strong>怎么配合：</strong>左侧聊方案与 Review 决策，右侧随时点开源码核对或一键带回左侧。</div>
          </div>
          <button type="button" class="btn btn-info" id="btn-empty-refresh" ${refreshing ? "disabled" : ""}>重新检查任务</button>
        </div>
      </main>
    `;
    renderToastOnly();
    return;
  }

  const sel = payload.selected;
  const failedTotal = sel.turns.reduce((acc, t) => acc + t.failedCommandCount, 0);
  const fileCount = sel.workspaceDiff?.files.length ?? 0;
  const activeTaskIndices = payload.tasks
    .map((t, idx) => ({ t, idx }))
    .filter(({ t }) => t.state !== "closed");
  const runningCount = activeTaskIndices.filter(({ t }) => t.isLiveHosted || t.state === "running").length;
  const activeStripHtml =
    activeTaskIndices.length >= 2
      ? `<div class="active-strip" role="navigation" aria-label="并行中的协同任务">
          ${runningCount >= 2 ? `<span class="warn-pill pill-info">${runningCount} 个并行中</span>` : ""}
          ${activeTaskIndices
            .map(({ t, idx }) => {
              const isSel = taskKeyOf(t.repo, t.task) === taskKeyOf(sel.repo, sel.task);
              const isRun = t.isLiveHosted || t.state === "running";
              const dotHtml = isRun
                ? `<span class="pulse-dot" style="color:var(--cb-info-fg)"></span>`
                : `<span class="active-dot ${t.state === "passed" ? "active-dot-ok" : t.state === "review" || t.state === "paused" ? "active-dot-warn" : ""}"></span>`;
              const label = t.title && t.title !== t.task ? t.title : t.task;
              return `<button type="button" class="active-chip ${isSel ? "selected" : ""}" data-pick-task="${idx}" title="${esc(`${t.task} · ${label} (${stateOptionLabel(t.state)})`)}">
                ${dotHtml}
                <span class="active-chip-label">${esc(label)}</span>
              </button>`;
            })
            .join("")}
        </div>`
      : "";

  let bodyHtml = "";
  if (activeTab === "overview") {
    bodyHtml = `
      ${renderStatusGuideCard(sel)}
      ${sel.codexReadError ? `<div class="banner banner-warn"><div class="banner-title">Codex 线程暂时无法读取（本地状态与 Git 改动仍可正常查看）</div><div class="banner-body">${esc(sel.codexReadError)}</div></div>` : ""}
      ${sel.needsReconcile ? `<div class="banner banner-info"><div class="banner-title">Codex 本轮已结束（${esc(sel.turnStatus)}）</div><div class="banner-body">任务仍停留在运行中状态，可点击下方按钮立即安全收敛。</div><div class="banner-actions"><button type="button" class="btn btn-xs btn-info" id="btn-reconcile" ${reconciling ? "disabled" : ""}>${reconciling ? "收敛中…" : "立即收敛状态"}</button></div></div>` : ""}
      ${renderPendingIssuesCard(sel)}
      ${sel.live ? renderLiveCard(sel.live) : ""}
      ${sel.plan ? renderPlanCard(sel.plan) : ""}
      ${renderLatestConclusionCard(sel)}
      ${renderFilesListCard(sel, 5)}
      ${renderBatonTimelineCard(sel, 3)}
    `;
  } else if (activeTab === "changes") {
    bodyHtml = `
      ${sel.revisionChanged ? `<div class="banner banner-warn"><div class="banner-title">工作区代码相对上次评审检查点已有新改动</div><div class="banner-body">左侧提交 Review 前会按最新代码重新校验。</div></div>` : ""}
      ${renderFilesListCard(sel)}
    `;
  } else {
    bodyHtml = `
      ${renderBatonTimelineCard(sel)}
      ${renderHistoryTurns(sel)}
    `;
  }

  rootEl.innerHTML = `
    <header class="topbar">
      <div class="topbar-row">
        <span class="brand" title="CodeBaton">${iconBrand("hdr")}</span>
        <select class="task-select" id="task-switcher" aria-label="切换协同任务">
          ${payload.tasks
            .map((t) => {
              const key = taskKeyOf(t.repo, t.task);
              const isSel = key === taskKeyOf(sel.repo, sel.task);
              const dot = t.isLiveHosted || t.state === "running" ? "● " : t.state === "closed" ? "○ " : "◆ ";
              const titleText = t.title && t.title !== t.task ? `${t.title}` : t.task;
              return `<option value="${esc(key)}" ${isSel ? "selected" : ""}>${esc(`${dot}${titleText} · ${stateOptionLabel(t.state)}`)}</option>`;
            })
            .join("")}
        </select>
        <button type="button" class="btn btn-icon" id="btn-refresh" title="立即只读刷新" ${refreshing ? "disabled" : ""}>${iconRefresh(refreshing)}</button>
        <button type="button" class="btn btn-xs ${envDrawerOpen ? "btn-info" : "btn-ghost"}" id="btn-env-drawer" aria-expanded="${envDrawerOpen}" title="查看任务号、目录、沙箱边界与技术参数">
          <span>详情</span>${iconChevron(envDrawerOpen)}
        </button>
      </div>

      ${activeStripHtml}

      ${envDrawerOpen ? renderTechDrawer(sel) : ""}

      <div class="tabbar-row">
        <div class="tabs" role="tablist">
          <button type="button" role="tab" aria-selected="${activeTab === "overview"}" class="tab ${activeTab === "overview" ? "active" : ""}" data-tab="overview">概览</button>
          <button type="button" role="tab" aria-selected="${activeTab === "changes"}" class="tab ${activeTab === "changes" ? "active" : ""}" data-tab="changes">改动${fileCount > 0 ? `<span class="tab-count">${fileCount}</span>` : ""}</button>
          <button type="button" role="tab" aria-selected="${activeTab === "history"}" class="tab ${activeTab === "history" ? "active" : ""}" data-tab="history">记录${failedTotal > 0 ? `<span class="tab-count tab-count-err">${failedTotal} 失败</span>` : (sel.batonRuns.length > 0 ? `<span class="tab-count">${sel.batonRuns.length}</span>` : "")}</button>
        </div>

        <div class="actions-row">
          ${canUpdateContext ? `<button type="button" class="btn btn-xs btn-info" id="btn-quote-task" title="将当前任务进展、失败命令和改动文件附到左侧输入框，方便直接向 Gemini 提问">带入左侧对话</button>` : ""}
        </div>
      </div>
    </header>

    <main class="main">${bodyHtml}</main>

    <footer class="footer">
      <span class="mono" title="${esc(sel.worktree)}">${esc(sel.worktree.split("/").slice(-2).join("/"))}</span>
      <span>只读监视 · <span id="footer-updated-at">${esc(formatRunTimestamp(payload.generatedAt) || "--:--:--")}</span></span>
    </footer>
  `;

  restoreScrollState(scrollSnap);
  renderToastOnly();
}

/* Single delegated event listeners on rootEl */
rootEl.addEventListener("change", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (target?.id === "task-switcher") {
    const switcher = target as HTMLSelectElement;
    const val = switcher.value;
    const idx = val.indexOf("\0");
    if (idx > 0) {
      selectedKey = val;
      confirmPauseOpen = false;
      switcher.blur();
      void refreshDetail({ repo: val.slice(0, idx), task: val.slice(idx + 1) });
    }
  }
});

rootEl.addEventListener("input", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (target?.id === "steer-input") {
    steerDraft = (target as HTMLInputElement).value;
  }
});

rootEl.addEventListener("keydown", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (target?.id === "steer-input" && ev.key === "Enter" && !ev.isComposing) {
    ev.preventDefault();
    void triggerSteer();
  }
});

rootEl.addEventListener("focusout", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (target?.id === "task-switcher" || target?.id === "steer-input" || target?.id === "pending-copy-box") {
    window.setTimeout(flushDeferredPayload, 80);
  }
});

document.addEventListener("selectionchange", () => {
  if (deferredPayload && !isUserInteracting()) {
    window.setTimeout(flushDeferredPayload, 120);
  }
});

rootEl.addEventListener("click", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (!target) return;

  const btn = target.closest<HTMLElement>("button, a[data-open-url], [data-toggle-cmd]");
  if (!btn) return;

  if (btn.dataset.openMdFile) {
    void openFileInSidePane(btn.dataset.openMdFile);
    return;
  }

  if (btn.dataset.openUrl) {
    ev.preventDefault();
    const url = btn.dataset.openUrl;
    void app.openLink({ url }).catch(() => {
      window.open(url, "_blank", "noopener,noreferrer");
    });
    return;
  }

  if (btn.id === "btn-refresh" || btn.id === "btn-empty-refresh") {
    void refreshDetail();
    return;
  }
  if (btn.id === "btn-auto") {
    autoRefresh = !autoRefresh;
    render();
    syncTimers();
    showToast(autoRefresh ? "已恢复运行中每 2 秒自动同步" : "已暂停自动刷新，可手动点击刷新");
    return;
  }
  if (btn.id === "btn-env-drawer") {
    envDrawerOpen = !envDrawerOpen;
    render();
    return;
  }
  if (btn.id === "btn-quote-task") {
    const sel = payload?.selected;
    if (!sel) return;
    void attachContextToChat(
      `CodeBaton: ${sel.task}`,
      `${sel.title} (${stateOptionLabel(sel.state)})`,
      buildTaskContextSummary(sel),
    );
    return;
  }
  if (btn.id === "btn-pause-ask") {
    confirmPauseOpen = true;
    render();
    return;
  }
  if (btn.id === "btn-pause-cancel") {
    confirmPauseOpen = false;
    render();
    return;
  }
  if (btn.id === "btn-pause-confirm") {
    void triggerPause();
    return;
  }
  if (btn.id === "btn-close-ask") {
    confirmCloseOpen = true;
    render();
    return;
  }
  if (btn.id === "btn-close-cancel") {
    confirmCloseOpen = false;
    render();
    return;
  }
  if (btn.id === "btn-close-confirm") {
    void triggerCloseTask();
    return;
  }
  if (btn.id === "btn-reconcile") {
    void triggerReconcile();
    return;
  }
  if (btn.id === "btn-steer-send") {
    void triggerSteer();
    return;
  }
  if (btn.id === "btn-copy-pending") {
    const sel = payload?.selected;
    if (sel) void copyPendingIssues(sel);
    return;
  }
  if (btn.id === "btn-quote-pending") {
    const sel = payload?.selected;
    if (sel && sel.pendingIssues?.length) {
      void attachContextToChat(
        `待修复清单: ${sel.task}`,
        `${sel.pendingIssues.length} 项待修阻断问题`,
        buildPendingIssuesMarkdown(sel),
      );
    }
    return;
  }

  if (btn.dataset.pickTask !== undefined) {
    const picked = payload?.tasks[Number(btn.dataset.pickTask)];
    if (picked) {
      selectedKey = taskKeyOf(picked.repo, picked.task);
      confirmPauseOpen = false;
      void refreshDetail({ repo: picked.repo, task: picked.task });
    }
    return;
  }

  if (btn.dataset.tab || btn.dataset.switchTab) {
    const nextTab = (btn.dataset.tab ?? btn.dataset.switchTab) as ViewTab;
    activeTab = nextTab;
    window.scrollTo(0, 0);
    render();
    return;
  }

  if (btn.dataset.cmdFilter) {
    onlyFailedCmds = btn.dataset.cmdFilter === "failed";
    render();
    return;
  }

  if (btn.dataset.toggleSection) {
    const id = btn.dataset.toggleSection;
    if (collapsedSections.has(id)) collapsedSections.delete(id);
    else collapsedSections.add(id);
    render();
    return;
  }

  if (btn.dataset.toggleTurn) {
    const turnId = btn.dataset.toggleTurn;
    const isFirst = payload?.selected?.turns[0]?.turnId === turnId;
    const currentlyOpen = expandedTurns.has(turnId) || (isFirst && !collapsedTurns.has(turnId));
    if (currentlyOpen) {
      expandedTurns.delete(turnId);
      collapsedTurns.add(turnId);
    } else {
      collapsedTurns.delete(turnId);
      expandedTurns.add(turnId);
    }
    render();
    return;
  }

  if (btn.dataset.togglePrompt) {
    const turnId = btn.dataset.togglePrompt;
    if (expandedPrompts.has(turnId)) expandedPrompts.delete(turnId);
    else expandedPrompts.add(turnId);
    render();
    return;
  }

  if (btn.dataset.quoteCmd) {
    const [tIdxStr, cIdxStr] = btn.dataset.quoteCmd.split(":");
    const sel = payload?.selected;
    const turn = sel?.turns[Number(tIdxStr)];
    const cmds = onlyFailedCmds ? turn?.commands.filter(isCommandFailed) : turn?.commands;
    const cmd = cmds?.[Number(cIdxStr)];
    if (!sel || !turn || !cmd) return;
    const body = [
      `# CodeBaton 失败命令 [${sel.task}]`,
      `- 命令: \`${cmd.command}\``,
      `- 退出码: ${cmd.exitCode ?? cmd.status}`,
      cmd.outputTail ? `\n\`\`\`\n${cmd.outputTail}\n\`\`\`` : "",
    ].join("\n");
    void attachContextToChat(`失败命令: ${cmd.command.slice(0, 28)}`, cmd.command, body);
    return;
  }

  if (btn.dataset.toggleCmd) {
    const key = btn.dataset.toggleCmd;
    const closedMarker = `cmd-closed:${key}`;
    const isFailed = btn.closest(".cmd-item")?.classList.contains("cmd-failed") ?? false;
    const currentlyOpen = expandedCmds.has(key) || (isFailed && !collapsedSections.has(closedMarker));
    if (currentlyOpen) {
      expandedCmds.delete(key);
      collapsedSections.add(closedMarker);
    } else {
      collapsedSections.delete(closedMarker);
      expandedCmds.add(key);
    }
    render();
    return;
  }

  if (btn.dataset.openFile !== undefined) {
    const f = payload?.selected?.workspaceDiff?.files[Number(btn.dataset.openFile)];
    if (f?.absPath) void openFileInSidePane(f.absPath);
    return;
  }

  if (btn.dataset.toggleDiff !== undefined) {
    const sel = payload?.selected;
    const f = sel?.workspaceDiff?.files[Number(btn.dataset.toggleDiff)];
    if (!sel || !f) return;
    if (expandedDiffs.has(f.absPath)) {
      expandedDiffs.delete(f.absPath);
      render();
    } else {
      expandedDiffs.add(f.absPath);
      const cacheKey = fullDiffCacheKey(sel, f.absPath);
      const cached = fullDiffCache.get(cacheKey);
      const hasValidFull = cached && cached.revisionKey === currentRevisionKey(sel);
      render();
      if (!f.diffPreview && !hasValidFull) {
        void loadFullFileDiff(sel, f);
      }
    }
    return;
  }

  if (btn.dataset.loadFullDiff !== undefined) {
    const sel = payload?.selected;
    const f = sel?.workspaceDiff?.files[Number(btn.dataset.loadFullDiff)];
    if (sel && f) void loadFullFileDiff(sel, f);
    return;
  }

  if (btn.dataset.quoteFile !== undefined) {
    const sel = payload?.selected;
    const f = sel?.workspaceDiff?.files[Number(btn.dataset.quoteFile)];
    if (!sel || !f) return;
    const cacheKey = fullDiffCacheKey(sel, f.absPath);
    const cached = fullDiffCache.get(cacheKey);
    const diffText = cached && cached.revisionKey === currentRevisionKey(sel) ? cached.diff : f.diffPreview;
    const body = [
      `# CodeBaton 文件差异 [${sel.task}] ${f.path}`,
      `- 绝对路径: ${f.absPath}`,
      `- 变更: [${f.status}] +${f.added ?? "?"}/-${f.deleted ?? "?"}`,
      diffText ? `\n\`\`\`diff\n${diffText}\n\`\`\`` : "",
    ].join("\n");
    void attachContextToChat(`文件差异: ${f.path.split("/").pop() ?? f.path}`, f.path, body);
  }
});

function applyHostContext(ctx: ReturnType<App["getHostContext"]>): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

app.ontoolinput = () => {
  if (!hasReceivedInitialResult) render();
};

app.ontoolresult = (result) => {
  hasReceivedInitialResult = true;
  const parsed = parseToolPayload(result as { structuredContent?: unknown; content?: Array<{ type: string; text?: string }> });
  if (parsed) {
    applyIncomingPayload(parsed, { forceRender: true });
    if (parsed.selected?.diffDeferred) {
      void refreshDetail({ repo: parsed.selected.repo, task: parsed.selected.task, silent: true });
    }
  } else {
    void refreshDetail();
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function boot(): Promise<void> {
  try {
    await app.connect();
    applyHostContext(app.getHostContext());
    canUpdateContext = Boolean(app.getHostCapabilities()?.updateModelContext);
    render();
    window.setTimeout(() => {
      if (!hasReceivedInitialResult) {
        void refreshDetail();
      }
    }, 600);
  } catch (err) {
    rootEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">CodeBaton 初始化失败</div>
        <div class="muted">${esc(err instanceof Error ? err.message : String(err))}</div>
      </div>
    `;
  }
}

void boot();

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CodexAppServerClient, type CodexClient } from "./codex/app-server-client.js";
import { loadConfig, resolveDataDir } from "./config.js";
import { computeRevision, inspectWorkspace } from "./git.js";
import { describeSandboxCapabilities, parseSandboxConfig, readCodexThreadProgress, type SandboxCapabilities, type summarizeTurn } from "./status.js";
import { readLatestRunReadOnly, readTasksReadOnly, TaskStore, type ReviewKind, type RunActor, type RunRecord } from "./store.js";

const WRITE_ACTIONS = new Set(["implement", "resume", "fix", "checkpoint"]);

function writeActorsSinceLastPass(runs: RunRecord[]): Set<string> {
  let start = 0;
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i]!;
    if (r.action === "review" && r.status === "completed" && r.summary?.startsWith("pass:")) {
      start = i + 1;
      break;
    }
  }
  const actors = new Set<string>();
  for (let i = start; i < runs.length; i++) {
    const r = runs[i]!;
    if (WRITE_ACTIONS.has(r.action) && r.status !== "failed" && r.status !== "blocked") {
      actors.add(r.actor);
    }
  }
  return actors;
}

function parseIntArg(val: string | undefined, name: string): number {
  if (val === undefined) throw Error(`缺少必需参数 --${name}。`);
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0) throw Error(`参数 --${name} 必须是非负整数。`);
  return n;
}

function parseActor(val: string | undefined, allowHuman = false): RunActor {
  if (val === "codex" || val === "gemini") return val;
  if (allowHuman && val === "human") return val;
  throw Error(`参数 --actor 必须是 ${allowHuman ? "codex|gemini|human" : "codex|gemini"}。`);
}

const KNOWN_COMMANDS = new Set(["status", "watch", "takeover", "checkpoint", "review", "pause", "doctor"]);

function parseNodeVersion(v: string): [number, number] {
  const [maj = "0", min = "0"] = v.replace(/^v/, "").split(".");
  return [Number(maj), Number(min)];
}

function tryExecVersion(bin: string, args: string[]): { ok: boolean; output: string } {
  try {
    return {
      ok: true,
      output: execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 }).trim(),
    };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  offline?: boolean;
  createClient?: () => Pick<CodexClient, "accountRead" | "getServerInfo" | "close">;
  nodeVersion?: string;
  platform?: string;
}

export async function runDoctor(options: DoctorOptions = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const [maj, min] = parseNodeVersion(nodeVersion);
  const nodeOk = maj > 22 || (maj === 22 && min >= 18);

  const hints: string[] = [];
  if (platform !== "darwin") hints.push("当前版本仅针对 macOS 适配与验证。");
  if (!nodeOk) hints.push(`需要 Node.js 22.18+（当前 ${nodeVersion}）。`);

  const gitCheck = tryExecVersion("git", ["--version"]);
  if (!gitCheck.ok) hints.push("未检测到 git，请先安装 Xcode Command Line Tools 或 Git。");

  const cfg = loadConfig();
  const codexCheck = tryExecVersion(cfg.codexBin, ["--version"]);
  if (!codexCheck.ok) {
    hints.push("未找到可用的 codex 可执行文件，请安装 ChatGPT / Codex 桌面端或通过 AGY_CODEX_BIN 指定路径。");
  }

  let dataDir: string | null = null;
  let dbPath: string | null = null;
  let dbExists = false;
  try {
    dataDir = resolveDataDir(env, home);
    dbPath = join(dataDir, "bridge.sqlite");
    dbExists = existsSync(dbPath);
  } catch (err) {
    hints.push(err instanceof Error ? err.message : String(err));
  }

  const globalManifest = join(home, ".gemini", "config", "plugins", "codebaton", "plugin.json");
  const globalInstalled = existsSync(globalManifest);

  let appServer: { checked: boolean; connected: boolean; loggedIn: boolean; userAgent?: string; accountType?: string; error?: string } = {
    checked: false,
    connected: false,
    loggedIn: false,
  };

  if (!options.offline && codexCheck.ok) {
    appServer.checked = true;
    const client = options.createClient ? options.createClient() : new CodexAppServerClient(cfg);
    try {
      const res = await client.accountRead({ refreshToken: false });
      const acct = res.account && typeof res.account === "object" ? (res.account as Record<string, unknown>) : null;
      appServer = {
        checked: true,
        connected: true,
        loggedIn: Boolean(acct),
        userAgent: client.getServerInfo().userAgent,
        ...(typeof acct?.type === "string" ? { accountType: acct.type } : {}),
      };
      if (!acct) hints.push("Codex App Server 已连通，但尚未登录，请先在 ChatGPT / Codex 桌面端登录账号。");
    } catch (err) {
      appServer = {
        checked: true,
        connected: false,
        loggedIn: false,
        error: err instanceof Error ? err.message : String(err),
      };
      hints.push("无法连接 codex app-server，请确认已安装最新版 ChatGPT / Codex 桌面端。");
    } finally {
      await client.close();
    }
  }

  const ok =
    platform === "darwin" &&
    nodeOk &&
    gitCheck.ok &&
    codexCheck.ok &&
    Boolean(dataDir) &&
    (options.offline ? true : appServer.connected && appServer.loggedIn);

  return {
    ok,
    platform,
    node: { ok: nodeOk, version: nodeVersion, required: ">=22.18" },
    git: { ok: gitCheck.ok, version: gitCheck.ok ? gitCheck.output : null },
    codex: { ok: codexCheck.ok, bin: cfg.codexBin, version: codexCheck.ok ? codexCheck.output : null },
    appServer,
    storage: { dataDir, dbPath, dbExists },
    globalPlugin: { installed: globalInstalled, path: globalInstalled ? join(home, ".gemini", "config", "plugins", "codebaton") : null },
    hints,
  };
}

export interface WatchTurnSummary extends ReturnType<typeof summarizeTurn> {
  turnId: string;
  status: string;
}

export interface WatchSnapshot {
  task: string;
  title?: string;
  state: string;
  worktree: string;
  branch?: string | null;
  writer?: string | null;
  seq?: number;
  fixes?: number;
  reviewKind?: string | null;
  threadId?: string | null;
  threadUrl?: string;
  threadEffort?: string | null;
  sandbox?: SandboxCapabilities;
  pendingRun?: RunRecord | null;
  lastRunStatus?: string | null;
  lastRunSummary?: string | null;
  lastTurn?: string | null;
  turnStatus?: string | null;
  changedSinceCheckpoint?: boolean;
  revisionChanged?: boolean;
  turns?: WatchTurnSummary[];
  error?: string;
}

export interface WatchOptions {
  task: string;
  cwd?: string;
  turns?: number;
  intervalMs?: number;
  once?: boolean;
  json?: boolean;
  maxIterations?: number;
  env?: NodeJS.ProcessEnv;
  createClient?: () => Pick<CodexClient, "threadRead" | "threadTurnsList" | "close">;
  write?: (chunk: string) => void;
  signal?: AbortSignal;
}

function clampInt(val: number | undefined, fallback: number, min: number, max: number): number {
  if (val === undefined || !Number.isFinite(val)) return fallback;
  return Math.min(Math.max(Math.trunc(val), min), max);
}

export function formatWatchSnapshot(snap: WatchSnapshot): string {
  const lines: string[] = [];
  if (snap.state === "unbound") {
    lines.push(`[${snap.task}] 状态：未绑定（工作区 ${snap.worktree}）`);
    return lines.join("\n");
  }
  const titlePart = snap.title && snap.title !== snap.task ? ` ${snap.title}` : "";
  const turnPart = snap.turnStatus ? ` | turn=${snap.turnStatus}` : "";
  lines.push(`[${snap.task}]${titlePart} | state=${snap.state} seq=${snap.seq ?? 0} writer=${snap.writer ?? "-"}${turnPart}`);
  const revPart = snap.revisionChanged ? "工作区已变化" : "工作区与检查点一致";
  lines.push(`目录：${snap.worktree}${snap.branch ? ` (${snap.branch})` : ""} | ${revPart}`);
  if (snap.threadId) {
    const effPart = snap.threadEffort ? ` | effort=${snap.threadEffort}` : "";
    lines.push(`Codex 线程：${snap.threadId}${effPart}（纯只读监控，不占写锁）`);
  } else {
    lines.push("模式：单端任务（未绑定 Codex 线程）");
  }
  if (snap.sandbox) {
    const extraPart = snap.sandbox.extraWritablePaths.length ? ` | extra=${snap.sandbox.extraWritablePaths.join(",")}` : "";
    lines.push(`沙箱：network=${snap.sandbox.networkAccess ? "full" : "off"}${extraPart}`);
  }
  if (snap.pendingRun) {
    lines.push(`待处理记录：seq=${snap.pendingRun.seq} action=${snap.pendingRun.action} status=${snap.pendingRun.status}`);
  } else if (snap.lastRunStatus && snap.lastRunStatus !== "completed") {
    lines.push(`上次运行状态：${snap.lastRunStatus}${snap.lastRunSummary ? ` — ${snap.lastRunSummary}` : ""}`);
  }
  if (snap.error) {
    lines.push(`读取提示：${snap.error}`);
  }
  for (const [idx, t] of (snap.turns ?? []).entries()) {
    lines.push("");
    lines.push(`--- 轮次 #${idx + 1} [${t.status}] ${t.turnId.slice(0, 8)} ---`);
    if (t.userPrompt) {
      lines.push(`指令：${t.userPrompt.replace(/\s+/g, " ")}`);
    }
    if (t.commands.length) {
      lines.push("命令：");
      for (const c of t.commands) {
        const meta: string[] = [c.status];
        if (c.exitCode !== null) meta.push(`exit=${c.exitCode}`);
        if (c.durationMs !== undefined) meta.push(`${(c.durationMs / 1000).toFixed(1)}s`);
        lines.push(`  - [${meta.join(", ")}] ${c.command}`);
        if (c.outputTail) {
          lines.push(`    输出尾段：${c.outputTail.replace(/\s+/g, " ")}`);
        }
      }
    }
    if (t.changedFiles.length) {
      lines.push(`改动文件（${t.changedFiles.length}）：${t.changedFiles.join(", ")}`);
    }
    if (t.agentSummary) {
      lines.push(`回复摘要：${t.agentSummary}`);
    }
    if (t.error) {
      lines.push(`轮次错误：${t.error}`);
    }
  }
  return lines.join("\n");
}

export async function runWatch(options: WatchOptions): Promise<WatchSnapshot> {
  const task = options.task.trim();
  if (!task) throw Error("缺少必需参数 --task。");
  const cwd = realpathSync(options.cwd || process.cwd());
  const env = options.env ?? process.env;
  const dbPath = join(resolveDataDir(env), "bridge.sqlite");
  const ws = inspectWorkspace(cwd);
  const summaryTurns = clampInt(options.turns, 3, 1, 10);
  const intervalMs = Math.max(50, options.intervalMs ?? 2000);
  const write = options.write ?? ((chunk: string) => { process.stdout.write(chunk); });
  const maxIterations = options.once ? 1 : (options.maxIterations ?? Number.POSITIVE_INFINITY);

  let client: Pick<CodexClient, "threadRead" | "threadTurnsList" | "close"> | null = null;
  let lastFingerprint = "";
  let lastSnapshot: WatchSnapshot = { task, state: "unbound", worktree: ws.worktree };

  try {
    for (let iter = 0; iter < maxIterations; iter++) {
      if (options.signal?.aborted) break;
      const matches = readTasksReadOnly(dbPath, task, new Set([ws.worktree, cwd]));
      let snap: WatchSnapshot;
      if (!matches.length) {
        snap = { task, state: "unbound", worktree: ws.worktree };
      } else if (matches.length !== 1) {
        throw Error("同一任务号命中了多个工作目录，请用 --cwd 缩小范围。");
      } else {
        const row = matches[0]!;
        const sandboxCfg = parseSandboxConfig(row.sandbox_config);
        const sandbox = describeSandboxCapabilities(row.worktree, sandboxCfg);
        const rev = row.revision ? computeRevision(row.worktree, row.base_sha, sandboxCfg.extraWritablePaths) : null;
        const revisionChanged = row.revision ? (!rev?.ok || rev.revision !== row.revision) : false;
        const latestRun = row.state !== "closed" ? readLatestRunReadOnly(dbPath, row.repo, row.task) : null;
        const pendingRun = latestRun && (latestRun.status === "pending" || latestRun.status === "unverified") ? latestRun : null;
        snap = {
          task: row.task,
          title: row.title,
          state: row.state,
          worktree: row.worktree,
          branch: row.branch,
          writer: row.writer,
          seq: row.seq,
          fixes: row.fixes,
          reviewKind: row.review_kind,
          threadId: row.thread_id,
          sandbox,
          pendingRun,
          lastRunStatus: latestRun?.status ?? null,
          lastRunSummary: latestRun && latestRun.status !== "completed" ? latestRun.summary : null,
          lastTurn: row.last_turn,
          revisionChanged,
        };
        if (row.thread_id) {
          if (!client) {
            client = options.createClient ? options.createClient() : new CodexAppServerClient(loadConfig());
          }
          try {
            const progress = await readCodexThreadProgress(client, {
              threadId: row.thread_id,
              projectId: row.project_id,
              worktree: row.worktree,
              expectedCwd: sandboxCfg.workspaceRoot,
              includeSummary: true,
              summaryTurns,
            });
            snap.threadUrl = `codex://threads/${progress.thread.id}`;
            snap.threadEffort = progress.thread.reasoningEffort ?? null;
            snap.lastTurn = progress.latest.id;
            snap.turnStatus = progress.latest.status ?? null;
            snap.changedSinceCheckpoint = row.last_turn !== null ? progress.latest.id !== row.last_turn : true;
            snap.turns = progress.recentTurns ?? (progress.lastTurnSummary
              ? [{ turnId: progress.latest.id, status: progress.latest.status ?? "unknown", ...progress.lastTurnSummary }]
              : []);
          } catch (err) {
            snap.error = err instanceof Error ? err.message : String(err);
          }
        }
      }

      lastSnapshot = snap;
      const fingerprint = JSON.stringify(snap);
      if (options.once || fingerprint !== lastFingerprint) {
        lastFingerprint = fingerprint;
        if (options.json) {
          write(`${JSON.stringify(snap, null, options.once ? 2 : 0)}\n`);
        } else {
          const prefix = !options.once && iter > 0 ? "\n==================== 更新 ====================\n" : "";
          write(`${prefix}${formatWatchSnapshot(snap)}\n`);
        }
      }

      if (iter + 1 >= maxIterations || options.signal?.aborted) break;
      await sleep(intervalMs, undefined, { signal: options.signal }).catch(() => {});
    }
    return lastSnapshot;
  } finally {
    if (client) await client.close();
  }
}

export function parseWatchArgs(args: string[]) {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      task: { type: "string" },
      cwd: { type: "string" },
      turns: { type: "string" },
      interval: { type: "string" },
      once: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const task = values.task?.trim();
  if (!task) throw Error("缺少必需参数 --task。");
  const turns = values.turns !== undefined ? parseIntArg(values.turns, "turns") : 3;
  if (turns < 1 || turns > 10) throw Error("参数 --turns 必须在 1 到 10 之间。");
  const intervalSec = values.interval !== undefined ? parseIntArg(values.interval, "interval") : 2;
  if (intervalSec < 1 || intervalSec > 30) throw Error("参数 --interval 必须在 1 到 30 秒之间。");
  return {
    task,
    cwd: values.cwd,
    turns,
    intervalMs: intervalSec * 1000,
    once: Boolean(values.once),
    json: Boolean(values.json),
  };
}

export function runCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    return {
      usage: "codebaton <doctor|watch|status|takeover|checkpoint|review|pause> [options]",
    };
  }
  if (!KNOWN_COMMANDS.has(cmd)) {
    throw Error(`未知子命令：${cmd}`);
  }
  if (cmd === "doctor") {
    throw Error("doctor 为异步命令，请通过 CLI 入口或 runDoctor() 调用。");
  }
  if (cmd === "watch") {
    throw Error("watch 为异步命令，请通过 CLI 入口或 runWatch() 调用。");
  }

  const { values } = parseArgs({
    args: rest,
    strict: true,
    options: {
      task: { type: "string" },
      cwd: { type: "string" },
      actor: { type: "string" },
      title: { type: "string" },
      brief: { type: "string" },
      summary: { type: "string" },
      evidence: { type: "string" },
      reason: { type: "string" },
      verdict: { type: "string" },
      kind: { type: "string" },
      revision: { type: "string" },
      state: { type: "string" },
      "expected-seq": { type: "string" },
      "request-id": { type: "string" },
    },
  });

  const task = values.task?.trim();
  if (!task) throw Error("缺少必需参数 --task。");
  const cwd = realpathSync(values.cwd || process.cwd());
  const dbPath = join(resolveDataDir(env), "bridge.sqlite");
  const ws = inspectWorkspace(cwd);

  if (cmd === "status") {
    const matches = readTasksReadOnly(dbPath, task, new Set([ws.worktree, cwd]));
    if (!matches.length) return { task, state: "unbound", worktree: ws.worktree };
    if (matches.length !== 1) throw Error("同一任务号命中了多个工作目录。");
    const row = matches[0]!;
    const sandboxCfg = parseSandboxConfig(row.sandbox_config);
    const sandbox = describeSandboxCapabilities(row.worktree, sandboxCfg);
    const rev = computeRevision(row.worktree, row.base_sha, sandboxCfg.extraWritablePaths);
    const latestRun = row.state !== "closed" ? readLatestRunReadOnly(dbPath, row.repo, row.task) : null;
    const pendingRun = latestRun && (latestRun.status === "pending" || latestRun.status === "unverified") ? latestRun : null;
    return {
      task: row.task,
      repo: row.repo,
      title: row.title,
      worktree: row.worktree,
      branch: row.branch,
      baseSha: row.base_sha,
      state: row.state,
      writer: row.writer,
      seq: row.seq,
      fixes: row.fixes,
      reviewKind: row.review_kind,
      geminiBound: row.gemini_id !== null,
      threadId: row.thread_id,
      lastTurn: row.last_turn,
      sandbox,
      ...(pendingRun ? { pendingRun } : {}),
      ...(latestRun && latestRun.status !== "completed" ? { lastRunStatus: latestRun.status, lastRunSummary: latestRun.summary } : {}),
      revision: row.revision,
      currentRevision: rev.ok ? rev.revision : null,
      revisionChanged: row.revision ? (!rev.ok || rev.revision !== row.revision) : false,
      brief: row.brief,
      evidence: row.evidence,
    };
  }

  const store = TaskStore.open(dbPath);
  try {
    const existing = store.getTask(ws.repo, task);
    const requestId = values["request-id"]?.trim() || randomUUID();

    if (cmd === "takeover") {
      const actor = parseActor(values.actor, false) as "codex" | "gemini";
      const sandboxCfg = parseSandboxConfig(existing?.sandbox_config);
      const rev = computeRevision(ws.worktree, existing?.base_sha ?? ws.headSha, sandboxCfg.extraWritablePaths);
      if (!existing) {
        const created = store.createTask({
          repo: ws.repo,
          task,
          title: values.title?.trim() || task,
          worktree: ws.worktree,
          branch: ws.branch,
          base_sha: ws.headSha,
          state: "ready",
          writer: actor,
          revision: rev.ok ? rev.revision : null,
          review_kind: "pending",
          brief: values.brief ?? null,
        });
        return {
          status: "taken_over",
          task: created.task,
          worktree: created.worktree,
          seq: created.seq,
          state: created.state,
          writer: created.writer,
          revision: created.revision,
        };
      }
      if (existing.state === "closed") throw Error(`任务 ${task} 已关闭。`);
      if (existing.worktree !== ws.worktree) throw Error("工作目录与已绑定任务不符。");
      const expectedSeq = parseIntArg(values["expected-seq"], "expected-seq");
      const reserved = store.reserveRun({
        repo: existing.repo,
        task: existing.task,
        expectedSeq,
        requestId,
        actor,
        action: "takeover",
        writer: actor,
        nextState: "ready",
        patch: {
          revision: rev.ok ? rev.revision : existing.revision,
          ...(values.brief !== undefined ? { brief: values.brief } : {}),
        },
      });
      if (reserved.duplicate) {
        return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, writer: reserved.task.writer };
      }
      const done = store.finishRun({
        repo: existing.repo,
        task: existing.task,
        seq: reserved.seq,
        status: "completed",
        summary: values.summary ?? `${actor} 单端接管`,
      });
      return {
        status: "taken_over",
        task: done.task.task,
        worktree: done.task.worktree,
        seq: done.task.seq,
        state: done.task.state,
        writer: done.task.writer,
        revision: done.task.revision,
      };
    }

    if (!existing) throw Error(`未找到任务 ${task}。`);
    if (existing.worktree !== ws.worktree) throw Error("工作目录与已绑定任务不符。");
    const expectedSeq = parseIntArg(values["expected-seq"], "expected-seq");

    if (cmd === "checkpoint") {
      const actor = parseActor(values.actor, false);
      const sandboxCfg = parseSandboxConfig(existing.sandbox_config);
      const rev = computeRevision(existing.worktree, existing.base_sha, sandboxCfg.extraWritablePaths);
      if (!rev.ok) throw Error(rev.reason);
      const nextState = values.state === "ready" ? "ready" : "review";
      const reserved = store.reserveRun({
        repo: existing.repo,
        task: existing.task,
        expectedSeq,
        requestId,
        actor,
        action: "checkpoint",
        writer: actor === "codex" || actor === "gemini" ? actor : null,
        nextState,
        patch: {
          revision: rev.revision,
          review_kind: "pending",
          ...(values.brief !== undefined ? { brief: values.brief } : {}),
          ...(values.evidence !== undefined ? { evidence: values.evidence } : {}),
        },
      });
      if (reserved.duplicate) {
        return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, revision: reserved.task.revision };
      }
      const done = store.finishRun({
        repo: existing.repo,
        task: existing.task,
        seq: reserved.seq,
        status: "completed",
        summary: values.summary ?? `checkpoint:${rev.revision}`,
      });
      return {
        status: "checkpointed",
        task: done.task.task,
        seq: done.task.seq,
        state: done.task.state,
        writer: done.task.writer,
        revision: done.task.revision,
      };
    }

    if (cmd === "pause") {
      const actor = parseActor(values.actor, true);
      const reserved = store.reserveRun({
        repo: existing.repo,
        task: existing.task,
        expectedSeq,
        requestId,
        actor,
        action: "pause",
        writer: null,
        nextState: "paused",
        allowWhileRunning: true,
      });
      if (reserved.duplicate) {
        return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, state: reserved.task.state };
      }
      const done = store.finishRun({
        repo: existing.repo,
        task: existing.task,
        seq: reserved.seq,
        status: "completed",
        summary: values.reason ?? "本地 CLI 暂停任务",
      });
      return {
        status: "paused",
        task: done.task.task,
        seq: done.task.seq,
        state: done.task.state,
        ...(existing.thread_id
          ? { note: "本地 CLI 仅将任务状态设为 paused，不会向正在运行的 Codex 轮次发送 turn/interrupt；如需中断远端轮次，请在 agy 中调用 task_pause。" }
          : {}),
      };
    }

    if (cmd === "review") {
      const actor = parseActor(values.actor, true);
      const verdict = values.verdict;
      if (verdict !== "pass" && verdict !== "unverified" && verdict !== "close") {
        throw Error("CLI review 的 --verdict 必须是 pass|unverified|close。");
      }
      if (verdict === "close") {
        if (existing.state === "running") throw Error("任务仍在运行中，请先暂停再关闭。");
        const reserved = store.reserveRun({
          repo: existing.repo,
          task: existing.task,
          expectedSeq,
          requestId,
          actor,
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
          summary: `close:${values.evidence ?? ""}`,
          taskPatch: values.evidence !== undefined ? { evidence: values.evidence } : undefined,
        });
        return { status: "closed", task: done.task.task, seq: done.task.seq, state: done.task.state };
      }

      if (verdict === "unverified") {
        const reserved = store.reserveRun({
          repo: existing.repo,
          task: existing.task,
          expectedSeq,
          requestId,
          actor,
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
          summary: `unverified:${values.evidence ?? "待验证"}`,
          taskPatch: {
            review_kind: "pending",
            ...(values.evidence !== undefined ? { evidence: values.evidence } : {}),
          },
        });
        return { status: "unverified", task: done.task.task, seq: done.task.seq, state: done.task.state, reviewKind: done.task.review_kind };
      }

      // verdict === "pass"
      const expectedRev = values.revision?.trim();
      if (!expectedRev) throw Error("pass 必须传入 --revision。");
      const sandboxCfg = parseSandboxConfig(existing.sandbox_config);
      const rev = computeRevision(existing.worktree, existing.base_sha, sandboxCfg.extraWritablePaths);
      if (!rev.ok) throw Error(rev.reason);
      if (rev.revision !== expectedRev) {
        throw Error(`工作区版本已变化（传入 ${expectedRev}，当前 ${rev.revision}），拒绝通过。`);
      }
      const reviewKind = (values.kind ?? (actor === "human" ? "human" : "self")) as ReviewKind;
      if (reviewKind !== "self" && reviewKind !== "independent" && reviewKind !== "human") {
        throw Error("--kind 必须是 self|independent|human。");
      }
      if (reviewKind === "independent") {
        const writers = writeActorsSinceLastPass(store.listRuns(existing.repo, existing.task));
        if (writers.has(actor)) {
          throw Error(`${actor} 已参与当前版本代码修改，不能标为 independent，请使用 self 或交由另一方/人工复核。`);
        }
      }
      const reserved = store.reserveRun({
        repo: existing.repo,
        task: existing.task,
        expectedSeq,
        requestId,
        actor,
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
        summary: `pass:${reviewKind}:${rev.revision}`,
        taskPatch: {
          revision: rev.revision,
          review_kind: reviewKind,
          ...(values.evidence !== undefined ? { evidence: values.evidence } : {}),
        },
      });
      return {
        status: "passed",
        task: done.task.task,
        seq: done.task.seq,
        state: done.task.state,
        revision: done.task.revision,
        reviewKind: done.task.review_kind,
      };
    }

    throw Error(`未知子命令：${cmd}`);
  } finally {
    store.close();
  }
}

const isEntrypoint = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  const args = process.argv.slice(2);
  if (args[0] === "doctor") {
    const offline = args.includes("--offline");
    runDoctor({ offline })
      .then((report) => {
        console.log(JSON.stringify(report, null, 2));
        if (!report.ok) process.exitCode = 1;
      })
      .catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      });
  } else if (args[0] === "watch") {
    try {
      const watchOpts = parseWatchArgs(args.slice(1));
      const ac = new AbortController();
      const onSig = () => ac.abort();
      process.once("SIGINT", onSig);
      process.once("SIGTERM", onSig);
      if (!watchOpts.once && !watchOpts.json) {
        process.stderr.write("正在只读监控任务进度（不占 Codex 写锁，按 Ctrl+C 退出）...\n");
      }
      runWatch({ ...watchOpts, signal: ac.signal })
        .catch((err) => {
          console.error(err instanceof Error ? err.message : String(err));
          process.exitCode = 1;
        })
        .finally(() => {
          process.off("SIGINT", onSig);
          process.off("SIGTERM", onSig);
        });
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  } else {
    try {
      console.log(JSON.stringify(runCli(args)));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  }
}

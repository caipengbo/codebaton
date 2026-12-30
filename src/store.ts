import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type TaskState = "ready" | "running" | "review" | "passed" | "paused" | "closed";
export type TaskWriter = "gemini" | "codex" | null;
export type ReviewKind = "pending" | "self" | "independent" | "human";
export type RunActor = "codex" | "gemini" | "human";
export type RunAction =
  | "analyze"
  | "implement"
  | "resume"
  | "fix"
  | "takeover"
  | "bind"
  | "pause"
  | "review"
  | "checkpoint"
  | "claim"
  | "reopen"
  | "steer";
export type RunStatus = "pending" | "running" | "completed" | "failed" | "interrupted" | "blocked" | "unverified";

export interface TaskRecord {
  repo: string;
  task: string;
  title: string;
  gemini_id: string | null;
  thread_id: string | null;
  project_id: string | null;
  worktree: string;
  branch: string;
  base_sha: string;
  state: TaskState;
  writer: TaskWriter;
  seq: number;
  fixes: number;
  last_turn: string | null;
  revision: string | null;
  review_kind: ReviewKind;
  brief: string | null;
  evidence: string | null;
  sandbox_config: string | null;
}

export interface RunRecord {
  repo: string;
  task: string;
  seq: number;
  request_id: string;
  actor: RunActor;
  action: RunAction;
  turn_id: string | null;
  status: RunStatus;
  summary: string | null;
  started_at: string | null;
  finished_at: string | null;
  token_usage: string | null;
}

export interface CreateTaskInput {
  repo: string;
  task: string;
  title: string;
  gemini_id?: string | null;
  thread_id?: string | null;
  project_id?: string | null;
  worktree: string;
  branch: string;
  base_sha: string;
  state?: TaskState;
  writer?: TaskWriter;
  last_turn?: string | null;
  revision?: string | null;
  review_kind?: ReviewKind;
  brief?: string | null;
  evidence?: string | null;
  sandbox_config?: string | null;
}

export interface TaskPatch {
  title?: string;
  gemini_id?: string | null;
  thread_id?: string | null;
  project_id?: string | null;
  branch?: string;
  base_sha?: string;
  state?: TaskState;
  writer?: TaskWriter;
  fixes?: number;
  last_turn?: string | null;
  revision?: string | null;
  review_kind?: ReviewKind;
  brief?: string | null;
  evidence?: string | null;
  sandbox_config?: string | null;
}

export interface ReserveRunInput {
  repo: string;
  task: string;
  expectedSeq: number;
  requestId: string;
  actor: RunActor;
  action: RunAction;
  writer?: TaskWriter;
  nextState?: TaskState;
  allowWhileRunning?: boolean;
  patch?: TaskPatch;
}

export interface ReserveRunResult {
  duplicate: boolean;
  seq: number;
  run: RunRecord;
  task: TaskRecord;
}

export interface FinishRunInput {
  repo: string;
  task: string;
  seq: number;
  status: RunStatus;
  turnId?: string | null;
  summary?: string | null;
  tokenUsage?: string | null;
  taskPatch?: TaskPatch;
}

export const MAX_FIX_ROUNDS = 10;

const TASKS_SCHEMA = `
CREATE TABLE tasks (
  repo TEXT NOT NULL,
  task TEXT NOT NULL,
  title TEXT NOT NULL,
  gemini_id TEXT,
  thread_id TEXT UNIQUE,
  project_id TEXT,
  worktree TEXT NOT NULL,
  branch TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ready','running','review','passed','paused','closed')),
  writer TEXT CHECK (writer IS NULL OR writer IN ('gemini','codex')),
  seq INTEGER NOT NULL DEFAULT 0,
  fixes INTEGER NOT NULL DEFAULT 0 CHECK (fixes BETWEEN 0 AND ${MAX_FIX_ROUNDS}),
  last_turn TEXT,
  revision TEXT,
  review_kind TEXT NOT NULL DEFAULT 'pending' CHECK (review_kind IN ('pending','self','independent','human')),
  brief TEXT,
  evidence TEXT,
  sandbox_config TEXT,
  PRIMARY KEY (repo, task)
)`;

const LEGACY_DROP_INDEXES = `
DROP INDEX IF EXISTS one_active_task_per_worktree;
DROP INDEX IF EXISTS one_active_task_per_gemini;
`;

const WORKTREE_LOOKUP_INDEX = `
CREATE INDEX IF NOT EXISTS idx_tasks_worktree_state
ON tasks(worktree, state)`;

const GEMINI_LOOKUP_INDEX = `
CREATE INDEX IF NOT EXISTS idx_tasks_gemini_state
ON tasks(gemini_id, state) WHERE gemini_id IS NOT NULL`;

const RUNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  repo TEXT NOT NULL,
  task TEXT NOT NULL,
  seq INTEGER NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL CHECK (actor IN ('codex','gemini','human')),
  action TEXT NOT NULL,
  turn_id TEXT,
  status TEXT NOT NULL,
  summary TEXT,
  started_at TEXT,
  finished_at TEXT,
  token_usage TEXT,
  PRIMARY KEY (repo, task, seq),
  FOREIGN KEY (repo, task) REFERENCES tasks(repo, task)
)`;

const TASK_COLS =
  "repo, task, title, gemini_id, thread_id, project_id, worktree, branch, base_sha, state, writer, seq, fixes, last_turn, revision, review_kind, brief, evidence, sandbox_config";
const RUN_COLS = "repo, task, seq, request_id, actor, action, turn_id, status, summary, started_at, finished_at, token_usage";
const PATCH_KEYS: ReadonlyArray<keyof TaskPatch> = [
  "title", "gemini_id", "thread_id", "project_id", "branch", "base_sha",
  "state", "writer", "fixes", "last_turn", "revision", "review_kind", "brief", "evidence", "sandbox_config",
];

function normalizeTaskRow(raw: Record<string, unknown>): TaskRecord {
  return {
    repo: String(raw.repo),
    task: String(raw.task),
    title: typeof raw.title === "string" && raw.title ? raw.title : String(raw.task),
    gemini_id: typeof raw.gemini_id === "string" ? raw.gemini_id : null,
    thread_id: typeof raw.thread_id === "string" ? raw.thread_id : null,
    project_id: typeof raw.project_id === "string" ? raw.project_id : null,
    worktree: String(raw.worktree),
    branch: typeof raw.branch === "string" ? raw.branch : "",
    base_sha: typeof raw.base_sha === "string" ? raw.base_sha : "",
    state: (typeof raw.state === "string" ? raw.state : "ready") as TaskState,
    writer: (raw.writer === "gemini" || raw.writer === "codex") ? raw.writer : null,
    seq: typeof raw.seq === "number" ? raw.seq : 0,
    fixes: typeof raw.fixes === "number" ? raw.fixes : 0,
    last_turn: typeof raw.last_turn === "string" ? raw.last_turn : null,
    revision: typeof raw.revision === "string" ? raw.revision : null,
    review_kind: (typeof raw.review_kind === "string" ? raw.review_kind : "pending") as ReviewKind,
    brief: typeof raw.brief === "string" ? raw.brief : null,
    evidence: typeof raw.evidence === "string" ? raw.evidence : null,
    sandbox_config: typeof raw.sandbox_config === "string" ? raw.sandbox_config : null,
  };
}

function normalizeRunRow(raw: Record<string, unknown>): RunRecord {
  return {
    repo: String(raw.repo),
    task: String(raw.task),
    seq: Number(raw.seq),
    request_id: String(raw.request_id),
    actor: String(raw.actor) as RunActor,
    action: String(raw.action) as RunAction,
    turn_id: typeof raw.turn_id === "string" ? raw.turn_id : null,
    status: String(raw.status) as RunStatus,
    summary: typeof raw.summary === "string" ? raw.summary : null,
    started_at: typeof raw.started_at === "string" ? raw.started_at : null,
    finished_at: typeof raw.finished_at === "string" ? raw.finished_at : null,
    token_usage: typeof raw.token_usage === "string" ? raw.token_usage : null,
  };
}

function tableColumns(db: DatabaseSync, table: string): Map<string, { notnull: number }> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number }>;
  return new Map(rows.map((r) => [r.name, { notnull: Number(r.notnull) }]));
}

function needsMigration(db: DatabaseSync, cols: Map<string, { notnull: number }>): boolean {
  const required = [
    "repo", "task", "title", "gemini_id", "thread_id", "project_id",
    "worktree", "branch", "base_sha", "state", "writer", "seq", "fixes",
    "last_turn", "revision", "review_kind", "brief", "evidence",
  ];
  if (required.some((name) => !cols.has(name))) return true;
  if (cols.get("gemini_id")?.notnull === 1) return true;
  if (cols.get("project_id")?.notnull === 1) return true;
  const sqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'").get() as { sql?: string } | undefined;
  if (sqlRow?.sql && /\bgemini_id\s+TEXT\s+UNIQUE\b/i.test(sqlRow.sql)) return true;
  const fixesCheck = sqlRow?.sql?.match(/\bfixes\b[^,]*CHECK\s*\(\s*fixes\s+BETWEEN\s+0\s+AND\s+(\d+)\s*\)/i);
  if (fixesCheck && Number(fixesCheck[1]) < MAX_FIX_ROUNDS) return true;
  return false;
}

/**
 * Pure read-only task lookup. Never creates directories, files, or runs migrations.
 * Compatible with both legacy P0 bridge.sqlite and v1.1 schema.
 */
export function readTasksReadOnly(dbPath: string, task: string, canonicalRoots: Set<string>): TaskRecord[] {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const cols = tableColumns(db, "tasks");
    if (!cols.size) return [];
    const selectList = ["repo", "task", "title", "gemini_id", "thread_id", "project_id",
      "worktree", "branch", "base_sha", "state", "writer", "seq", "fixes",
      "last_turn", "revision", "review_kind", "brief", "evidence", "sandbox_config"]
      .filter((c) => cols.has(c))
      .join(", ");
    const rows = db.prepare(`SELECT ${selectList} FROM tasks WHERE task = ?`).all(task) as Array<Record<string, unknown>>;
    return rows
      .filter((row) => canonicalRoots.has(String(row.worktree)))
      .map(normalizeTaskRow);
  } finally {
    db.close();
  }
}

/**
 * Pure read-only lookup for all tasks ordered active/running-first, then seq desc.
 * Never creates directories, files, or mutates SQLite.
 */
export function listAllTasksReadOnly(dbPath: string): TaskRecord[] {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const cols = tableColumns(db, "tasks");
    if (!cols.size) return [];
    const selectList = ["repo", "task", "title", "gemini_id", "thread_id", "project_id",
      "worktree", "branch", "base_sha", "state", "writer", "seq", "fixes",
      "last_turn", "revision", "review_kind", "brief", "evidence", "sandbox_config"]
      .filter((c) => cols.has(c))
      .join(", ");
    const orderClause = cols.has("state") && cols.has("seq")
      ? "ORDER BY CASE state WHEN 'running' THEN 0 WHEN 'review' THEN 1 WHEN 'paused' THEN 2 WHEN 'ready' THEN 3 WHEN 'passed' THEN 4 ELSE 5 END ASC, seq DESC"
      : "";
    const rows = db.prepare(`SELECT ${selectList} FROM tasks ${orderClause}`).all() as Array<Record<string, unknown>>;
    return rows.map(normalizeTaskRow);
  } finally {
    db.close();
  }
}

/**
 * Pure read-only lookup for a task's chronological run history (Baton Timeline).
 * Never creates or mutates SQLite. Compatible with pre-timestamp schemas.
 */
export function listRunsReadOnly(dbPath: string, repo: string, task: string): RunRecord[] {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const cols = tableColumns(db, "runs");
    if (!cols.size || !cols.has("actor")) return [];
    const selectList = ["repo", "task", "seq", "request_id", "actor", "action", "turn_id", "status", "summary", "started_at", "finished_at", "token_usage"]
      .filter((c) => cols.has(c))
      .join(", ");
    const rows = db
      .prepare(`SELECT ${selectList} FROM runs WHERE repo = ? AND task = ? ORDER BY seq ASC`)
      .all(repo, task) as Array<Record<string, unknown>>;
    return rows.map(normalizeRunRow);
  } finally {
    db.close();
  }
}

/**
 * Pure read-only lookup for a task's latest run record. Never creates or mutates SQLite.
 */
export function readLatestRunReadOnly(dbPath: string, repo: string, task: string): RunRecord | null {
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const cols = tableColumns(db, "runs");
    if (!cols.size || !cols.has("actor")) return null;
    const selectList = ["repo", "task", "seq", "request_id", "actor", "action", "turn_id", "status", "summary", "started_at", "finished_at", "token_usage"]
      .filter((c) => cols.has(c))
      .join(", ");
    const row = db
      .prepare(`SELECT ${selectList} FROM runs WHERE repo = ? AND task = ? ORDER BY seq DESC LIMIT 1`)
      .get(repo, task) as Record<string, unknown> | undefined;
    return row ? normalizeRunRow(row) : null;
  } finally {
    db.close();
  }
}

export class TaskStore {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  static open(dbPath: string): TaskStore {
    const parent = dirname(dbPath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const existed = existsSync(dbPath);
    const db = new DatabaseSync(dbPath);
    if (!existed) {
      try { chmodSync(dbPath, 0o600); } catch { /* ignore on unsupported fs */ }
    }
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA foreign_keys = ON;");
      TaskStore.ensureSchema(db);
      return new TaskStore(db);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  private static ensureSchema(db: DatabaseSync): void {
    const cols = tableColumns(db, "tasks");
    if (cols.size === 0) {
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec(TASKS_SCHEMA);
        db.exec(WORKTREE_LOOKUP_INDEX);
        db.exec(GEMINI_LOOKUP_INDEX);
        db.exec(RUNS_SCHEMA);
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
      return;
    }

    if (needsMigration(db, cols)) {
      db.exec("PRAGMA foreign_keys = OFF;");
      db.exec("BEGIN IMMEDIATE;");
      try {
        const has = (c: string) => cols.has(c);
        const existingRunsCols = tableColumns(db, "runs");
        const existingRuns = existingRunsCols.size > 0
          ? (db.prepare("SELECT * FROM runs").all() as Array<Record<string, unknown>>)
          : [];
        const existingTasks = db.prepare("SELECT * FROM tasks").all() as Array<Record<string, unknown>>;

        db.exec("DROP TABLE IF EXISTS runs;");
        db.exec("DROP TABLE tasks;");
        db.exec(TASKS_SCHEMA);
        db.exec(WORKTREE_LOOKUP_INDEX);
        db.exec(GEMINI_LOOKUP_INDEX);
        db.exec(RUNS_SCHEMA);

        const insTask = db.prepare(
          `INSERT INTO tasks (${TASK_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of existingTasks) {
          const n = normalizeTaskRow({
            ...r,
            title: has("title") ? r.title : r.task,
            branch: has("branch") ? r.branch : "",
            base_sha: has("base_sha") ? r.base_sha : "",
            state: has("state") ? r.state : "ready",
            writer: has("writer") ? r.writer : null,
            seq: has("seq") ? r.seq : 0,
            fixes: has("fixes") ? r.fixes : 0,
            revision: has("revision") ? r.revision : null,
            review_kind: has("review_kind") ? r.review_kind : "pending",
            brief: has("brief") ? r.brief : null,
            evidence: has("evidence") ? r.evidence : null,
            sandbox_config: has("sandbox_config") ? r.sandbox_config : null,
          });
          insTask.run(
            n.repo, n.task, n.title, n.gemini_id, n.thread_id, n.project_id,
            n.worktree, n.branch, n.base_sha, n.state, n.writer, n.seq, n.fixes,
            n.last_turn, n.revision, n.review_kind, n.brief, n.evidence, n.sandbox_config,
          );
        }

        const insRun = db.prepare(
          `INSERT INTO runs (${RUN_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of existingRuns) {
          insRun.run(
            String(r.repo),
            String(r.task),
            Number(r.seq),
            String(r.request_id),
            typeof r.actor === "string" ? r.actor : "codex",
            String(r.action),
            typeof r.turn_id === "string" ? r.turn_id : null,
            String(r.status),
            typeof r.summary === "string" ? r.summary : null,
            typeof r.started_at === "string" ? r.started_at : null,
            typeof r.finished_at === "string" ? r.finished_at : null,
            typeof r.token_usage === "string" ? r.token_usage : null,
          );
        }

        const fkErrors = db.prepare("PRAGMA foreign_key_check").all();
        if (fkErrors.length > 0) {
          throw Error("SQLite 迁移外键校验失败，已回滚。");
        }
        db.exec("COMMIT;");
      } catch (err) {
        try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
        throw err;
      } finally {
        db.exec("PRAGMA foreign_keys = ON;");
      }
      return;
    }

    // Ensure optional columns, runs table, and partial indexes exist without rebuilding existing v1.1 tables.
    const runsCols = tableColumns(db, "runs");
    const needSandboxCol = !cols.has("sandbox_config");
    const needRunExtraCols =
      runsCols.size > 0 && (!runsCols.has("started_at") || !runsCols.has("finished_at") || !runsCols.has("token_usage"));
    if (needSandboxCol || runsCols.size === 0 || !runsCols.has("actor") || needRunExtraCols) {
      db.exec("BEGIN IMMEDIATE;");
      try {
        if (needSandboxCol) {
          db.exec("ALTER TABLE tasks ADD COLUMN sandbox_config TEXT;");
        }
        if (runsCols.size === 0) {
          db.exec(RUNS_SCHEMA);
        } else {
          if (!runsCols.has("actor")) {
            db.exec("ALTER TABLE runs ADD COLUMN actor TEXT NOT NULL DEFAULT 'codex';");
          }
          if (!runsCols.has("started_at")) {
            db.exec("ALTER TABLE runs ADD COLUMN started_at TEXT;");
          }
          if (!runsCols.has("finished_at")) {
            db.exec("ALTER TABLE runs ADD COLUMN finished_at TEXT;");
          }
          if (!runsCols.has("token_usage")) {
            db.exec("ALTER TABLE runs ADD COLUMN token_usage TEXT;");
          }
        }
        db.exec(LEGACY_DROP_INDEXES);
        db.exec(WORKTREE_LOOKUP_INDEX);
        db.exec(GEMINI_LOOKUP_INDEX);
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    } else {
      db.exec(LEGACY_DROP_INDEXES);
      db.exec(WORKTREE_LOOKUP_INDEX);
      db.exec(GEMINI_LOOKUP_INDEX);
    }
  }

  close(): void {
    this.db.close();
  }

  private inTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  }

  private applyPatch(repo: string, task: string, patch: TaskPatch, expectedSeq?: number): number {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    for (const key of PATCH_KEYS) {
      if (patch[key] !== undefined) {
        sets.push(`${key} = ?`);
        values.push(patch[key] as string | number | null);
      }
    }
    if (!sets.length) return 0;
    let sql = `UPDATE tasks SET ${sets.join(", ")} WHERE repo = ? AND task = ?`;
    values.push(repo, task);
    if (expectedSeq !== undefined) {
      sql += " AND seq = ?";
      values.push(expectedSeq);
    }
    const info = this.db.prepare(sql).run(...values);
    return Number(info.changes);
  }

  getTask(repo: string, task: string): TaskRecord | null {
    const row = this.db.prepare(`SELECT ${TASK_COLS} FROM tasks WHERE repo = ? AND task = ?`).get(repo, task) as
      | Record<string, unknown>
      | undefined;
    return row ? normalizeTaskRow(row) : null;
  }

  findTasksByTaskAndRoots(task: string, canonicalRoots: Set<string>): TaskRecord[] {
    const rows = this.db.prepare(`SELECT ${TASK_COLS} FROM tasks WHERE task = ?`).all(task) as Array<Record<string, unknown>>;
    return rows.filter((r) => canonicalRoots.has(String(r.worktree))).map(normalizeTaskRow);
  }

  listActiveTasksByWorktree(worktree: string): TaskRecord[] {
    const rows = this.db
      .prepare(`SELECT ${TASK_COLS} FROM tasks WHERE worktree = ? AND state <> 'closed' ORDER BY seq DESC`)
      .all(worktree) as Array<Record<string, unknown>>;
    return rows.map(normalizeTaskRow);
  }

  listActiveTasksByGeminiId(geminiId: string): TaskRecord[] {
    const rows = this.db
      .prepare(`SELECT ${TASK_COLS} FROM tasks WHERE gemini_id = ? AND state <> 'closed' ORDER BY seq DESC`)
      .all(geminiId) as Array<Record<string, unknown>>;
    return rows.map(normalizeTaskRow);
  }

  findActiveTaskByWorktree(worktree: string): TaskRecord | null {
    return this.listActiveTasksByWorktree(worktree)[0] ?? null;
  }

  findTaskByGeminiId(geminiId: string): TaskRecord | null {
    return this.listActiveTasksByGeminiId(geminiId)[0] ?? null;
  }

  findProjectIdForRepo(repo: string): string | null {
    const rows = this.db
      .prepare("SELECT DISTINCT project_id FROM tasks WHERE repo = ? AND project_id IS NOT NULL")
      .all(repo) as Array<{ project_id: string }>;
    return rows.length === 1 ? rows[0]!.project_id : null;
  }

  createTask(input: CreateTaskInput): TaskRecord {
    return this.inTx(() => {
      const dup = this.getTask(input.repo, input.task);
      if (dup) {
        throw Error(`任务 ${input.task} 已存在（状态=${dup.state}，seq=${dup.seq}），请使用新任务号或续接原任务。`);
      }
      this.db.prepare(
        `INSERT INTO tasks (${TASK_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.repo,
        input.task,
        input.title,
        input.gemini_id ?? null,
        input.thread_id ?? null,
        input.project_id ?? null,
        input.worktree,
        input.branch,
        input.base_sha,
        input.state ?? "ready",
        input.writer ?? null,
        input.last_turn ?? null,
        input.revision ?? null,
        input.review_kind ?? "pending",
        input.brief ?? null,
        input.evidence ?? null,
        input.sandbox_config ?? null,
      );
      return this.getTask(input.repo, input.task)!;
    });
  }

  /**
   * Atomically reserves a run slot and increments task.seq before any external RPC.
   * Guarantees idempotent request replay, optimistic concurrency (expectedSeq),
   * and single active writer enforcement.
   */
  reserveRun(input: ReserveRunInput): ReserveRunResult {
    return this.inTx(() => {
      const existingRun = this.db
        .prepare(`SELECT ${RUN_COLS} FROM runs WHERE request_id = ?`)
        .get(input.requestId) as Record<string, unknown> | undefined;
      if (existingRun) {
        const run = normalizeRunRow(existingRun);
        if (run.repo !== input.repo || run.task !== input.task || run.action !== input.action) {
          throw Error("重复的 requestId 与已有任务或动作不匹配。");
        }
        const task = this.getTask(input.repo, input.task);
        if (!task) throw Error("未找到对应任务记录。");
        return { duplicate: true, seq: run.seq, run, task };
      }

      const current = this.getTask(input.repo, input.task);
      if (!current) throw Error(`未找到任务 ${input.task}。`);
      if (current.seq !== input.expectedSeq) {
        throw Error(`任务序号已变化（期望 ${input.expectedSeq}，当前 ${current.seq}，状态 ${current.state}），请先刷新状态。`);
      }
      if (current.state === "running" && !input.allowWhileRunning) {
        throw Error(`任务 ${input.task} 正在执行中（writer=${current.writer ?? "unknown"}），禁止并发写入。`);
      }

      const nextSeq = current.seq + 1;
      const patch: TaskPatch = { ...(input.patch ?? {}) };
      if (input.writer !== undefined) patch.writer = input.writer;
      if (input.nextState !== undefined) patch.state = input.nextState;

      const sets = ["seq = ?"];
      const values: Array<string | number | null> = [nextSeq];
      for (const key of PATCH_KEYS) {
        if (patch[key] !== undefined) {
          sets.push(`${key} = ?`);
          values.push(patch[key] as string | number | null);
        }
      }
      values.push(input.repo, input.task, input.expectedSeq);
      const changed = this.db
        .prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE repo = ? AND task = ? AND seq = ?`)
        .run(...values).changes;
      if (Number(changed) !== 1) {
        throw Error("任务状态并发冲突，请刷新后重试。");
      }

      this.db
        .prepare(`INSERT INTO runs (${RUN_COLS}) VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', NULL, ?, NULL, NULL)`)
        .run(input.repo, input.task, nextSeq, input.requestId, input.actor, input.action, new Date().toISOString());

      const run = this.getRun(input.repo, input.task, nextSeq)!;
      const task = this.getTask(input.repo, input.task)!;
      return { duplicate: false, seq: nextSeq, run, task };
    });
  }

  /**
   * Records a turnId or intermediate status on the reserved run without clobbering newer task states.
   */
  recordRunProgress(repo: string, task: string, seq: number, status: RunStatus, turnId?: string | null, taskPatch?: TaskPatch): boolean {
    return this.inTx(() => {
      this.db
        .prepare("UPDATE runs SET status = ?, turn_id = COALESCE(?, turn_id) WHERE repo = ? AND task = ? AND seq = ?")
        .run(status, turnId ?? null, repo, task, seq);
      if (taskPatch) {
        const changed = this.applyPatch(repo, task, taskPatch, seq);
        return changed === 1;
      }
      const cur = this.getTask(repo, task);
      return cur !== null && cur.seq === seq;
    });
  }

  /**
   * Completes a run. Only updates tasks if tasks.seq still matches seq, preventing late responses
   * from overwriting newer handoffs, pauses, or takeovers.
   */
  finishRun(input: FinishRunInput): { appliedToTask: boolean; run: RunRecord; task: TaskRecord } {
    return this.inTx(() => {
      const updated = this.db
        .prepare(
          "UPDATE runs SET status = ?, turn_id = COALESCE(?, turn_id), summary = COALESCE(?, summary), finished_at = COALESCE(finished_at, ?), token_usage = COALESCE(?, token_usage) WHERE repo = ? AND task = ? AND seq = ?",
        )
        .run(
          input.status,
          input.turnId ?? null,
          input.summary ?? null,
          new Date().toISOString(),
          input.tokenUsage ?? null,
          input.repo,
          input.task,
          input.seq,
        ).changes;
      if (Number(updated) !== 1) {
        throw Error(`未找到可更新的执行记录（seq=${input.seq}）。`);
      }
      const cur = this.getTask(input.repo, input.task);
      if (!cur) throw Error(`未找到任务 ${input.task}。`);
      let appliedToTask = false;
      if (cur.seq === input.seq) {
        if (input.taskPatch) {
          this.applyPatch(input.repo, input.task, input.taskPatch, input.seq);
        }
        appliedToTask = true;
      }
      return {
        appliedToTask,
        run: this.getRun(input.repo, input.task, input.seq)!,
        task: this.getTask(input.repo, input.task)!,
      };
    });
  }

  /**
   * Directly updates task metadata with optimistic expectedSeq check and seq bump (e.g. review/close/bind).
   */
  updateTaskWithSeq(repo: string, task: string, expectedSeq: number, patch: TaskPatch): TaskRecord {
    return this.inTx(() => {
      const cur = this.getTask(repo, task);
      if (!cur) throw Error(`未找到任务 ${task}。`);
      if (cur.seq !== expectedSeq) {
        throw Error(`任务序号已变化（期望 ${expectedSeq}，当前 ${cur.seq}，状态 ${cur.state}），请先刷新状态。`);
      }
      const sets = ["seq = ?"];
      const values: Array<string | number | null> = [expectedSeq + 1];
      for (const key of PATCH_KEYS) {
        if (patch[key] !== undefined) {
          sets.push(`${key} = ?`);
          values.push(patch[key] as string | number | null);
        }
      }
      values.push(repo, task, expectedSeq);
      const changed = this.db
        .prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE repo = ? AND task = ? AND seq = ?`)
        .run(...values).changes;
      if (Number(changed) !== 1) {
        throw Error("任务状态并发冲突，请刷新后重试。");
      }
      return this.getTask(repo, task)!;
    });
  }

  /**
   * Rebinds a running task's gemini_id to a new conversation WITHOUT bumping seq,
   * so the in-flight hosted turn's finishRun(seq) still converges cleanly.
   */
  rebindGeminiIdWhileRunning(repo: string, task: string, expectedSeq: number, newGeminiId: string): TaskRecord {
    return this.inTx(() => {
      const cur = this.getTask(repo, task);
      if (!cur) throw Error(`未找到任务 ${task}。`);
      if (cur.seq !== expectedSeq) {
        throw Error(`任务序号已变化（期望 ${expectedSeq}，当前 ${cur.seq}，状态 ${cur.state}），请先刷新状态。`);
      }
      if (cur.state !== "running") {
        throw Error(`任务 ${task} 当前不在运行中（状态 ${cur.state}），请使用常规换绑流程。`);
      }
      const changed = this.db
        .prepare("UPDATE tasks SET gemini_id = ? WHERE repo = ? AND task = ? AND seq = ? AND state = 'running'")
        .run(newGeminiId, repo, task, expectedSeq).changes;
      if (Number(changed) !== 1) {
        throw Error("任务状态并发冲突，请刷新后重试。");
      }
      return this.getTask(repo, task)!;
    });
  }

  getRun(repo: string, task: string, seq: number): RunRecord | null {
    const row = this.db
      .prepare(`SELECT ${RUN_COLS} FROM runs WHERE repo = ? AND task = ? AND seq = ?`)
      .get(repo, task, seq) as Record<string, unknown> | undefined;
    return row ? normalizeRunRow(row) : null;
  }

  listRuns(repo: string, task: string): RunRecord[] {
    const rows = this.db
      .prepare(`SELECT ${RUN_COLS} FROM runs WHERE repo = ? AND task = ? ORDER BY seq ASC`)
      .all(repo, task) as Array<Record<string, unknown>>;
    return rows.map(normalizeRunRow);
  }
}

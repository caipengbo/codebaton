import { createRequire as __agyCreateRequire } from "node:module";
const require = __agyCreateRequire(import.meta.url);

// src/cli.ts
import { execFileSync as execFileSync2 } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync as existsSync3, realpathSync as realpathSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join3 } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// src/codex/app-server-client.ts
import { spawn } from "node:child_process";
import readline from "node:readline";
var ALLOWED_CODEX_ENV = /* @__PURE__ */ new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "TERM",
  "COLORTERM",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "CODEX_HOME",
  "CODEX_SQLITE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "SSH_AUTH_SOCK",
  "GIT_SSH_COMMAND"
]);
function buildCodexEnv(source = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === void 0) continue;
    if (ALLOWED_CODEX_ENV.has(key) || key.startsWith("LC_")) {
      clean[key] = value;
    }
  }
  return clean;
}
var CodexAppServerClient = class {
  config;
  proc = null;
  startPromise = null;
  nextId = 1;
  pending = /* @__PURE__ */ new Map();
  notificationHandlers = /* @__PURE__ */ new Set();
  serverRequestHandlers = /* @__PURE__ */ new Set();
  activeTurns = 0;
  idleTimer = null;
  userAgent;
  constructor(config) {
    this.config = config;
  }
  onNotification(handler) {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }
  onServerRequest(handler) {
    this.serverRequestHandlers.add(handler);
    return () => this.serverRequestHandlers.delete(handler);
  }
  markTurnActive(delta) {
    this.activeTurns = Math.max(0, this.activeTurns + delta);
    this.scheduleIdleRecycle();
  }
  getServerInfo() {
    return {
      codexBin: this.config.codexBin,
      userAgent: this.userAgent,
      running: this.proc !== null && !this.proc.killed
    };
  }
  scheduleIdleRecycle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.activeTurns > 0 || !this.proc) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      if (this.activeTurns === 0 && this.pending.size === 0) {
        void this.close();
      }
    }, this.config.idleTtlMs);
    this.idleTimer.unref();
  }
  async ensureStarted() {
    if (this.proc && !this.proc.killed && !this.startPromise) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.spawnAndInitialize();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }
  async spawnAndInitialize() {
    const proc = spawn(this.config.codexBin, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildCodexEnv(process.env)
    });
    this.proc = proc;
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => this.handleLine(line));
    proc.stderr.on("data", () => {
    });
    const rejectAll = (err) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(err);
      }
    };
    proc.once("error", (err) => {
      if (this.proc === proc) {
        this.proc = null;
      }
      rl.close();
      rejectAll(new Error(`codex app-server failed to start: ${err.message}`));
    });
    proc.once("exit", (code, signal) => {
      if (this.proc === proc) {
        this.proc = null;
      }
      rl.close();
      rejectAll(
        new Error(
          `codex app-server exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`
        )
      );
    });
    const initResult = await this.sendRequestRaw("initialize", {
      clientInfo: {
        name: this.config.clientName,
        title: this.config.clientTitle,
        version: this.config.clientVersion
      },
      capabilities: {
        experimentalApi: true
      }
    });
    this.userAgent = initResult.userAgent;
    this.sendRaw({ jsonrpc: "2.0", method: "initialized", params: {} });
    this.scheduleIdleRecycle();
  }
  handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== void 0 && msg.method === void 0) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new Error(`codex RPC ${entry.method} error (${msg.error.code}): ${msg.error.message}`)
        );
      } else {
        entry.resolve(msg.result);
      }
      this.scheduleIdleRecycle();
      return;
    }
    if (msg.method && msg.id !== void 0) {
      if (this.serverRequestHandlers.size === 0) {
        if (msg.method.includes("Approval") || msg.method.includes("approval")) {
          this.respondToServerRequest(msg.id, { decision: "decline" });
        } else {
          this.respondErrorToServerRequest(msg.id, -32601, `Unsupported server request: ${msg.method}`);
        }
        return;
      }
      for (const handler of this.serverRequestHandlers) {
        handler(msg.id, msg.method, msg.params);
      }
      return;
    }
    if (msg.method) {
      for (const handler of this.notificationHandlers) {
        handler(msg.method, msg.params);
      }
    }
  }
  sendRaw(payload) {
    if (!this.proc || this.proc.killed || !this.proc.stdin.writable) {
      throw new Error("codex app-server process is not running");
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}
`);
  }
  sendRequestRaw(method, params) {
    const id = this.nextId++;
    return new Promise((resolve2, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex RPC ${method} timed out after ${this.config.rpcTimeoutMs}ms`));
      }, this.config.rpcTimeoutMs);
      this.pending.set(id, { method, resolve: resolve2, reject, timer });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  async request(method, params) {
    await this.ensureStarted();
    const res = await this.sendRequestRaw(method, params);
    this.scheduleIdleRecycle();
    return res;
  }
  respondToServerRequest(id, result) {
    if (!this.proc || this.proc.killed) return;
    this.sendRaw({ jsonrpc: "2.0", id, result });
  }
  respondErrorToServerRequest(id, code, message) {
    if (!this.proc || this.proc.killed) return;
    this.sendRaw({ jsonrpc: "2.0", id, error: { code, message } });
  }
  async close() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const proc = this.proc;
    this.proc = null;
    if (!proc || proc.killed) return;
    await new Promise((resolve2) => {
      const timer = setTimeout(() => {
        proc.kill("SIGTERM");
        resolve2();
      }, 2e3);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve2();
      });
      proc.stdin.end();
    });
  }
  accountRead(params = { refreshToken: false }) {
    return this.request("account/read", params);
  }
  projectList(params = { limit: 100 }) {
    return this.request("project/list", params);
  }
  projectRead(params) {
    return this.request("project/read", params);
  }
  projectCreate(params) {
    return this.request("project/create", params);
  }
  threadStart(params) {
    return this.request("thread/start", params);
  }
  threadResume(params) {
    return this.request("thread/resume", params);
  }
  threadRead(params) {
    return this.request("thread/read", params);
  }
  threadTurnsList(params) {
    return this.request("thread/turns/list", params);
  }
  threadItemsList(params) {
    return this.request("thread/items/list", params);
  }
  threadList(params = {}) {
    return this.request("thread/list", params);
  }
  threadSetName(params) {
    return this.request("thread/name/set", params);
  }
  threadMetadataUpdate(params) {
    return this.request("thread/metadata/update", params);
  }
  threadUnsubscribe(params) {
    return this.request("thread/unsubscribe", params);
  }
  threadArchive(params) {
    return this.request("thread/archive", params);
  }
  threadUnarchive(params) {
    return this.request("thread/unarchive", params);
  }
  turnStart(params) {
    return this.request("turn/start", params);
  }
  turnSteer(params) {
    return this.request("turn/steer", params);
  }
  turnInterrupt(params) {
    return this.request("turn/interrupt", params);
  }
  reviewStart(params) {
    return this.request("review/start", params);
  }
};

// src/config.ts
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
function resolveDataDir(env = process.env, home = homedir()) {
  const shared = env.CODEBATON_DATA_DIR?.trim();
  if (shared) {
    if (!isAbsolute(shared)) throw Error("\u63D2\u4EF6\u6570\u636E\u76EE\u5F55\u5FC5\u987B\u662F\u7EDD\u5BF9\u8DEF\u5F84\u3002");
    return shared;
  }
  const explicit = env.PLUGIN_DATA?.trim();
  if (explicit) {
    if (!isAbsolute(explicit)) throw Error("\u63D2\u4EF6\u6570\u636E\u76EE\u5F55\u5FC5\u987B\u662F\u7EDD\u5BF9\u8DEF\u5F84\u3002");
    return explicit;
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg && isAbsolute(xdg)) return join(xdg, "codebaton");
  if (!home || !isAbsolute(home)) throw Error("\u7F3A\u5C11\u63D2\u4EF6\u6570\u636E\u76EE\u5F55\u3002");
  const xdgDefault = join(home, ".local", "share", "codebaton");
  const globalPluginManifest = join(home, ".gemini", "config", "plugins", "codebaton", "plugin.json");
  const globalPluginData = join(home, ".gemini", "antigravity", "plugin_data", "codebaton");
  if (!existsSync(join(xdgDefault, "bridge.sqlite")) && (existsSync(join(globalPluginData, "bridge.sqlite")) || existsSync(globalPluginManifest))) {
    return globalPluginData;
  }
  return xdgDefault;
}
function loadConfig() {
  const paths = ["ChatGPT", "Codex"].map((name) => "/Applications/" + name + ".app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
  return {
    codexBin: process.env.AGY_CODEX_BIN?.trim() || paths.find((p) => existsSync(p)) || "codex",
    clientName: "codebaton",
    clientTitle: "CodeBaton",
    clientVersion: "0.1.0",
    idleTtlMs: 3e4,
    rpcTimeoutMs: 2e4
  };
}

// src/git.ts
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join as join2, resolve } from "node:path";
var MAX_BUFFER = 32 * 1024 * 1024;
var PRIVATE_STATE_FILES = /* @__PURE__ */ new Set(["bridge.sqlite", "bridge.sqlite-wal", "bridge.sqlite-shm"]);
function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: MAX_BUFFER
  });
}
function runGitText(cwd, args) {
  return runGit(cwd, args).toString("utf8").trim();
}
function tryGitText(cwd, args) {
  try {
    return runGitText(cwd, args);
  } catch {
    return null;
  }
}
function filteredStatusEntries(worktree) {
  const raw = runGit(worktree, ["status", "--porcelain=v1", "-z", "-uall"]).toString("utf8");
  const tokens = raw.split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    const statusCode = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (statusCode.includes("R") || statusCode.includes("C")) {
      const origPath = tokens[++i] ?? "";
      if (!isPluginPrivatePath(filePath) && !isPluginPrivatePath(origPath)) {
        entries.push(`${entry}\0${origPath}`);
      }
      continue;
    }
    if (!isPluginPrivatePath(filePath)) {
      entries.push(entry);
    }
  }
  return entries.sort();
}
function inspectWorkspace(cwd) {
  const canonical = realpathSync(cwd);
  const topLevel = tryGitText(canonical, ["rev-parse", "--show-toplevel"]);
  if (!topLevel) {
    return {
      worktree: canonical,
      repo: canonical,
      isGit: false,
      branch: "",
      headSha: "",
      isClean: true
    };
  }
  const worktree = realpathSync(topLevel);
  const commonRaw = runGitText(worktree, ["rev-parse", "--git-common-dir"]);
  const commonDir = realpathSync(resolve(worktree, commonRaw));
  const repo = basename(commonDir) === ".git" ? realpathSync(dirname(commonDir)) : commonDir;
  const headSha = tryGitText(worktree, ["rev-parse", "--verify", "HEAD"]) ?? "";
  const branch = tryGitText(worktree, ["symbolic-ref", "--short", "HEAD"]) ?? (headSha ? `detached:${headSha.slice(0, 12)}` : "");
  const entries = filteredStatusEntries(worktree);
  return {
    worktree,
    repo,
    isGit: true,
    branch,
    headSha,
    isClean: entries.length === 0
  };
}
function feedFrame(hash, label, data) {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  hash.update(`${label}:${buf.length}
`);
  hash.update(buf);
  hash.update("\n");
}
function isPluginPrivatePath(relPath) {
  if (relPath === ".agents/plugins" || relPath.startsWith(".agents/plugins/")) return true;
  return PRIVATE_STATE_FILES.has(basename(relPath));
}
function computeRevision(worktree, baseSha) {
  try {
    const info = inspectWorkspace(worktree);
    if (!info.isGit) {
      return { ok: false, reason: "\u5F53\u524D\u5DE5\u4F5C\u76EE\u5F55\u4E0D\u662F Git \u4ED3\u5E93\uFF0C\u65E0\u6CD5\u53EF\u9760\u8BA1\u7B97\u7248\u672C\u6458\u8981\u3002" };
    }
    const hash = createHash("sha256");
    feedFrame(hash, "base", baseSha);
    feedFrame(hash, "head", info.headSha);
    if (baseSha) {
      const trackedDiff = runGit(info.worktree, ["diff", "--binary", "--no-ext-diff", baseSha]);
      feedFrame(hash, "diff_base", trackedDiff);
    } else {
      const wtDiff = runGit(info.worktree, ["diff", "--binary", "--no-ext-diff"]);
      feedFrame(hash, "diff_wt", wtDiff);
    }
    const stagedDiff = runGit(info.worktree, ["diff", "--cached", "--binary", "--no-ext-diff"]);
    feedFrame(hash, "diff_staged", stagedDiff);
    const statusEntries = filteredStatusEntries(info.worktree);
    feedFrame(hash, "status", statusEntries.join("\0"));
    const untrackedRaw = runGit(info.worktree, ["ls-files", "--others", "--exclude-standard", "-z"]);
    const untrackedPaths = untrackedRaw.toString("utf8").split("\0").filter((p) => p.length > 0 && !isPluginPrivatePath(p)).sort();
    for (const rel of untrackedPaths) {
      const full = join2(info.worktree, rel);
      const st = lstatSync(full);
      feedFrame(hash, "untracked_path", rel);
      feedFrame(hash, "untracked_mode", String(st.mode));
      if (st.isSymbolicLink()) {
        feedFrame(hash, "untracked_link", readlinkSync(full));
      } else if (st.isFile()) {
        feedFrame(hash, "untracked_bytes", readFileSync(full));
      } else {
        return { ok: false, reason: `\u672A\u8FFD\u8E2A\u8DEF\u5F84 ${rel} \u4E0D\u662F\u5E38\u89C4\u6587\u4EF6\u6216\u8F6F\u94FE\u63A5\uFF0C\u65E0\u6CD5\u53EF\u9760\u8BA1\u7B97\u7248\u672C\u6458\u8981\u3002` };
      }
    }
    return {
      ok: true,
      revision: `sha256:${hash.digest("hex")}`,
      headSha: info.headSha,
      branch: info.branch,
      isClean: info.isClean,
      untrackedCount: untrackedPaths.length
    };
  } catch (err) {
    return {
      ok: false,
      reason: `\u8BA1\u7B97\u5DE5\u4F5C\u533A\u7248\u672C\u6458\u8981\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}`
    };
  }
}

// src/store.ts
import { chmodSync, existsSync as existsSync2, mkdirSync } from "node:fs";
import { dirname as dirname2 } from "node:path";
import { DatabaseSync } from "node:sqlite";
var TASKS_SCHEMA = `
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
  fixes INTEGER NOT NULL DEFAULT 0 CHECK (fixes BETWEEN 0 AND 2),
  last_turn TEXT,
  revision TEXT,
  review_kind TEXT NOT NULL DEFAULT 'pending' CHECK (review_kind IN ('pending','self','independent','human')),
  brief TEXT,
  evidence TEXT,
  PRIMARY KEY (repo, task)
)`;
var WORKTREE_INDEX = `
CREATE UNIQUE INDEX IF NOT EXISTS one_active_task_per_worktree
ON tasks(worktree) WHERE state <> 'closed'`;
var GEMINI_INDEX = `
CREATE UNIQUE INDEX IF NOT EXISTS one_active_task_per_gemini
ON tasks(gemini_id) WHERE gemini_id IS NOT NULL AND state <> 'closed'`;
var RUNS_SCHEMA = `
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
  PRIMARY KEY (repo, task, seq),
  FOREIGN KEY (repo, task) REFERENCES tasks(repo, task)
)`;
var TASK_COLS = "repo, task, title, gemini_id, thread_id, project_id, worktree, branch, base_sha, state, writer, seq, fixes, last_turn, revision, review_kind, brief, evidence";
var RUN_COLS = "repo, task, seq, request_id, actor, action, turn_id, status, summary";
var PATCH_KEYS = [
  "title",
  "gemini_id",
  "thread_id",
  "project_id",
  "branch",
  "base_sha",
  "state",
  "writer",
  "fixes",
  "last_turn",
  "revision",
  "review_kind",
  "brief",
  "evidence"
];
function normalizeTaskRow(raw) {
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
    state: typeof raw.state === "string" ? raw.state : "ready",
    writer: raw.writer === "gemini" || raw.writer === "codex" ? raw.writer : null,
    seq: typeof raw.seq === "number" ? raw.seq : 0,
    fixes: typeof raw.fixes === "number" ? raw.fixes : 0,
    last_turn: typeof raw.last_turn === "string" ? raw.last_turn : null,
    revision: typeof raw.revision === "string" ? raw.revision : null,
    review_kind: typeof raw.review_kind === "string" ? raw.review_kind : "pending",
    brief: typeof raw.brief === "string" ? raw.brief : null,
    evidence: typeof raw.evidence === "string" ? raw.evidence : null
  };
}
function normalizeRunRow(raw) {
  return {
    repo: String(raw.repo),
    task: String(raw.task),
    seq: Number(raw.seq),
    request_id: String(raw.request_id),
    actor: String(raw.actor),
    action: String(raw.action),
    turn_id: typeof raw.turn_id === "string" ? raw.turn_id : null,
    status: String(raw.status),
    summary: typeof raw.summary === "string" ? raw.summary : null
  };
}
function tableColumns(db, table) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return new Map(rows.map((r) => [r.name, { notnull: Number(r.notnull) }]));
}
function needsMigration(db, cols) {
  const required = [
    "repo",
    "task",
    "title",
    "gemini_id",
    "thread_id",
    "project_id",
    "worktree",
    "branch",
    "base_sha",
    "state",
    "writer",
    "seq",
    "fixes",
    "last_turn",
    "revision",
    "review_kind",
    "brief",
    "evidence"
  ];
  if (required.some((name) => !cols.has(name))) return true;
  if (cols.get("gemini_id")?.notnull === 1) return true;
  if (cols.get("project_id")?.notnull === 1) return true;
  const sqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'").get();
  if (sqlRow?.sql && /\bgemini_id\s+TEXT\s+UNIQUE\b/i.test(sqlRow.sql)) return true;
  return false;
}
function readTasksReadOnly(dbPath, task, canonicalRoots) {
  if (!existsSync2(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const cols = tableColumns(db, "tasks");
    if (!cols.size) return [];
    const selectList = [
      "repo",
      "task",
      "title",
      "gemini_id",
      "thread_id",
      "project_id",
      "worktree",
      "branch",
      "base_sha",
      "state",
      "writer",
      "seq",
      "fixes",
      "last_turn",
      "revision",
      "review_kind",
      "brief",
      "evidence"
    ].filter((c) => cols.has(c)).join(", ");
    const rows = db.prepare(`SELECT ${selectList} FROM tasks WHERE task = ?`).all(task);
    return rows.filter((row) => canonicalRoots.has(String(row.worktree))).map(normalizeTaskRow);
  } finally {
    db.close();
  }
}
var TaskStore = class _TaskStore {
  db;
  constructor(db) {
    this.db = db;
  }
  static open(dbPath) {
    const parent = dirname2(dbPath);
    mkdirSync(parent, { recursive: true, mode: 448 });
    const existed = existsSync2(dbPath);
    const db = new DatabaseSync(dbPath);
    if (!existed) {
      try {
        chmodSync(dbPath, 384);
      } catch {
      }
    }
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA foreign_keys = ON;");
      _TaskStore.ensureSchema(db);
      return new _TaskStore(db);
    } catch (err) {
      db.close();
      throw err;
    }
  }
  static ensureSchema(db) {
    const cols = tableColumns(db, "tasks");
    if (cols.size === 0) {
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec(TASKS_SCHEMA);
        db.exec(WORKTREE_INDEX);
        db.exec(GEMINI_INDEX);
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
        const has = (c) => cols.has(c);
        const existingRunsCols = tableColumns(db, "runs");
        const existingRuns = existingRunsCols.size > 0 ? db.prepare("SELECT * FROM runs").all() : [];
        const existingTasks = db.prepare("SELECT * FROM tasks").all();
        db.exec("DROP TABLE IF EXISTS runs;");
        db.exec("DROP TABLE tasks;");
        db.exec(TASKS_SCHEMA);
        db.exec(WORKTREE_INDEX);
        db.exec(GEMINI_INDEX);
        db.exec(RUNS_SCHEMA);
        const insTask = db.prepare(
          `INSERT INTO tasks (${TASK_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
            evidence: has("evidence") ? r.evidence : null
          });
          insTask.run(
            n.repo,
            n.task,
            n.title,
            n.gemini_id,
            n.thread_id,
            n.project_id,
            n.worktree,
            n.branch,
            n.base_sha,
            n.state,
            n.writer,
            n.seq,
            n.fixes,
            n.last_turn,
            n.revision,
            n.review_kind,
            n.brief,
            n.evidence
          );
        }
        const insRun = db.prepare(
          `INSERT INTO runs (${RUN_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
            typeof r.summary === "string" ? r.summary : null
          );
        }
        const fkErrors = db.prepare("PRAGMA foreign_key_check").all();
        if (fkErrors.length > 0) {
          throw Error("SQLite \u8FC1\u79FB\u5916\u952E\u6821\u9A8C\u5931\u8D25\uFF0C\u5DF2\u56DE\u6EDA\u3002");
        }
        db.exec("COMMIT;");
      } catch (err) {
        try {
          db.exec("ROLLBACK;");
        } catch {
        }
        throw err;
      } finally {
        db.exec("PRAGMA foreign_keys = ON;");
      }
      return;
    }
    const runsCols = tableColumns(db, "runs");
    if (runsCols.size === 0 || !runsCols.has("actor")) {
      db.exec("BEGIN IMMEDIATE;");
      try {
        if (runsCols.size === 0) {
          db.exec(RUNS_SCHEMA);
        } else {
          db.exec("ALTER TABLE runs ADD COLUMN actor TEXT NOT NULL DEFAULT 'codex';");
        }
        db.exec(WORKTREE_INDEX);
        db.exec(GEMINI_INDEX);
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    } else {
      db.exec(WORKTREE_INDEX);
      db.exec(GEMINI_INDEX);
    }
  }
  close() {
    this.db.close();
  }
  inTx(fn) {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
      }
      throw err;
    }
  }
  applyPatch(repo, task, patch, expectedSeq) {
    const sets = [];
    const values = [];
    for (const key of PATCH_KEYS) {
      if (patch[key] !== void 0) {
        sets.push(`${key} = ?`);
        values.push(patch[key]);
      }
    }
    if (!sets.length) return 0;
    let sql = `UPDATE tasks SET ${sets.join(", ")} WHERE repo = ? AND task = ?`;
    values.push(repo, task);
    if (expectedSeq !== void 0) {
      sql += " AND seq = ?";
      values.push(expectedSeq);
    }
    const info = this.db.prepare(sql).run(...values);
    return Number(info.changes);
  }
  getTask(repo, task) {
    const row = this.db.prepare(`SELECT ${TASK_COLS} FROM tasks WHERE repo = ? AND task = ?`).get(repo, task);
    return row ? normalizeTaskRow(row) : null;
  }
  findTasksByTaskAndRoots(task, canonicalRoots) {
    const rows = this.db.prepare(`SELECT ${TASK_COLS} FROM tasks WHERE task = ?`).all(task);
    return rows.filter((r) => canonicalRoots.has(String(r.worktree))).map(normalizeTaskRow);
  }
  findActiveTaskByWorktree(worktree) {
    const row = this.db.prepare(`SELECT ${TASK_COLS} FROM tasks WHERE worktree = ? AND state <> 'closed'`).get(worktree);
    return row ? normalizeTaskRow(row) : null;
  }
  findTaskByGeminiId(geminiId) {
    const row = this.db.prepare(`SELECT ${TASK_COLS} FROM tasks WHERE gemini_id = ? AND state <> 'closed'`).get(geminiId);
    return row ? normalizeTaskRow(row) : null;
  }
  findProjectIdForRepo(repo) {
    const rows = this.db.prepare("SELECT DISTINCT project_id FROM tasks WHERE repo = ? AND project_id IS NOT NULL").all(repo);
    return rows.length === 1 ? rows[0].project_id : null;
  }
  createTask(input) {
    return this.inTx(() => {
      const active = this.findActiveTaskByWorktree(input.worktree);
      if (active) {
        throw Error(`\u5DE5\u4F5C\u76EE\u5F55\u5DF2\u88AB\u672A\u5173\u95ED\u4EFB\u52A1 ${active.task} \u5360\u7528\uFF0C\u8BF7\u4F7F\u7528\u72EC\u7ACB worktree \u6216\u5148\u5173\u95ED\u539F\u4EFB\u52A1\u3002`);
      }
      this.db.prepare(
        `INSERT INTO tasks (${TASK_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`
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
        input.evidence ?? null
      );
      return this.getTask(input.repo, input.task);
    });
  }
  /**
   * Atomically reserves a run slot and increments task.seq before any external RPC.
   * Guarantees idempotent request replay, optimistic concurrency (expectedSeq),
   * and single active writer enforcement.
   */
  reserveRun(input) {
    return this.inTx(() => {
      const existingRun = this.db.prepare(`SELECT ${RUN_COLS} FROM runs WHERE request_id = ?`).get(input.requestId);
      if (existingRun) {
        const run2 = normalizeRunRow(existingRun);
        if (run2.repo !== input.repo || run2.task !== input.task || run2.action !== input.action) {
          throw Error("\u91CD\u590D\u7684 requestId \u4E0E\u5DF2\u6709\u4EFB\u52A1\u6216\u52A8\u4F5C\u4E0D\u5339\u914D\u3002");
        }
        const task2 = this.getTask(input.repo, input.task);
        if (!task2) throw Error("\u672A\u627E\u5230\u5BF9\u5E94\u4EFB\u52A1\u8BB0\u5F55\u3002");
        return { duplicate: true, seq: run2.seq, run: run2, task: task2 };
      }
      const current = this.getTask(input.repo, input.task);
      if (!current) throw Error(`\u672A\u627E\u5230\u4EFB\u52A1 ${input.task}\u3002`);
      if (current.seq !== input.expectedSeq) {
        throw Error(`\u4EFB\u52A1\u5E8F\u53F7\u5DF2\u53D8\u5316\uFF08\u671F\u671B ${input.expectedSeq}\uFF0C\u5F53\u524D ${current.seq}\uFF0C\u72B6\u6001 ${current.state}\uFF09\uFF0C\u8BF7\u5148\u5237\u65B0\u72B6\u6001\u3002`);
      }
      if (current.state === "running" && !input.allowWhileRunning) {
        throw Error(`\u4EFB\u52A1 ${input.task} \u6B63\u5728\u6267\u884C\u4E2D\uFF08writer=${current.writer ?? "unknown"}\uFF09\uFF0C\u7981\u6B62\u5E76\u53D1\u5199\u5165\u3002`);
      }
      const nextSeq = current.seq + 1;
      const patch = { ...input.patch ?? {} };
      if (input.writer !== void 0) patch.writer = input.writer;
      if (input.nextState !== void 0) patch.state = input.nextState;
      const sets = ["seq = ?"];
      const values = [nextSeq];
      for (const key of PATCH_KEYS) {
        if (patch[key] !== void 0) {
          sets.push(`${key} = ?`);
          values.push(patch[key]);
        }
      }
      values.push(input.repo, input.task, input.expectedSeq);
      const changed = this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE repo = ? AND task = ? AND seq = ?`).run(...values).changes;
      if (Number(changed) !== 1) {
        throw Error("\u4EFB\u52A1\u72B6\u6001\u5E76\u53D1\u51B2\u7A81\uFF0C\u8BF7\u5237\u65B0\u540E\u91CD\u8BD5\u3002");
      }
      this.db.prepare(`INSERT INTO runs (${RUN_COLS}) VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', NULL)`).run(input.repo, input.task, nextSeq, input.requestId, input.actor, input.action);
      const run = this.getRun(input.repo, input.task, nextSeq);
      const task = this.getTask(input.repo, input.task);
      return { duplicate: false, seq: nextSeq, run, task };
    });
  }
  /**
   * Records a turnId or intermediate status on the reserved run without clobbering newer task states.
   */
  recordRunProgress(repo, task, seq, status, turnId, taskPatch) {
    return this.inTx(() => {
      this.db.prepare("UPDATE runs SET status = ?, turn_id = COALESCE(?, turn_id) WHERE repo = ? AND task = ? AND seq = ?").run(status, turnId ?? null, repo, task, seq);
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
  finishRun(input) {
    return this.inTx(() => {
      const updated = this.db.prepare(
        "UPDATE runs SET status = ?, turn_id = COALESCE(?, turn_id), summary = COALESCE(?, summary) WHERE repo = ? AND task = ? AND seq = ?"
      ).run(input.status, input.turnId ?? null, input.summary ?? null, input.repo, input.task, input.seq).changes;
      if (Number(updated) !== 1) {
        throw Error(`\u672A\u627E\u5230\u53EF\u66F4\u65B0\u7684\u6267\u884C\u8BB0\u5F55\uFF08seq=${input.seq}\uFF09\u3002`);
      }
      const cur = this.getTask(input.repo, input.task);
      if (!cur) throw Error(`\u672A\u627E\u5230\u4EFB\u52A1 ${input.task}\u3002`);
      let appliedToTask = false;
      if (cur.seq === input.seq) {
        if (input.taskPatch) {
          this.applyPatch(input.repo, input.task, input.taskPatch, input.seq);
        }
        appliedToTask = true;
      }
      return {
        appliedToTask,
        run: this.getRun(input.repo, input.task, input.seq),
        task: this.getTask(input.repo, input.task)
      };
    });
  }
  /**
   * Directly updates task metadata with optimistic expectedSeq check and seq bump (e.g. review/close/bind).
   */
  updateTaskWithSeq(repo, task, expectedSeq, patch) {
    return this.inTx(() => {
      const cur = this.getTask(repo, task);
      if (!cur) throw Error(`\u672A\u627E\u5230\u4EFB\u52A1 ${task}\u3002`);
      if (cur.seq !== expectedSeq) {
        throw Error(`\u4EFB\u52A1\u5E8F\u53F7\u5DF2\u53D8\u5316\uFF08\u671F\u671B ${expectedSeq}\uFF0C\u5F53\u524D ${cur.seq}\uFF0C\u72B6\u6001 ${cur.state}\uFF09\uFF0C\u8BF7\u5148\u5237\u65B0\u72B6\u6001\u3002`);
      }
      const sets = ["seq = ?"];
      const values = [expectedSeq + 1];
      for (const key of PATCH_KEYS) {
        if (patch[key] !== void 0) {
          sets.push(`${key} = ?`);
          values.push(patch[key]);
        }
      }
      values.push(repo, task, expectedSeq);
      const changed = this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE repo = ? AND task = ? AND seq = ?`).run(...values).changes;
      if (Number(changed) !== 1) {
        throw Error("\u4EFB\u52A1\u72B6\u6001\u5E76\u53D1\u51B2\u7A81\uFF0C\u8BF7\u5237\u65B0\u540E\u91CD\u8BD5\u3002");
      }
      return this.getTask(repo, task);
    });
  }
  getRun(repo, task, seq) {
    const row = this.db.prepare(`SELECT ${RUN_COLS} FROM runs WHERE repo = ? AND task = ? AND seq = ?`).get(repo, task, seq);
    return row ? normalizeRunRow(row) : null;
  }
  listRuns(repo, task) {
    const rows = this.db.prepare(`SELECT ${RUN_COLS} FROM runs WHERE repo = ? AND task = ? ORDER BY seq ASC`).all(repo, task);
    return rows.map(normalizeRunRow);
  }
};

// src/cli.ts
var WRITE_ACTIONS = /* @__PURE__ */ new Set(["implement", "resume", "fix", "checkpoint"]);
function writeActorsSinceLastPass(runs) {
  let start = 0;
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i];
    if (r.action === "review" && r.status === "completed" && r.summary?.startsWith("pass:")) {
      start = i + 1;
      break;
    }
  }
  const actors = /* @__PURE__ */ new Set();
  for (let i = start; i < runs.length; i++) {
    const r = runs[i];
    if (WRITE_ACTIONS.has(r.action) && r.status !== "failed" && r.status !== "blocked") {
      actors.add(r.actor);
    }
  }
  return actors;
}
function parseIntArg(val, name) {
  if (val === void 0) throw Error(`\u7F3A\u5C11\u5FC5\u9700\u53C2\u6570 --${name}\u3002`);
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0) throw Error(`\u53C2\u6570 --${name} \u5FC5\u987B\u662F\u975E\u8D1F\u6574\u6570\u3002`);
  return n;
}
function parseActor(val, allowHuman = false) {
  if (val === "codex" || val === "gemini") return val;
  if (allowHuman && val === "human") return val;
  throw Error(`\u53C2\u6570 --actor \u5FC5\u987B\u662F ${allowHuman ? "codex|gemini|human" : "codex|gemini"}\u3002`);
}
var KNOWN_COMMANDS = /* @__PURE__ */ new Set(["status", "takeover", "checkpoint", "review", "pause", "doctor"]);
function parseNodeVersion(v) {
  const [maj = "0", min = "0"] = v.replace(/^v/, "").split(".");
  return [Number(maj), Number(min)];
}
function tryExecVersion(bin, args) {
  try {
    return {
      ok: true,
      output: execFileSync2(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5e3 }).trim()
    };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}
async function runDoctor(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir2();
  const platform = options.platform ?? process.platform;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const [maj, min] = parseNodeVersion(nodeVersion);
  const nodeOk = maj > 22 || maj === 22 && min >= 18;
  const hints = [];
  if (platform !== "darwin") hints.push("\u5F53\u524D\u7248\u672C\u4EC5\u9488\u5BF9 macOS \u9002\u914D\u4E0E\u9A8C\u8BC1\u3002");
  if (!nodeOk) hints.push(`\u9700\u8981 Node.js 22.18+\uFF08\u5F53\u524D ${nodeVersion}\uFF09\u3002`);
  const gitCheck = tryExecVersion("git", ["--version"]);
  if (!gitCheck.ok) hints.push("\u672A\u68C0\u6D4B\u5230 git\uFF0C\u8BF7\u5148\u5B89\u88C5 Xcode Command Line Tools \u6216 Git\u3002");
  const cfg = loadConfig();
  const codexCheck = tryExecVersion(cfg.codexBin, ["--version"]);
  if (!codexCheck.ok) {
    hints.push("\u672A\u627E\u5230\u53EF\u7528\u7684 codex \u53EF\u6267\u884C\u6587\u4EF6\uFF0C\u8BF7\u5B89\u88C5 ChatGPT / Codex \u684C\u9762\u7AEF\u6216\u901A\u8FC7 AGY_CODEX_BIN \u6307\u5B9A\u8DEF\u5F84\u3002");
  }
  let dataDir = null;
  let dbPath = null;
  let dbExists = false;
  try {
    dataDir = resolveDataDir(env, home);
    dbPath = join3(dataDir, "bridge.sqlite");
    dbExists = existsSync3(dbPath);
  } catch (err) {
    hints.push(err instanceof Error ? err.message : String(err));
  }
  const globalManifest = join3(home, ".gemini", "config", "plugins", "codebaton", "plugin.json");
  const globalInstalled = existsSync3(globalManifest);
  let appServer = {
    checked: false,
    connected: false,
    loggedIn: false
  };
  if (!options.offline && codexCheck.ok) {
    appServer.checked = true;
    const client = options.createClient ? options.createClient() : new CodexAppServerClient(cfg);
    try {
      const res = await client.accountRead({ refreshToken: false });
      const acct = res.account && typeof res.account === "object" ? res.account : null;
      appServer = {
        checked: true,
        connected: true,
        loggedIn: Boolean(acct),
        userAgent: client.getServerInfo().userAgent,
        ...typeof acct?.type === "string" ? { accountType: acct.type } : {}
      };
      if (!acct) hints.push("Codex App Server \u5DF2\u8FDE\u901A\uFF0C\u4F46\u5C1A\u672A\u767B\u5F55\uFF0C\u8BF7\u5148\u5728 ChatGPT / Codex \u684C\u9762\u7AEF\u767B\u5F55\u8D26\u53F7\u3002");
    } catch (err) {
      appServer = {
        checked: true,
        connected: false,
        loggedIn: false,
        error: err instanceof Error ? err.message : String(err)
      };
      hints.push("\u65E0\u6CD5\u8FDE\u63A5 codex app-server\uFF0C\u8BF7\u786E\u8BA4\u5DF2\u5B89\u88C5\u6700\u65B0\u7248 ChatGPT / Codex \u684C\u9762\u7AEF\u3002");
    } finally {
      await client.close();
    }
  }
  const ok = platform === "darwin" && nodeOk && gitCheck.ok && codexCheck.ok && Boolean(dataDir) && (options.offline ? true : appServer.connected && appServer.loggedIn);
  return {
    ok,
    platform,
    node: { ok: nodeOk, version: nodeVersion, required: ">=22.18" },
    git: { ok: gitCheck.ok, version: gitCheck.ok ? gitCheck.output : null },
    codex: { ok: codexCheck.ok, bin: cfg.codexBin, version: codexCheck.ok ? codexCheck.output : null },
    appServer,
    storage: { dataDir, dbPath, dbExists },
    globalPlugin: { installed: globalInstalled, path: globalInstalled ? join3(home, ".gemini", "config", "plugins", "codebaton") : null },
    hints
  };
}
function runCli(argv, env = process.env) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    return {
      usage: "codebaton <doctor|status|takeover|checkpoint|review|pause> [options]"
    };
  }
  if (!KNOWN_COMMANDS.has(cmd)) {
    throw Error(`\u672A\u77E5\u5B50\u547D\u4EE4\uFF1A${cmd}`);
  }
  if (cmd === "doctor") {
    throw Error("doctor \u4E3A\u5F02\u6B65\u547D\u4EE4\uFF0C\u8BF7\u901A\u8FC7 CLI \u5165\u53E3\u6216 runDoctor() \u8C03\u7528\u3002");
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
      "request-id": { type: "string" }
    }
  });
  const task = values.task?.trim();
  if (!task) throw Error("\u7F3A\u5C11\u5FC5\u9700\u53C2\u6570 --task\u3002");
  const cwd = realpathSync2(values.cwd || process.cwd());
  const dbPath = join3(resolveDataDir(env), "bridge.sqlite");
  const ws = inspectWorkspace(cwd);
  if (cmd === "status") {
    const matches = readTasksReadOnly(dbPath, task, /* @__PURE__ */ new Set([ws.worktree, cwd]));
    if (!matches.length) return { task, state: "unbound", worktree: ws.worktree };
    if (matches.length !== 1) throw Error("\u540C\u4E00\u4EFB\u52A1\u53F7\u547D\u4E2D\u4E86\u591A\u4E2A\u5DE5\u4F5C\u76EE\u5F55\u3002");
    const row = matches[0];
    const rev = computeRevision(row.worktree, row.base_sha);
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
      revision: row.revision,
      currentRevision: rev.ok ? rev.revision : null,
      revisionChanged: row.revision ? !rev.ok || rev.revision !== row.revision : false,
      brief: row.brief,
      evidence: row.evidence
    };
  }
  const store = TaskStore.open(dbPath);
  try {
    const existing = store.getTask(ws.repo, task);
    const requestId = values["request-id"]?.trim() || randomUUID();
    if (cmd === "takeover") {
      const actor = parseActor(values.actor, false);
      const rev = computeRevision(ws.worktree, existing?.base_sha ?? ws.headSha);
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
          brief: values.brief ?? null
        });
        return {
          status: "taken_over",
          task: created.task,
          worktree: created.worktree,
          seq: created.seq,
          state: created.state,
          writer: created.writer,
          revision: created.revision
        };
      }
      if (existing.state === "closed") throw Error(`\u4EFB\u52A1 ${task} \u5DF2\u5173\u95ED\u3002`);
      if (existing.worktree !== ws.worktree) throw Error("\u5DE5\u4F5C\u76EE\u5F55\u4E0E\u5DF2\u7ED1\u5B9A\u4EFB\u52A1\u4E0D\u7B26\u3002");
      const expectedSeq2 = parseIntArg(values["expected-seq"], "expected-seq");
      const reserved = store.reserveRun({
        repo: existing.repo,
        task: existing.task,
        expectedSeq: expectedSeq2,
        requestId,
        actor,
        action: "takeover",
        writer: actor,
        nextState: "ready",
        patch: {
          revision: rev.ok ? rev.revision : existing.revision,
          ...values.brief !== void 0 ? { brief: values.brief } : {}
        }
      });
      if (reserved.duplicate) {
        return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, writer: reserved.task.writer };
      }
      const done = store.finishRun({
        repo: existing.repo,
        task: existing.task,
        seq: reserved.seq,
        status: "completed",
        summary: values.summary ?? `${actor} \u5355\u7AEF\u63A5\u7BA1`
      });
      return {
        status: "taken_over",
        task: done.task.task,
        worktree: done.task.worktree,
        seq: done.task.seq,
        state: done.task.state,
        writer: done.task.writer,
        revision: done.task.revision
      };
    }
    if (!existing) throw Error(`\u672A\u627E\u5230\u4EFB\u52A1 ${task}\u3002`);
    if (existing.worktree !== ws.worktree) throw Error("\u5DE5\u4F5C\u76EE\u5F55\u4E0E\u5DF2\u7ED1\u5B9A\u4EFB\u52A1\u4E0D\u7B26\u3002");
    const expectedSeq = parseIntArg(values["expected-seq"], "expected-seq");
    if (cmd === "checkpoint") {
      const actor = parseActor(values.actor, false);
      const rev = computeRevision(existing.worktree, existing.base_sha);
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
          ...values.brief !== void 0 ? { brief: values.brief } : {},
          ...values.evidence !== void 0 ? { evidence: values.evidence } : {}
        }
      });
      if (reserved.duplicate) {
        return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, revision: reserved.task.revision };
      }
      const done = store.finishRun({
        repo: existing.repo,
        task: existing.task,
        seq: reserved.seq,
        status: "completed",
        summary: values.summary ?? `checkpoint:${rev.revision}`
      });
      return {
        status: "checkpointed",
        task: done.task.task,
        seq: done.task.seq,
        state: done.task.state,
        writer: done.task.writer,
        revision: done.task.revision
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
        allowWhileRunning: true
      });
      if (reserved.duplicate) {
        return { status: "duplicate", task: reserved.task.task, seq: reserved.task.seq, state: reserved.task.state };
      }
      const done = store.finishRun({
        repo: existing.repo,
        task: existing.task,
        seq: reserved.seq,
        status: "completed",
        summary: values.reason ?? "\u672C\u5730 CLI \u6682\u505C\u4EFB\u52A1"
      });
      return { status: "paused", task: done.task.task, seq: done.task.seq, state: done.task.state };
    }
    if (cmd === "review") {
      const actor = parseActor(values.actor, true);
      const verdict = values.verdict;
      if (verdict !== "pass" && verdict !== "unverified" && verdict !== "close") {
        throw Error("CLI review \u7684 --verdict \u5FC5\u987B\u662F pass|unverified|close\u3002");
      }
      if (verdict === "close") {
        if (existing.state === "running") throw Error("\u4EFB\u52A1\u4ECD\u5728\u8FD0\u884C\u4E2D\uFF0C\u8BF7\u5148\u6682\u505C\u518D\u5173\u95ED\u3002");
        const reserved2 = store.reserveRun({
          repo: existing.repo,
          task: existing.task,
          expectedSeq,
          requestId,
          actor,
          action: "review",
          writer: null,
          nextState: "closed"
        });
        if (reserved2.duplicate) {
          return { status: "duplicate", task: reserved2.task.task, seq: reserved2.task.seq, state: reserved2.task.state };
        }
        const done2 = store.finishRun({
          repo: existing.repo,
          task: existing.task,
          seq: reserved2.seq,
          status: "completed",
          summary: `close:${values.evidence ?? ""}`,
          taskPatch: values.evidence !== void 0 ? { evidence: values.evidence } : void 0
        });
        return { status: "closed", task: done2.task.task, seq: done2.task.seq, state: done2.task.state };
      }
      if (verdict === "unverified") {
        const reserved2 = store.reserveRun({
          repo: existing.repo,
          task: existing.task,
          expectedSeq,
          requestId,
          actor,
          action: "review",
          writer: null,
          nextState: "paused"
        });
        if (reserved2.duplicate) {
          return { status: "duplicate", task: reserved2.task.task, seq: reserved2.task.seq, state: reserved2.task.state };
        }
        const done2 = store.finishRun({
          repo: existing.repo,
          task: existing.task,
          seq: reserved2.seq,
          status: "unverified",
          summary: `unverified:${values.evidence ?? "\u5F85\u9A8C\u8BC1"}`,
          taskPatch: {
            review_kind: "pending",
            ...values.evidence !== void 0 ? { evidence: values.evidence } : {}
          }
        });
        return { status: "unverified", task: done2.task.task, seq: done2.task.seq, state: done2.task.state, reviewKind: done2.task.review_kind };
      }
      const expectedRev = values.revision?.trim();
      if (!expectedRev) throw Error("pass \u5FC5\u987B\u4F20\u5165 --revision\u3002");
      const rev = computeRevision(existing.worktree, existing.base_sha);
      if (!rev.ok) throw Error(rev.reason);
      if (rev.revision !== expectedRev) {
        throw Error(`\u5DE5\u4F5C\u533A\u7248\u672C\u5DF2\u53D8\u5316\uFF08\u4F20\u5165 ${expectedRev}\uFF0C\u5F53\u524D ${rev.revision}\uFF09\uFF0C\u62D2\u7EDD\u901A\u8FC7\u3002`);
      }
      const reviewKind = values.kind ?? (actor === "human" ? "human" : "self");
      if (reviewKind !== "self" && reviewKind !== "independent" && reviewKind !== "human") {
        throw Error("--kind \u5FC5\u987B\u662F self|independent|human\u3002");
      }
      if (reviewKind === "independent") {
        const writers = writeActorsSinceLastPass(store.listRuns(existing.repo, existing.task));
        if (writers.has(actor)) {
          throw Error(`${actor} \u5DF2\u53C2\u4E0E\u5F53\u524D\u7248\u672C\u4EE3\u7801\u4FEE\u6539\uFF0C\u4E0D\u80FD\u6807\u4E3A independent\uFF0C\u8BF7\u4F7F\u7528 self \u6216\u4EA4\u7531\u53E6\u4E00\u65B9/\u4EBA\u5DE5\u590D\u6838\u3002`);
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
        nextState: "passed"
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
          ...values.evidence !== void 0 ? { evidence: values.evidence } : {}
        }
      });
      return {
        status: "passed",
        task: done.task.task,
        seq: done.task.seq,
        state: done.task.state,
        revision: done.task.revision,
        reviewKind: done.task.review_kind
      };
    }
    throw Error(`\u672A\u77E5\u5B50\u547D\u4EE4\uFF1A${cmd}`);
  } finally {
    store.close();
  }
}
var isEntrypoint = process.argv[1] && realpathSync2(process.argv[1]) === realpathSync2(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  const args = process.argv.slice(2);
  if (args[0] === "doctor") {
    const offline = args.includes("--offline");
    runDoctor({ offline }).then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) process.exitCode = 1;
    }).catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
  } else {
    try {
      console.log(JSON.stringify(runCli(args)));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  }
}
export {
  runCli,
  runDoctor
};

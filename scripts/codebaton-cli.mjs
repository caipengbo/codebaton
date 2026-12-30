import { createRequire as __agyCreateRequire } from "node:module";
const require = __agyCreateRequire(import.meta.url);
var __defProp = Object.defineProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/cli.ts
import { execFileSync as execFileSync2 } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync as existsSync4, realpathSync as realpathSync3 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join3 } from "node:path";
import { setTimeout as sleep2 } from "node:timers/promises";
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
  "GIT_SSH_COMMAND",
  "GOPROXY",
  "GOPRIVATE",
  "GONOSUMDB",
  "GOPATH",
  "GOCACHE",
  "GOMODCACHE",
  "GOROOT",
  "GOTOOLCHAIN",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "VIRTUAL_ENV",
  "UV_CACHE_DIR",
  "PIP_INDEX_URL",
  "JAVA_HOME",
  "NVM_DIR",
  "PYENV_ROOT",
  "HOMEBREW_PREFIX"
]);
var MAX_STDERR_TAIL_BYTES = 4096;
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
    let stderrTail = "";
    proc.stderr.on("data", (chunk) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrTail += text;
      if (stderrTail.length > MAX_STDERR_TAIL_BYTES) {
        stderrTail = stderrTail.slice(-MAX_STDERR_TAIL_BYTES);
      }
    });
    const formatStderrSuffix = () => {
      const cleaned = stderrTail.trim();
      return cleaned ? ` | stderr: ${cleaned.slice(-500)}` : "";
    };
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
      rejectAll(new Error(`codex app-server failed to start: ${err.message}${formatStderrSuffix()}`));
    });
    proc.once("exit", (code, signal) => {
      if (this.proc === proc) {
        this.proc = null;
      }
      rl.close();
      const errMsg = `codex app-server exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${formatStderrSuffix()}`;
      rejectAll(new Error(errMsg));
      if (this.activeTurns > 0) {
        for (const handler of this.notificationHandlers) {
          handler("$codebaton/clientExited", { code, signal, message: errMsg });
        }
      }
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
    clientVersion: "0.2.0",
    idleTtlMs: 3e4,
    rpcTimeoutMs: 2e4
  };
}

// src/git.ts
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync as existsSync2, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join as join2, relative, resolve } from "node:path";
var MAX_BUFFER = 32 * 1024 * 1024;
var MAX_WALK_FILES = 2e3;
var MAX_WALK_BYTES = 64 * 1024 * 1024;
var MAX_SINGLE_UNTRACKED_BYTES = 16 * 1024 * 1024;
var CHUNK_SIZE = 64 * 1024;
var MAX_UNTRACKED_PREVIEW_BYTES = 64 * 1024;
var PRIVATE_STATE_FILES = /* @__PURE__ */ new Set(["bridge.sqlite", "bridge.sqlite-wal", "bridge.sqlite-shm"]);
var WALK_SKIP_DIRS = /* @__PURE__ */ new Set([
  ".git",
  "node_modules",
  "target",
  ".venv",
  "venv",
  "dist",
  "build",
  "__pycache__",
  ".cache",
  ".next",
  ".turbo"
]);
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
function isGitIgnored(worktree, targetPath) {
  try {
    execFileSync("git", ["check-ignore", "-q", targetPath], {
      cwd: worktree,
      stdio: ["ignore", "ignore", "ignore"]
    });
    return true;
  } catch {
    return false;
  }
}
function feedFileChunked(hash, label, fullPath, size, displayPath) {
  if (size > MAX_SINGLE_UNTRACKED_BYTES) {
    return `\u672A\u8FFD\u8E2A\u6587\u4EF6 ${displayPath} \u4F53\u79EF\u8FC7\u5927\uFF08${Math.round(size / (1024 * 1024))}MB > 16MB\uFF09\uFF0C\u8BF7\u5C06\u5176\u52A0\u5165 .gitignore \u6216\u79FB\u9664\u540E\u518D\u590D\u5BA1\u3002`;
  }
  hash.update(`${label}:${size}
`);
  const fd = openSync(fullPath, "r");
  const buf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, Math.max(1, size)));
  try {
    let remaining = size;
    while (remaining > 0) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
      remaining -= n;
    }
  } finally {
    closeSync(fd);
  }
  hash.update("\n");
  return null;
}
function hashDirectoryTree(hash, rootDir) {
  const state = { files: 0, bytes: 0 };
  const walk = (dir, relBase) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (WALK_SKIP_DIRS.has(ent.name) || PRIVATE_STATE_FILES.has(ent.name)) continue;
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (isPluginPrivatePath(rel)) continue;
      const full = join2(dir, ent.name);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        const err = walk(full, rel);
        if (err) return err;
      } else if (st.isSymbolicLink()) {
        state.files++;
        if (state.files > MAX_WALK_FILES) return `\u9644\u52A0\u76EE\u5F55 ${rootDir} \u6587\u4EF6\u6570\u8D85\u8FC7 ${MAX_WALK_FILES} \u4E0A\u9650\uFF0C\u8BF7\u7F29\u5C0F extraWritablePaths \u8303\u56F4\u3002`;
        feedFrame(hash, "extra_link_path", rel);
        feedFrame(hash, "extra_link_target", readlinkSync(full));
      } else if (st.isFile()) {
        state.files++;
        if (state.files > MAX_WALK_FILES) return `\u9644\u52A0\u76EE\u5F55 ${rootDir} \u6587\u4EF6\u6570\u8D85\u8FC7 ${MAX_WALK_FILES} \u4E0A\u9650\uFF0C\u8BF7\u7F29\u5C0F extraWritablePaths \u8303\u56F4\u3002`;
        state.bytes += st.size;
        if (state.bytes > MAX_WALK_BYTES) return `\u9644\u52A0\u76EE\u5F55 ${rootDir} \u603B\u5927\u5C0F\u8D85\u8FC7 64MB \u4E0A\u9650\uFF0C\u8BF7\u7F29\u5C0F extraWritablePaths \u8303\u56F4\u3002`;
        feedFrame(hash, "extra_file_path", rel);
        feedFrame(hash, "extra_file_mode", String(st.mode));
        const err = feedFileChunked(hash, "extra_file_bytes", full, st.size, rel);
        if (err) return err;
      }
    }
    return null;
  };
  return walk(rootDir, "");
}
function hashExtraPath(hash, extraPath) {
  if (!existsSync2(extraPath)) {
    feedFrame(hash, "extra_missing", extraPath);
    return null;
  }
  const canon = realpathSync(extraPath);
  feedFrame(hash, "extra_root", canon);
  const info = inspectWorkspace(canon);
  if (!info.isGit || isGitIgnored(info.worktree, canon)) {
    feedFrame(hash, "extra_kind", "tree");
    return hashDirectoryTree(hash, canon);
  }
  const relSub = relative(info.worktree, canon);
  const pathspec = relSub ? ["--", relSub] : [];
  feedFrame(hash, "extra_kind", "git");
  feedFrame(hash, "extra_git_root", info.worktree);
  feedFrame(hash, "extra_head", info.headSha);
  const wtDiff = info.headSha ? runGit(info.worktree, ["diff", "--binary", "--no-ext-diff", "HEAD", ...pathspec]) : runGit(info.worktree, ["diff", "--binary", "--no-ext-diff", ...pathspec]);
  feedFrame(hash, "extra_diff", wtDiff);
  const stagedDiff = runGit(info.worktree, ["diff", "--cached", "--binary", "--no-ext-diff", ...pathspec]);
  feedFrame(hash, "extra_diff_staged", stagedDiff);
  const statusRaw = runGit(info.worktree, ["status", "--porcelain=v1", "-z", "-uall", ...pathspec]).toString("utf8");
  feedFrame(hash, "extra_status", statusRaw);
  const untrackedRaw = runGit(info.worktree, ["ls-files", "--others", "--exclude-standard", "-z", ...pathspec]);
  const untrackedPaths = untrackedRaw.toString("utf8").split("\0").filter((p) => p.length > 0 && !isPluginPrivatePath(p)).sort();
  if (untrackedPaths.length > MAX_WALK_FILES) {
    return `\u9644\u52A0\u76EE\u5F55 ${canon} \u672A\u8FFD\u8E2A\u6587\u4EF6\u6570\u8D85\u8FC7 ${MAX_WALK_FILES} \u4E0A\u9650\uFF0C\u8BF7\u8865\u5145 .gitignore \u6216\u7F29\u5C0F\u8303\u56F4\u3002`;
  }
  let extraUntrackedBytes = 0;
  for (const rel of untrackedPaths) {
    const full = join2(info.worktree, rel);
    const st = lstatSync(full);
    feedFrame(hash, "extra_untracked_path", rel);
    feedFrame(hash, "extra_untracked_mode", String(st.mode));
    if (st.isSymbolicLink()) {
      feedFrame(hash, "extra_untracked_link", readlinkSync(full));
    } else if (st.isFile()) {
      extraUntrackedBytes += st.size;
      if (extraUntrackedBytes > MAX_WALK_BYTES) {
        return `\u9644\u52A0\u76EE\u5F55 ${canon} \u672A\u8FFD\u8E2A\u6587\u4EF6\u603B\u5927\u5C0F\u8D85\u8FC7 64MB \u4E0A\u9650\uFF0C\u8BF7\u8865\u5145 .gitignore \u6216\u7F29\u5C0F\u8303\u56F4\u3002`;
      }
      const err = feedFileChunked(hash, "extra_untracked_bytes", full, st.size, rel);
      if (err) return err;
    } else {
      return `\u9644\u52A0\u76EE\u5F55\u672A\u8FFD\u8E2A\u8DEF\u5F84 ${rel} \u4E0D\u662F\u5E38\u89C4\u6587\u4EF6\u6216\u8F6F\u94FE\u63A5\uFF0C\u65E0\u6CD5\u53EF\u9760\u8BA1\u7B97\u7248\u672C\u6458\u8981\u3002`;
    }
  }
  return null;
}
function computeRevision(worktree, baseSha, extraPaths = []) {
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
    if (untrackedPaths.length > MAX_WALK_FILES) {
      return { ok: false, reason: `\u672A\u8FFD\u8E2A\u6587\u4EF6\u6570\u8D85\u8FC7 ${MAX_WALK_FILES} \u4E0A\u9650\uFF0C\u8BF7\u8865\u5145 .gitignore \u540E\u518D\u8BA1\u7B97\u7248\u672C\u6458\u8981\u3002` };
    }
    let untrackedBytes = 0;
    for (const rel of untrackedPaths) {
      const full = join2(info.worktree, rel);
      const st = lstatSync(full);
      feedFrame(hash, "untracked_path", rel);
      feedFrame(hash, "untracked_mode", String(st.mode));
      if (st.isSymbolicLink()) {
        feedFrame(hash, "untracked_link", readlinkSync(full));
      } else if (st.isFile()) {
        untrackedBytes += st.size;
        if (untrackedBytes > MAX_WALK_BYTES) {
          return { ok: false, reason: "\u672A\u8FFD\u8E2A\u6587\u4EF6\u603B\u5927\u5C0F\u8D85\u8FC7 64MB \u4E0A\u9650\uFF0C\u8BF7\u5C06\u5927\u6587\u4EF6\u52A0\u5165 .gitignore \u540E\u518D\u8BA1\u7B97\u7248\u672C\u6458\u8981\u3002" };
        }
        const err = feedFileChunked(hash, "untracked_bytes", full, st.size, rel);
        if (err) return { ok: false, reason: err };
      } else {
        return { ok: false, reason: `\u672A\u8FFD\u8E2A\u8DEF\u5F84 ${rel} \u4E0D\u662F\u5E38\u89C4\u6587\u4EF6\u6216\u8F6F\u94FE\u63A5\uFF0C\u65E0\u6CD5\u53EF\u9760\u8BA1\u7B97\u7248\u672C\u6458\u8981\u3002` };
      }
    }
    const normalizedExtras = [
      ...new Set(
        extraPaths.map((p) => {
          if (!existsSync2(p)) return p;
          return realpathSync(p);
        })
      )
    ].filter((p) => p !== info.worktree).sort();
    for (const extra of normalizedExtras) {
      const err = hashExtraPath(hash, extra);
      if (err) return { ok: false, reason: err };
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

// src/status.ts
import { realpathSync as realpathSync2 } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

// node_modules/zod/v3/external.js
var external_exports = {};
__export(external_exports, {
  BRAND: () => BRAND,
  DIRTY: () => DIRTY,
  EMPTY_PATH: () => EMPTY_PATH,
  INVALID: () => INVALID,
  NEVER: () => NEVER,
  OK: () => OK,
  ParseStatus: () => ParseStatus,
  Schema: () => ZodType,
  ZodAny: () => ZodAny,
  ZodArray: () => ZodArray,
  ZodBigInt: () => ZodBigInt,
  ZodBoolean: () => ZodBoolean,
  ZodBranded: () => ZodBranded,
  ZodCatch: () => ZodCatch,
  ZodDate: () => ZodDate,
  ZodDefault: () => ZodDefault,
  ZodDiscriminatedUnion: () => ZodDiscriminatedUnion,
  ZodEffects: () => ZodEffects,
  ZodEnum: () => ZodEnum,
  ZodError: () => ZodError,
  ZodFirstPartyTypeKind: () => ZodFirstPartyTypeKind,
  ZodFunction: () => ZodFunction,
  ZodIntersection: () => ZodIntersection,
  ZodIssueCode: () => ZodIssueCode,
  ZodLazy: () => ZodLazy,
  ZodLiteral: () => ZodLiteral,
  ZodMap: () => ZodMap,
  ZodNaN: () => ZodNaN,
  ZodNativeEnum: () => ZodNativeEnum,
  ZodNever: () => ZodNever,
  ZodNull: () => ZodNull,
  ZodNullable: () => ZodNullable,
  ZodNumber: () => ZodNumber,
  ZodObject: () => ZodObject,
  ZodOptional: () => ZodOptional,
  ZodParsedType: () => ZodParsedType,
  ZodPipeline: () => ZodPipeline,
  ZodPromise: () => ZodPromise,
  ZodReadonly: () => ZodReadonly,
  ZodRecord: () => ZodRecord,
  ZodSchema: () => ZodType,
  ZodSet: () => ZodSet,
  ZodString: () => ZodString,
  ZodSymbol: () => ZodSymbol,
  ZodTransformer: () => ZodEffects,
  ZodTuple: () => ZodTuple,
  ZodType: () => ZodType,
  ZodUndefined: () => ZodUndefined,
  ZodUnion: () => ZodUnion,
  ZodUnknown: () => ZodUnknown,
  ZodVoid: () => ZodVoid,
  addIssueToContext: () => addIssueToContext,
  any: () => anyType,
  array: () => arrayType,
  bigint: () => bigIntType,
  boolean: () => booleanType,
  coerce: () => coerce,
  custom: () => custom,
  date: () => dateType,
  datetimeRegex: () => datetimeRegex,
  defaultErrorMap: () => en_default,
  discriminatedUnion: () => discriminatedUnionType,
  effect: () => effectsType,
  enum: () => enumType,
  function: () => functionType,
  getErrorMap: () => getErrorMap,
  getParsedType: () => getParsedType,
  instanceof: () => instanceOfType,
  intersection: () => intersectionType,
  isAborted: () => isAborted,
  isAsync: () => isAsync,
  isDirty: () => isDirty,
  isValid: () => isValid,
  late: () => late,
  lazy: () => lazyType,
  literal: () => literalType,
  makeIssue: () => makeIssue,
  map: () => mapType,
  nan: () => nanType,
  nativeEnum: () => nativeEnumType,
  never: () => neverType,
  null: () => nullType,
  nullable: () => nullableType,
  number: () => numberType,
  object: () => objectType,
  objectUtil: () => objectUtil,
  oboolean: () => oboolean,
  onumber: () => onumber,
  optional: () => optionalType,
  ostring: () => ostring,
  pipeline: () => pipelineType,
  preprocess: () => preprocessType,
  promise: () => promiseType,
  quotelessJson: () => quotelessJson,
  record: () => recordType,
  set: () => setType,
  setErrorMap: () => setErrorMap,
  strictObject: () => strictObjectType,
  string: () => stringType,
  symbol: () => symbolType,
  transformer: () => effectsType,
  tuple: () => tupleType,
  undefined: () => undefinedType,
  union: () => unionType,
  unknown: () => unknownType,
  util: () => util,
  void: () => voidType
});

// node_modules/zod/v3/helpers/util.js
var util;
(function(util2) {
  util2.assertEqual = (_) => {
  };
  function assertIs(_arg) {
  }
  util2.assertIs = assertIs;
  function assertNever(_x) {
    throw new Error();
  }
  util2.assertNever = assertNever;
  util2.arrayToEnum = (items) => {
    const obj = {};
    for (const item of items) {
      obj[item] = item;
    }
    return obj;
  };
  util2.getValidEnumValues = (obj) => {
    const validKeys = util2.objectKeys(obj).filter((k) => typeof obj[obj[k]] !== "number");
    const filtered = {};
    for (const k of validKeys) {
      filtered[k] = obj[k];
    }
    return util2.objectValues(filtered);
  };
  util2.objectValues = (obj) => {
    return util2.objectKeys(obj).map(function(e) {
      return obj[e];
    });
  };
  util2.objectKeys = typeof Object.keys === "function" ? (obj) => Object.keys(obj) : (object) => {
    const keys = [];
    for (const key in object) {
      if (Object.prototype.hasOwnProperty.call(object, key)) {
        keys.push(key);
      }
    }
    return keys;
  };
  util2.find = (arr, checker) => {
    for (const item of arr) {
      if (checker(item))
        return item;
    }
    return void 0;
  };
  util2.isInteger = typeof Number.isInteger === "function" ? (val) => Number.isInteger(val) : (val) => typeof val === "number" && Number.isFinite(val) && Math.floor(val) === val;
  function joinValues(array, separator = " | ") {
    return array.map((val) => typeof val === "string" ? `'${val}'` : val).join(separator);
  }
  util2.joinValues = joinValues;
  util2.jsonStringifyReplacer = (_, value) => {
    if (typeof value === "bigint") {
      return value.toString();
    }
    return value;
  };
})(util || (util = {}));
var objectUtil;
(function(objectUtil2) {
  objectUtil2.mergeShapes = (first, second) => {
    return {
      ...first,
      ...second
      // second overwrites first
    };
  };
})(objectUtil || (objectUtil = {}));
var ZodParsedType = util.arrayToEnum([
  "string",
  "nan",
  "number",
  "integer",
  "float",
  "boolean",
  "date",
  "bigint",
  "symbol",
  "function",
  "undefined",
  "null",
  "array",
  "object",
  "unknown",
  "promise",
  "void",
  "never",
  "map",
  "set"
]);
var getParsedType = (data) => {
  const t = typeof data;
  switch (t) {
    case "undefined":
      return ZodParsedType.undefined;
    case "string":
      return ZodParsedType.string;
    case "number":
      return Number.isNaN(data) ? ZodParsedType.nan : ZodParsedType.number;
    case "boolean":
      return ZodParsedType.boolean;
    case "function":
      return ZodParsedType.function;
    case "bigint":
      return ZodParsedType.bigint;
    case "symbol":
      return ZodParsedType.symbol;
    case "object":
      if (Array.isArray(data)) {
        return ZodParsedType.array;
      }
      if (data === null) {
        return ZodParsedType.null;
      }
      if (data.then && typeof data.then === "function" && data.catch && typeof data.catch === "function") {
        return ZodParsedType.promise;
      }
      if (typeof Map !== "undefined" && data instanceof Map) {
        return ZodParsedType.map;
      }
      if (typeof Set !== "undefined" && data instanceof Set) {
        return ZodParsedType.set;
      }
      if (typeof Date !== "undefined" && data instanceof Date) {
        return ZodParsedType.date;
      }
      return ZodParsedType.object;
    default:
      return ZodParsedType.unknown;
  }
};

// node_modules/zod/v3/ZodError.js
var ZodIssueCode = util.arrayToEnum([
  "invalid_type",
  "invalid_literal",
  "custom",
  "invalid_union",
  "invalid_union_discriminator",
  "invalid_enum_value",
  "unrecognized_keys",
  "invalid_arguments",
  "invalid_return_type",
  "invalid_date",
  "invalid_string",
  "too_small",
  "too_big",
  "invalid_intersection_types",
  "not_multiple_of",
  "not_finite"
]);
var quotelessJson = (obj) => {
  const json = JSON.stringify(obj, null, 2);
  return json.replace(/"([^"]+)":/g, "$1:");
};
var ZodError = class _ZodError extends Error {
  get errors() {
    return this.issues;
  }
  constructor(issues) {
    super();
    this.issues = [];
    this.addIssue = (sub) => {
      this.issues = [...this.issues, sub];
    };
    this.addIssues = (subs = []) => {
      this.issues = [...this.issues, ...subs];
    };
    const actualProto = new.target.prototype;
    if (Object.setPrototypeOf) {
      Object.setPrototypeOf(this, actualProto);
    } else {
      this.__proto__ = actualProto;
    }
    this.name = "ZodError";
    this.issues = issues;
  }
  format(_mapper) {
    const mapper = _mapper || function(issue) {
      return issue.message;
    };
    const fieldErrors = { _errors: [] };
    const processError = (error) => {
      for (const issue of error.issues) {
        if (issue.code === "invalid_union") {
          issue.unionErrors.map(processError);
        } else if (issue.code === "invalid_return_type") {
          processError(issue.returnTypeError);
        } else if (issue.code === "invalid_arguments") {
          processError(issue.argumentsError);
        } else if (issue.path.length === 0) {
          fieldErrors._errors.push(mapper(issue));
        } else {
          let curr = fieldErrors;
          let i = 0;
          while (i < issue.path.length) {
            const el = issue.path[i];
            const terminal = i === issue.path.length - 1;
            if (!terminal) {
              curr[el] = curr[el] || { _errors: [] };
            } else {
              curr[el] = curr[el] || { _errors: [] };
              curr[el]._errors.push(mapper(issue));
            }
            curr = curr[el];
            i++;
          }
        }
      }
    };
    processError(this);
    return fieldErrors;
  }
  static assert(value) {
    if (!(value instanceof _ZodError)) {
      throw new Error(`Not a ZodError: ${value}`);
    }
  }
  toString() {
    return this.message;
  }
  get message() {
    return JSON.stringify(this.issues, util.jsonStringifyReplacer, 2);
  }
  get isEmpty() {
    return this.issues.length === 0;
  }
  flatten(mapper = (issue) => issue.message) {
    const fieldErrors = {};
    const formErrors = [];
    for (const sub of this.issues) {
      if (sub.path.length > 0) {
        const firstEl = sub.path[0];
        fieldErrors[firstEl] = fieldErrors[firstEl] || [];
        fieldErrors[firstEl].push(mapper(sub));
      } else {
        formErrors.push(mapper(sub));
      }
    }
    return { formErrors, fieldErrors };
  }
  get formErrors() {
    return this.flatten();
  }
};
ZodError.create = (issues) => {
  const error = new ZodError(issues);
  return error;
};

// node_modules/zod/v3/locales/en.js
var errorMap = (issue, _ctx) => {
  let message;
  switch (issue.code) {
    case ZodIssueCode.invalid_type:
      if (issue.received === ZodParsedType.undefined) {
        message = "Required";
      } else {
        message = `Expected ${issue.expected}, received ${issue.received}`;
      }
      break;
    case ZodIssueCode.invalid_literal:
      message = `Invalid literal value, expected ${JSON.stringify(issue.expected, util.jsonStringifyReplacer)}`;
      break;
    case ZodIssueCode.unrecognized_keys:
      message = `Unrecognized key(s) in object: ${util.joinValues(issue.keys, ", ")}`;
      break;
    case ZodIssueCode.invalid_union:
      message = `Invalid input`;
      break;
    case ZodIssueCode.invalid_union_discriminator:
      message = `Invalid discriminator value. Expected ${util.joinValues(issue.options)}`;
      break;
    case ZodIssueCode.invalid_enum_value:
      message = `Invalid enum value. Expected ${util.joinValues(issue.options)}, received '${issue.received}'`;
      break;
    case ZodIssueCode.invalid_arguments:
      message = `Invalid function arguments`;
      break;
    case ZodIssueCode.invalid_return_type:
      message = `Invalid function return type`;
      break;
    case ZodIssueCode.invalid_date:
      message = `Invalid date`;
      break;
    case ZodIssueCode.invalid_string:
      if (typeof issue.validation === "object") {
        if ("includes" in issue.validation) {
          message = `Invalid input: must include "${issue.validation.includes}"`;
          if (typeof issue.validation.position === "number") {
            message = `${message} at one or more positions greater than or equal to ${issue.validation.position}`;
          }
        } else if ("startsWith" in issue.validation) {
          message = `Invalid input: must start with "${issue.validation.startsWith}"`;
        } else if ("endsWith" in issue.validation) {
          message = `Invalid input: must end with "${issue.validation.endsWith}"`;
        } else {
          util.assertNever(issue.validation);
        }
      } else if (issue.validation !== "regex") {
        message = `Invalid ${issue.validation}`;
      } else {
        message = "Invalid";
      }
      break;
    case ZodIssueCode.too_small:
      if (issue.type === "array")
        message = `Array must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `more than`} ${issue.minimum} element(s)`;
      else if (issue.type === "string")
        message = `String must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `over`} ${issue.minimum} character(s)`;
      else if (issue.type === "number")
        message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
      else if (issue.type === "bigint")
        message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
      else if (issue.type === "date")
        message = `Date must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${new Date(Number(issue.minimum))}`;
      else
        message = "Invalid input";
      break;
    case ZodIssueCode.too_big:
      if (issue.type === "array")
        message = `Array must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `less than`} ${issue.maximum} element(s)`;
      else if (issue.type === "string")
        message = `String must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `under`} ${issue.maximum} character(s)`;
      else if (issue.type === "number")
        message = `Number must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
      else if (issue.type === "bigint")
        message = `BigInt must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
      else if (issue.type === "date")
        message = `Date must be ${issue.exact ? `exactly` : issue.inclusive ? `smaller than or equal to` : `smaller than`} ${new Date(Number(issue.maximum))}`;
      else
        message = "Invalid input";
      break;
    case ZodIssueCode.custom:
      message = `Invalid input`;
      break;
    case ZodIssueCode.invalid_intersection_types:
      message = `Intersection results could not be merged`;
      break;
    case ZodIssueCode.not_multiple_of:
      message = `Number must be a multiple of ${issue.multipleOf}`;
      break;
    case ZodIssueCode.not_finite:
      message = "Number must be finite";
      break;
    default:
      message = _ctx.defaultError;
      util.assertNever(issue);
  }
  return { message };
};
var en_default = errorMap;

// node_modules/zod/v3/errors.js
var overrideErrorMap = en_default;
function setErrorMap(map) {
  overrideErrorMap = map;
}
function getErrorMap() {
  return overrideErrorMap;
}

// node_modules/zod/v3/helpers/parseUtil.js
var makeIssue = (params) => {
  const { data, path, errorMaps, issueData } = params;
  const fullPath = [...path, ...issueData.path || []];
  const fullIssue = {
    ...issueData,
    path: fullPath
  };
  if (issueData.message !== void 0) {
    return {
      ...issueData,
      path: fullPath,
      message: issueData.message
    };
  }
  let errorMessage = "";
  const maps = errorMaps.filter((m) => !!m).slice().reverse();
  for (const map of maps) {
    errorMessage = map(fullIssue, { data, defaultError: errorMessage }).message;
  }
  return {
    ...issueData,
    path: fullPath,
    message: errorMessage
  };
};
var EMPTY_PATH = [];
function addIssueToContext(ctx, issueData) {
  const overrideMap = getErrorMap();
  const issue = makeIssue({
    issueData,
    data: ctx.data,
    path: ctx.path,
    errorMaps: [
      ctx.common.contextualErrorMap,
      // contextual error map is first priority
      ctx.schemaErrorMap,
      // then schema-bound map if available
      overrideMap,
      // then global override map
      overrideMap === en_default ? void 0 : en_default
      // then global default map
    ].filter((x) => !!x)
  });
  ctx.common.issues.push(issue);
}
var ParseStatus = class _ParseStatus {
  constructor() {
    this.value = "valid";
  }
  dirty() {
    if (this.value === "valid")
      this.value = "dirty";
  }
  abort() {
    if (this.value !== "aborted")
      this.value = "aborted";
  }
  static mergeArray(status, results) {
    const arrayValue = [];
    for (const s of results) {
      if (s.status === "aborted")
        return INVALID;
      if (s.status === "dirty")
        status.dirty();
      arrayValue.push(s.value);
    }
    return { status: status.value, value: arrayValue };
  }
  static async mergeObjectAsync(status, pairs) {
    const syncPairs = [];
    for (const pair of pairs) {
      const key = await pair.key;
      const value = await pair.value;
      syncPairs.push({
        key,
        value
      });
    }
    return _ParseStatus.mergeObjectSync(status, syncPairs);
  }
  static mergeObjectSync(status, pairs) {
    const finalObject = {};
    for (const pair of pairs) {
      const { key, value } = pair;
      if (key.status === "aborted")
        return INVALID;
      if (value.status === "aborted")
        return INVALID;
      if (key.status === "dirty")
        status.dirty();
      if (value.status === "dirty")
        status.dirty();
      if (key.value !== "__proto__" && (typeof value.value !== "undefined" || pair.alwaysSet)) {
        finalObject[key.value] = value.value;
      }
    }
    return { status: status.value, value: finalObject };
  }
};
var INVALID = Object.freeze({
  status: "aborted"
});
var DIRTY = (value) => ({ status: "dirty", value });
var OK = (value) => ({ status: "valid", value });
var isAborted = (x) => x.status === "aborted";
var isDirty = (x) => x.status === "dirty";
var isValid = (x) => x.status === "valid";
var isAsync = (x) => typeof Promise !== "undefined" && x instanceof Promise;

// node_modules/zod/v3/helpers/errorUtil.js
var errorUtil;
(function(errorUtil2) {
  errorUtil2.errToObj = (message) => typeof message === "string" ? { message } : message || {};
  errorUtil2.toString = (message) => typeof message === "string" ? message : message?.message;
})(errorUtil || (errorUtil = {}));

// node_modules/zod/v3/types.js
var ParseInputLazyPath = class {
  constructor(parent, value, path, key) {
    this._cachedPath = [];
    this.parent = parent;
    this.data = value;
    this._path = path;
    this._key = key;
  }
  get path() {
    if (!this._cachedPath.length) {
      if (Array.isArray(this._key)) {
        this._cachedPath.push(...this._path, ...this._key);
      } else {
        this._cachedPath.push(...this._path, this._key);
      }
    }
    return this._cachedPath;
  }
};
var handleResult = (ctx, result) => {
  if (isValid(result)) {
    return { success: true, data: result.value };
  } else {
    if (!ctx.common.issues.length) {
      throw new Error("Validation failed but no issues detected.");
    }
    return {
      success: false,
      get error() {
        if (this._error)
          return this._error;
        const error = new ZodError(ctx.common.issues);
        this._error = error;
        return this._error;
      }
    };
  }
};
function processCreateParams(params) {
  if (!params)
    return {};
  const { errorMap: errorMap2, invalid_type_error, required_error, description } = params;
  if (errorMap2 && (invalid_type_error || required_error)) {
    throw new Error(`Can't use "invalid_type_error" or "required_error" in conjunction with custom error map.`);
  }
  if (errorMap2)
    return { errorMap: errorMap2, description };
  const customMap = (iss, ctx) => {
    const { message } = params;
    if (iss.code === "invalid_enum_value") {
      return { message: message ?? ctx.defaultError };
    }
    if (typeof ctx.data === "undefined") {
      return { message: message ?? required_error ?? ctx.defaultError };
    }
    if (iss.code !== "invalid_type")
      return { message: ctx.defaultError };
    return { message: message ?? invalid_type_error ?? ctx.defaultError };
  };
  return { errorMap: customMap, description };
}
var ZodType = class {
  get description() {
    return this._def.description;
  }
  _getType(input) {
    return getParsedType(input.data);
  }
  _getOrReturnCtx(input, ctx) {
    return ctx || {
      common: input.parent.common,
      data: input.data,
      parsedType: getParsedType(input.data),
      schemaErrorMap: this._def.errorMap,
      path: input.path,
      parent: input.parent
    };
  }
  _processInputParams(input) {
    return {
      status: new ParseStatus(),
      ctx: {
        common: input.parent.common,
        data: input.data,
        parsedType: getParsedType(input.data),
        schemaErrorMap: this._def.errorMap,
        path: input.path,
        parent: input.parent
      }
    };
  }
  _parseSync(input) {
    const result = this._parse(input);
    if (isAsync(result)) {
      throw new Error("Synchronous parse encountered promise.");
    }
    return result;
  }
  _parseAsync(input) {
    const result = this._parse(input);
    return Promise.resolve(result);
  }
  parse(data, params) {
    const result = this.safeParse(data, params);
    if (result.success)
      return result.data;
    throw result.error;
  }
  safeParse(data, params) {
    const ctx = {
      common: {
        issues: [],
        async: params?.async ?? false,
        contextualErrorMap: params?.errorMap
      },
      path: params?.path || [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    const result = this._parseSync({ data, path: ctx.path, parent: ctx });
    return handleResult(ctx, result);
  }
  "~validate"(data) {
    const ctx = {
      common: {
        issues: [],
        async: !!this["~standard"].async
      },
      path: [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    if (!this["~standard"].async) {
      try {
        const result = this._parseSync({ data, path: [], parent: ctx });
        return isValid(result) ? {
          value: result.value
        } : {
          issues: ctx.common.issues
        };
      } catch (err) {
        if (err?.message?.toLowerCase()?.includes("encountered")) {
          this["~standard"].async = true;
        }
        ctx.common = {
          issues: [],
          async: true
        };
      }
    }
    return this._parseAsync({ data, path: [], parent: ctx }).then((result) => isValid(result) ? {
      value: result.value
    } : {
      issues: ctx.common.issues
    });
  }
  async parseAsync(data, params) {
    const result = await this.safeParseAsync(data, params);
    if (result.success)
      return result.data;
    throw result.error;
  }
  async safeParseAsync(data, params) {
    const ctx = {
      common: {
        issues: [],
        contextualErrorMap: params?.errorMap,
        async: true
      },
      path: params?.path || [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    const maybeAsyncResult = this._parse({ data, path: ctx.path, parent: ctx });
    const result = await (isAsync(maybeAsyncResult) ? maybeAsyncResult : Promise.resolve(maybeAsyncResult));
    return handleResult(ctx, result);
  }
  refine(check, message) {
    const getIssueProperties = (val) => {
      if (typeof message === "string" || typeof message === "undefined") {
        return { message };
      } else if (typeof message === "function") {
        return message(val);
      } else {
        return message;
      }
    };
    return this._refinement((val, ctx) => {
      const result = check(val);
      const setError = () => ctx.addIssue({
        code: ZodIssueCode.custom,
        ...getIssueProperties(val)
      });
      if (typeof Promise !== "undefined" && result instanceof Promise) {
        return result.then((data) => {
          if (!data) {
            setError();
            return false;
          } else {
            return true;
          }
        });
      }
      if (!result) {
        setError();
        return false;
      } else {
        return true;
      }
    });
  }
  refinement(check, refinementData) {
    return this._refinement((val, ctx) => {
      if (!check(val)) {
        ctx.addIssue(typeof refinementData === "function" ? refinementData(val, ctx) : refinementData);
        return false;
      } else {
        return true;
      }
    });
  }
  _refinement(refinement) {
    return new ZodEffects({
      schema: this,
      typeName: ZodFirstPartyTypeKind.ZodEffects,
      effect: { type: "refinement", refinement }
    });
  }
  superRefine(refinement) {
    return this._refinement(refinement);
  }
  constructor(def) {
    this.spa = this.safeParseAsync;
    this._def = def;
    this.parse = this.parse.bind(this);
    this.safeParse = this.safeParse.bind(this);
    this.parseAsync = this.parseAsync.bind(this);
    this.safeParseAsync = this.safeParseAsync.bind(this);
    this.spa = this.spa.bind(this);
    this.refine = this.refine.bind(this);
    this.refinement = this.refinement.bind(this);
    this.superRefine = this.superRefine.bind(this);
    this.optional = this.optional.bind(this);
    this.nullable = this.nullable.bind(this);
    this.nullish = this.nullish.bind(this);
    this.array = this.array.bind(this);
    this.promise = this.promise.bind(this);
    this.or = this.or.bind(this);
    this.and = this.and.bind(this);
    this.transform = this.transform.bind(this);
    this.brand = this.brand.bind(this);
    this.default = this.default.bind(this);
    this.catch = this.catch.bind(this);
    this.describe = this.describe.bind(this);
    this.pipe = this.pipe.bind(this);
    this.readonly = this.readonly.bind(this);
    this.isNullable = this.isNullable.bind(this);
    this.isOptional = this.isOptional.bind(this);
    this["~standard"] = {
      version: 1,
      vendor: "zod",
      validate: (data) => this["~validate"](data)
    };
  }
  optional() {
    return ZodOptional.create(this, this._def);
  }
  nullable() {
    return ZodNullable.create(this, this._def);
  }
  nullish() {
    return this.nullable().optional();
  }
  array() {
    return ZodArray.create(this);
  }
  promise() {
    return ZodPromise.create(this, this._def);
  }
  or(option) {
    return ZodUnion.create([this, option], this._def);
  }
  and(incoming) {
    return ZodIntersection.create(this, incoming, this._def);
  }
  transform(transform) {
    return new ZodEffects({
      ...processCreateParams(this._def),
      schema: this,
      typeName: ZodFirstPartyTypeKind.ZodEffects,
      effect: { type: "transform", transform }
    });
  }
  default(def) {
    const defaultValueFunc = typeof def === "function" ? def : () => def;
    return new ZodDefault({
      ...processCreateParams(this._def),
      innerType: this,
      defaultValue: defaultValueFunc,
      typeName: ZodFirstPartyTypeKind.ZodDefault
    });
  }
  brand() {
    return new ZodBranded({
      typeName: ZodFirstPartyTypeKind.ZodBranded,
      type: this,
      ...processCreateParams(this._def)
    });
  }
  catch(def) {
    const catchValueFunc = typeof def === "function" ? def : () => def;
    return new ZodCatch({
      ...processCreateParams(this._def),
      innerType: this,
      catchValue: catchValueFunc,
      typeName: ZodFirstPartyTypeKind.ZodCatch
    });
  }
  describe(description) {
    const This = this.constructor;
    return new This({
      ...this._def,
      description
    });
  }
  pipe(target) {
    return ZodPipeline.create(this, target);
  }
  readonly() {
    return ZodReadonly.create(this);
  }
  isOptional() {
    return this.safeParse(void 0).success;
  }
  isNullable() {
    return this.safeParse(null).success;
  }
};
var cuidRegex = /^c[^\s-]{8,}$/i;
var cuid2Regex = /^[0-9a-z]+$/;
var ulidRegex = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
var uuidRegex = /^[0-9a-fA-F]{8}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{12}$/i;
var nanoidRegex = /^[a-z0-9_-]{21}$/i;
var jwtRegex = /^[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]*$/;
var durationRegex = /^[-+]?P(?!$)(?:(?:[-+]?\d+Y)|(?:[-+]?\d+[.,]\d+Y$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:(?:[-+]?\d+W)|(?:[-+]?\d+[.,]\d+W$))?(?:(?:[-+]?\d+D)|(?:[-+]?\d+[.,]\d+D$))?(?:T(?=[\d+-])(?:(?:[-+]?\d+H)|(?:[-+]?\d+[.,]\d+H$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:[-+]?\d+(?:[.,]\d+)?S)?)??$/;
var emailRegex = /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-\.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$/i;
var _emojiRegex = `^(\\p{Extended_Pictographic}|\\p{Emoji_Component})+$`;
var emojiRegex;
var ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/;
var ipv4CidrRegex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\/(3[0-2]|[12]?[0-9])$/;
var ipv6Regex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))$/;
var ipv6CidrRegex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))\/(12[0-8]|1[01][0-9]|[1-9]?[0-9])$/;
var base64Regex = /^([0-9a-zA-Z+/]{4})*(([0-9a-zA-Z+/]{2}==)|([0-9a-zA-Z+/]{3}=))?$/;
var base64urlRegex = /^([0-9a-zA-Z-_]{4})*(([0-9a-zA-Z-_]{2}(==)?)|([0-9a-zA-Z-_]{3}(=)?))?$/;
var dateRegexSource = `((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))`;
var dateRegex = new RegExp(`^${dateRegexSource}$`);
function timeRegexSource(args) {
  let secondsRegexSource = `[0-5]\\d`;
  if (args.precision) {
    secondsRegexSource = `${secondsRegexSource}\\.\\d{${args.precision}}`;
  } else if (args.precision == null) {
    secondsRegexSource = `${secondsRegexSource}(\\.\\d+)?`;
  }
  const secondsQuantifier = args.precision ? "+" : "?";
  return `([01]\\d|2[0-3]):[0-5]\\d(:${secondsRegexSource})${secondsQuantifier}`;
}
function timeRegex(args) {
  return new RegExp(`^${timeRegexSource(args)}$`);
}
function datetimeRegex(args) {
  let regex = `${dateRegexSource}T${timeRegexSource(args)}`;
  const opts = [];
  opts.push(args.local ? `Z?` : `Z`);
  if (args.offset)
    opts.push(`([+-]\\d{2}:?\\d{2})`);
  regex = `${regex}(${opts.join("|")})`;
  return new RegExp(`^${regex}$`);
}
function isValidIP(ip, version) {
  if ((version === "v4" || !version) && ipv4Regex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6Regex.test(ip)) {
    return true;
  }
  return false;
}
function isValidJWT(jwt, alg) {
  if (!jwtRegex.test(jwt))
    return false;
  try {
    const [header] = jwt.split(".");
    if (!header)
      return false;
    const base64 = header.replace(/-/g, "+").replace(/_/g, "/").padEnd(header.length + (4 - header.length % 4) % 4, "=");
    const decoded = JSON.parse(atob(base64));
    if (typeof decoded !== "object" || decoded === null)
      return false;
    if ("typ" in decoded && decoded?.typ !== "JWT")
      return false;
    if (!decoded.alg)
      return false;
    if (alg && decoded.alg !== alg)
      return false;
    return true;
  } catch {
    return false;
  }
}
function isValidCidr(ip, version) {
  if ((version === "v4" || !version) && ipv4CidrRegex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6CidrRegex.test(ip)) {
    return true;
  }
  return false;
}
var ZodString = class _ZodString extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = String(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.string) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.string,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    const status = new ParseStatus();
    let ctx = void 0;
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        if (input.data.length < check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            minimum: check.value,
            type: "string",
            inclusive: true,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        if (input.data.length > check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            maximum: check.value,
            type: "string",
            inclusive: true,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "length") {
        const tooBig = input.data.length > check.value;
        const tooSmall = input.data.length < check.value;
        if (tooBig || tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          if (tooBig) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_big,
              maximum: check.value,
              type: "string",
              inclusive: true,
              exact: true,
              message: check.message
            });
          } else if (tooSmall) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_small,
              minimum: check.value,
              type: "string",
              inclusive: true,
              exact: true,
              message: check.message
            });
          }
          status.dirty();
        }
      } else if (check.kind === "email") {
        if (!emailRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "email",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "emoji") {
        if (!emojiRegex) {
          emojiRegex = new RegExp(_emojiRegex, "u");
        }
        if (!emojiRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "emoji",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "uuid") {
        if (!uuidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "uuid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "nanoid") {
        if (!nanoidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "nanoid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cuid") {
        if (!cuidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cuid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cuid2") {
        if (!cuid2Regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cuid2",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "ulid") {
        if (!ulidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "ulid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "url") {
        try {
          new URL(input.data);
        } catch {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "url",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "regex") {
        check.regex.lastIndex = 0;
        const testResult = check.regex.test(input.data);
        if (!testResult) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "regex",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "trim") {
        input.data = input.data.trim();
      } else if (check.kind === "includes") {
        if (!input.data.includes(check.value, check.position)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { includes: check.value, position: check.position },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "toLowerCase") {
        input.data = input.data.toLowerCase();
      } else if (check.kind === "toUpperCase") {
        input.data = input.data.toUpperCase();
      } else if (check.kind === "startsWith") {
        if (!input.data.startsWith(check.value)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { startsWith: check.value },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "endsWith") {
        if (!input.data.endsWith(check.value)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { endsWith: check.value },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "datetime") {
        const regex = datetimeRegex(check);
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "datetime",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "date") {
        const regex = dateRegex;
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "date",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "time") {
        const regex = timeRegex(check);
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "time",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "duration") {
        if (!durationRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "duration",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "ip") {
        if (!isValidIP(input.data, check.version)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "ip",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "jwt") {
        if (!isValidJWT(input.data, check.alg)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "jwt",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cidr") {
        if (!isValidCidr(input.data, check.version)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cidr",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "base64") {
        if (!base64Regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "base64",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "base64url") {
        if (!base64urlRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "base64url",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  _regex(regex, validation, message) {
    return this.refinement((data) => regex.test(data), {
      validation,
      code: ZodIssueCode.invalid_string,
      ...errorUtil.errToObj(message)
    });
  }
  _addCheck(check) {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  email(message) {
    return this._addCheck({ kind: "email", ...errorUtil.errToObj(message) });
  }
  url(message) {
    return this._addCheck({ kind: "url", ...errorUtil.errToObj(message) });
  }
  emoji(message) {
    return this._addCheck({ kind: "emoji", ...errorUtil.errToObj(message) });
  }
  uuid(message) {
    return this._addCheck({ kind: "uuid", ...errorUtil.errToObj(message) });
  }
  nanoid(message) {
    return this._addCheck({ kind: "nanoid", ...errorUtil.errToObj(message) });
  }
  cuid(message) {
    return this._addCheck({ kind: "cuid", ...errorUtil.errToObj(message) });
  }
  cuid2(message) {
    return this._addCheck({ kind: "cuid2", ...errorUtil.errToObj(message) });
  }
  ulid(message) {
    return this._addCheck({ kind: "ulid", ...errorUtil.errToObj(message) });
  }
  base64(message) {
    return this._addCheck({ kind: "base64", ...errorUtil.errToObj(message) });
  }
  base64url(message) {
    return this._addCheck({
      kind: "base64url",
      ...errorUtil.errToObj(message)
    });
  }
  jwt(options) {
    return this._addCheck({ kind: "jwt", ...errorUtil.errToObj(options) });
  }
  ip(options) {
    return this._addCheck({ kind: "ip", ...errorUtil.errToObj(options) });
  }
  cidr(options) {
    return this._addCheck({ kind: "cidr", ...errorUtil.errToObj(options) });
  }
  datetime(options) {
    if (typeof options === "string") {
      return this._addCheck({
        kind: "datetime",
        precision: null,
        offset: false,
        local: false,
        message: options
      });
    }
    return this._addCheck({
      kind: "datetime",
      precision: typeof options?.precision === "undefined" ? null : options?.precision,
      offset: options?.offset ?? false,
      local: options?.local ?? false,
      ...errorUtil.errToObj(options?.message)
    });
  }
  date(message) {
    return this._addCheck({ kind: "date", message });
  }
  time(options) {
    if (typeof options === "string") {
      return this._addCheck({
        kind: "time",
        precision: null,
        message: options
      });
    }
    return this._addCheck({
      kind: "time",
      precision: typeof options?.precision === "undefined" ? null : options?.precision,
      ...errorUtil.errToObj(options?.message)
    });
  }
  duration(message) {
    return this._addCheck({ kind: "duration", ...errorUtil.errToObj(message) });
  }
  regex(regex, message) {
    return this._addCheck({
      kind: "regex",
      regex,
      ...errorUtil.errToObj(message)
    });
  }
  includes(value, options) {
    return this._addCheck({
      kind: "includes",
      value,
      position: options?.position,
      ...errorUtil.errToObj(options?.message)
    });
  }
  startsWith(value, message) {
    return this._addCheck({
      kind: "startsWith",
      value,
      ...errorUtil.errToObj(message)
    });
  }
  endsWith(value, message) {
    return this._addCheck({
      kind: "endsWith",
      value,
      ...errorUtil.errToObj(message)
    });
  }
  min(minLength, message) {
    return this._addCheck({
      kind: "min",
      value: minLength,
      ...errorUtil.errToObj(message)
    });
  }
  max(maxLength, message) {
    return this._addCheck({
      kind: "max",
      value: maxLength,
      ...errorUtil.errToObj(message)
    });
  }
  length(len, message) {
    return this._addCheck({
      kind: "length",
      value: len,
      ...errorUtil.errToObj(message)
    });
  }
  /**
   * Equivalent to `.min(1)`
   */
  nonempty(message) {
    return this.min(1, errorUtil.errToObj(message));
  }
  trim() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "trim" }]
    });
  }
  toLowerCase() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "toLowerCase" }]
    });
  }
  toUpperCase() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "toUpperCase" }]
    });
  }
  get isDatetime() {
    return !!this._def.checks.find((ch) => ch.kind === "datetime");
  }
  get isDate() {
    return !!this._def.checks.find((ch) => ch.kind === "date");
  }
  get isTime() {
    return !!this._def.checks.find((ch) => ch.kind === "time");
  }
  get isDuration() {
    return !!this._def.checks.find((ch) => ch.kind === "duration");
  }
  get isEmail() {
    return !!this._def.checks.find((ch) => ch.kind === "email");
  }
  get isURL() {
    return !!this._def.checks.find((ch) => ch.kind === "url");
  }
  get isEmoji() {
    return !!this._def.checks.find((ch) => ch.kind === "emoji");
  }
  get isUUID() {
    return !!this._def.checks.find((ch) => ch.kind === "uuid");
  }
  get isNANOID() {
    return !!this._def.checks.find((ch) => ch.kind === "nanoid");
  }
  get isCUID() {
    return !!this._def.checks.find((ch) => ch.kind === "cuid");
  }
  get isCUID2() {
    return !!this._def.checks.find((ch) => ch.kind === "cuid2");
  }
  get isULID() {
    return !!this._def.checks.find((ch) => ch.kind === "ulid");
  }
  get isIP() {
    return !!this._def.checks.find((ch) => ch.kind === "ip");
  }
  get isCIDR() {
    return !!this._def.checks.find((ch) => ch.kind === "cidr");
  }
  get isBase64() {
    return !!this._def.checks.find((ch) => ch.kind === "base64");
  }
  get isBase64url() {
    return !!this._def.checks.find((ch) => ch.kind === "base64url");
  }
  get minLength() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxLength() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
};
ZodString.create = (params) => {
  return new ZodString({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodString,
    coerce: params?.coerce ?? false,
    ...processCreateParams(params)
  });
};
function floatSafeRemainder(val, step) {
  const valDecCount = (val.toString().split(".")[1] || "").length;
  const stepDecCount = (step.toString().split(".")[1] || "").length;
  const decCount = valDecCount > stepDecCount ? valDecCount : stepDecCount;
  const valInt = Number.parseInt(val.toFixed(decCount).replace(".", ""));
  const stepInt = Number.parseInt(step.toFixed(decCount).replace(".", ""));
  return valInt % stepInt / 10 ** decCount;
}
var ZodNumber = class _ZodNumber extends ZodType {
  constructor() {
    super(...arguments);
    this.min = this.gte;
    this.max = this.lte;
    this.step = this.multipleOf;
  }
  _parse(input) {
    if (this._def.coerce) {
      input.data = Number(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.number) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.number,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    let ctx = void 0;
    const status = new ParseStatus();
    for (const check of this._def.checks) {
      if (check.kind === "int") {
        if (!util.isInteger(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: "integer",
            received: "float",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "min") {
        const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
        if (tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            minimum: check.value,
            type: "number",
            inclusive: check.inclusive,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
        if (tooBig) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            maximum: check.value,
            type: "number",
            inclusive: check.inclusive,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "multipleOf") {
        if (floatSafeRemainder(input.data, check.value) !== 0) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_multiple_of,
            multipleOf: check.value,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "finite") {
        if (!Number.isFinite(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_finite,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  gte(value, message) {
    return this.setLimit("min", value, true, errorUtil.toString(message));
  }
  gt(value, message) {
    return this.setLimit("min", value, false, errorUtil.toString(message));
  }
  lte(value, message) {
    return this.setLimit("max", value, true, errorUtil.toString(message));
  }
  lt(value, message) {
    return this.setLimit("max", value, false, errorUtil.toString(message));
  }
  setLimit(kind, value, inclusive, message) {
    return new _ZodNumber({
      ...this._def,
      checks: [
        ...this._def.checks,
        {
          kind,
          value,
          inclusive,
          message: errorUtil.toString(message)
        }
      ]
    });
  }
  _addCheck(check) {
    return new _ZodNumber({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  int(message) {
    return this._addCheck({
      kind: "int",
      message: errorUtil.toString(message)
    });
  }
  positive(message) {
    return this._addCheck({
      kind: "min",
      value: 0,
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  negative(message) {
    return this._addCheck({
      kind: "max",
      value: 0,
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  nonpositive(message) {
    return this._addCheck({
      kind: "max",
      value: 0,
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  nonnegative(message) {
    return this._addCheck({
      kind: "min",
      value: 0,
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  multipleOf(value, message) {
    return this._addCheck({
      kind: "multipleOf",
      value,
      message: errorUtil.toString(message)
    });
  }
  finite(message) {
    return this._addCheck({
      kind: "finite",
      message: errorUtil.toString(message)
    });
  }
  safe(message) {
    return this._addCheck({
      kind: "min",
      inclusive: true,
      value: Number.MIN_SAFE_INTEGER,
      message: errorUtil.toString(message)
    })._addCheck({
      kind: "max",
      inclusive: true,
      value: Number.MAX_SAFE_INTEGER,
      message: errorUtil.toString(message)
    });
  }
  get minValue() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxValue() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
  get isInt() {
    return !!this._def.checks.find((ch) => ch.kind === "int" || ch.kind === "multipleOf" && util.isInteger(ch.value));
  }
  get isFinite() {
    let max = null;
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "finite" || ch.kind === "int" || ch.kind === "multipleOf") {
        return true;
      } else if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      } else if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return Number.isFinite(min) && Number.isFinite(max);
  }
};
ZodNumber.create = (params) => {
  return new ZodNumber({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodNumber,
    coerce: params?.coerce || false,
    ...processCreateParams(params)
  });
};
var ZodBigInt = class _ZodBigInt extends ZodType {
  constructor() {
    super(...arguments);
    this.min = this.gte;
    this.max = this.lte;
  }
  _parse(input) {
    if (this._def.coerce) {
      try {
        input.data = BigInt(input.data);
      } catch {
        return this._getInvalidInput(input);
      }
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.bigint) {
      return this._getInvalidInput(input);
    }
    let ctx = void 0;
    const status = new ParseStatus();
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
        if (tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            type: "bigint",
            minimum: check.value,
            inclusive: check.inclusive,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
        if (tooBig) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            type: "bigint",
            maximum: check.value,
            inclusive: check.inclusive,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "multipleOf") {
        if (input.data % check.value !== BigInt(0)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_multiple_of,
            multipleOf: check.value,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  _getInvalidInput(input) {
    const ctx = this._getOrReturnCtx(input);
    addIssueToContext(ctx, {
      code: ZodIssueCode.invalid_type,
      expected: ZodParsedType.bigint,
      received: ctx.parsedType
    });
    return INVALID;
  }
  gte(value, message) {
    return this.setLimit("min", value, true, errorUtil.toString(message));
  }
  gt(value, message) {
    return this.setLimit("min", value, false, errorUtil.toString(message));
  }
  lte(value, message) {
    return this.setLimit("max", value, true, errorUtil.toString(message));
  }
  lt(value, message) {
    return this.setLimit("max", value, false, errorUtil.toString(message));
  }
  setLimit(kind, value, inclusive, message) {
    return new _ZodBigInt({
      ...this._def,
      checks: [
        ...this._def.checks,
        {
          kind,
          value,
          inclusive,
          message: errorUtil.toString(message)
        }
      ]
    });
  }
  _addCheck(check) {
    return new _ZodBigInt({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  positive(message) {
    return this._addCheck({
      kind: "min",
      value: BigInt(0),
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  negative(message) {
    return this._addCheck({
      kind: "max",
      value: BigInt(0),
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  nonpositive(message) {
    return this._addCheck({
      kind: "max",
      value: BigInt(0),
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  nonnegative(message) {
    return this._addCheck({
      kind: "min",
      value: BigInt(0),
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  multipleOf(value, message) {
    return this._addCheck({
      kind: "multipleOf",
      value,
      message: errorUtil.toString(message)
    });
  }
  get minValue() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxValue() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
};
ZodBigInt.create = (params) => {
  return new ZodBigInt({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodBigInt,
    coerce: params?.coerce ?? false,
    ...processCreateParams(params)
  });
};
var ZodBoolean = class extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = Boolean(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.boolean) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.boolean,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodBoolean.create = (params) => {
  return new ZodBoolean({
    typeName: ZodFirstPartyTypeKind.ZodBoolean,
    coerce: params?.coerce || false,
    ...processCreateParams(params)
  });
};
var ZodDate = class _ZodDate extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = new Date(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.date) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.date,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    if (Number.isNaN(input.data.getTime())) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_date
      });
      return INVALID;
    }
    const status = new ParseStatus();
    let ctx = void 0;
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        if (input.data.getTime() < check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            message: check.message,
            inclusive: true,
            exact: false,
            minimum: check.value,
            type: "date"
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        if (input.data.getTime() > check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            message: check.message,
            inclusive: true,
            exact: false,
            maximum: check.value,
            type: "date"
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return {
      status: status.value,
      value: new Date(input.data.getTime())
    };
  }
  _addCheck(check) {
    return new _ZodDate({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  min(minDate, message) {
    return this._addCheck({
      kind: "min",
      value: minDate.getTime(),
      message: errorUtil.toString(message)
    });
  }
  max(maxDate, message) {
    return this._addCheck({
      kind: "max",
      value: maxDate.getTime(),
      message: errorUtil.toString(message)
    });
  }
  get minDate() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min != null ? new Date(min) : null;
  }
  get maxDate() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max != null ? new Date(max) : null;
  }
};
ZodDate.create = (params) => {
  return new ZodDate({
    checks: [],
    coerce: params?.coerce || false,
    typeName: ZodFirstPartyTypeKind.ZodDate,
    ...processCreateParams(params)
  });
};
var ZodSymbol = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.symbol) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.symbol,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodSymbol.create = (params) => {
  return new ZodSymbol({
    typeName: ZodFirstPartyTypeKind.ZodSymbol,
    ...processCreateParams(params)
  });
};
var ZodUndefined = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.undefined) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.undefined,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodUndefined.create = (params) => {
  return new ZodUndefined({
    typeName: ZodFirstPartyTypeKind.ZodUndefined,
    ...processCreateParams(params)
  });
};
var ZodNull = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.null) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.null,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodNull.create = (params) => {
  return new ZodNull({
    typeName: ZodFirstPartyTypeKind.ZodNull,
    ...processCreateParams(params)
  });
};
var ZodAny = class extends ZodType {
  constructor() {
    super(...arguments);
    this._any = true;
  }
  _parse(input) {
    return OK(input.data);
  }
};
ZodAny.create = (params) => {
  return new ZodAny({
    typeName: ZodFirstPartyTypeKind.ZodAny,
    ...processCreateParams(params)
  });
};
var ZodUnknown = class extends ZodType {
  constructor() {
    super(...arguments);
    this._unknown = true;
  }
  _parse(input) {
    return OK(input.data);
  }
};
ZodUnknown.create = (params) => {
  return new ZodUnknown({
    typeName: ZodFirstPartyTypeKind.ZodUnknown,
    ...processCreateParams(params)
  });
};
var ZodNever = class extends ZodType {
  _parse(input) {
    const ctx = this._getOrReturnCtx(input);
    addIssueToContext(ctx, {
      code: ZodIssueCode.invalid_type,
      expected: ZodParsedType.never,
      received: ctx.parsedType
    });
    return INVALID;
  }
};
ZodNever.create = (params) => {
  return new ZodNever({
    typeName: ZodFirstPartyTypeKind.ZodNever,
    ...processCreateParams(params)
  });
};
var ZodVoid = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.undefined) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.void,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodVoid.create = (params) => {
  return new ZodVoid({
    typeName: ZodFirstPartyTypeKind.ZodVoid,
    ...processCreateParams(params)
  });
};
var ZodArray = class _ZodArray extends ZodType {
  _parse(input) {
    const { ctx, status } = this._processInputParams(input);
    const def = this._def;
    if (ctx.parsedType !== ZodParsedType.array) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.array,
        received: ctx.parsedType
      });
      return INVALID;
    }
    if (def.exactLength !== null) {
      const tooBig = ctx.data.length > def.exactLength.value;
      const tooSmall = ctx.data.length < def.exactLength.value;
      if (tooBig || tooSmall) {
        addIssueToContext(ctx, {
          code: tooBig ? ZodIssueCode.too_big : ZodIssueCode.too_small,
          minimum: tooSmall ? def.exactLength.value : void 0,
          maximum: tooBig ? def.exactLength.value : void 0,
          type: "array",
          inclusive: true,
          exact: true,
          message: def.exactLength.message
        });
        status.dirty();
      }
    }
    if (def.minLength !== null) {
      if (ctx.data.length < def.minLength.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_small,
          minimum: def.minLength.value,
          type: "array",
          inclusive: true,
          exact: false,
          message: def.minLength.message
        });
        status.dirty();
      }
    }
    if (def.maxLength !== null) {
      if (ctx.data.length > def.maxLength.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_big,
          maximum: def.maxLength.value,
          type: "array",
          inclusive: true,
          exact: false,
          message: def.maxLength.message
        });
        status.dirty();
      }
    }
    if (ctx.common.async) {
      return Promise.all([...ctx.data].map((item, i) => {
        return def.type._parseAsync(new ParseInputLazyPath(ctx, item, ctx.path, i));
      })).then((result2) => {
        return ParseStatus.mergeArray(status, result2);
      });
    }
    const result = [...ctx.data].map((item, i) => {
      return def.type._parseSync(new ParseInputLazyPath(ctx, item, ctx.path, i));
    });
    return ParseStatus.mergeArray(status, result);
  }
  get element() {
    return this._def.type;
  }
  min(minLength, message) {
    return new _ZodArray({
      ...this._def,
      minLength: { value: minLength, message: errorUtil.toString(message) }
    });
  }
  max(maxLength, message) {
    return new _ZodArray({
      ...this._def,
      maxLength: { value: maxLength, message: errorUtil.toString(message) }
    });
  }
  length(len, message) {
    return new _ZodArray({
      ...this._def,
      exactLength: { value: len, message: errorUtil.toString(message) }
    });
  }
  nonempty(message) {
    return this.min(1, message);
  }
};
ZodArray.create = (schema, params) => {
  return new ZodArray({
    type: schema,
    minLength: null,
    maxLength: null,
    exactLength: null,
    typeName: ZodFirstPartyTypeKind.ZodArray,
    ...processCreateParams(params)
  });
};
function deepPartialify(schema) {
  if (schema instanceof ZodObject) {
    const newShape = {};
    for (const key in schema.shape) {
      const fieldSchema = schema.shape[key];
      newShape[key] = ZodOptional.create(deepPartialify(fieldSchema));
    }
    return new ZodObject({
      ...schema._def,
      shape: () => newShape
    });
  } else if (schema instanceof ZodArray) {
    return new ZodArray({
      ...schema._def,
      type: deepPartialify(schema.element)
    });
  } else if (schema instanceof ZodOptional) {
    return ZodOptional.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodNullable) {
    return ZodNullable.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodTuple) {
    return ZodTuple.create(schema.items.map((item) => deepPartialify(item)));
  } else {
    return schema;
  }
}
var ZodObject = class _ZodObject extends ZodType {
  constructor() {
    super(...arguments);
    this._cached = null;
    this.nonstrict = this.passthrough;
    this.augment = this.extend;
  }
  _getCached() {
    if (this._cached !== null)
      return this._cached;
    const shape = this._def.shape();
    const keys = util.objectKeys(shape);
    this._cached = { shape, keys };
    return this._cached;
  }
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.object) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    const { status, ctx } = this._processInputParams(input);
    const { shape, keys: shapeKeys } = this._getCached();
    const extraKeys = [];
    if (!(this._def.catchall instanceof ZodNever && this._def.unknownKeys === "strip")) {
      for (const key in ctx.data) {
        if (!shapeKeys.includes(key)) {
          extraKeys.push(key);
        }
      }
    }
    const pairs = [];
    for (const key of shapeKeys) {
      const keyValidator = shape[key];
      const value = ctx.data[key];
      pairs.push({
        key: { status: "valid", value: key },
        value: keyValidator._parse(new ParseInputLazyPath(ctx, value, ctx.path, key)),
        alwaysSet: key in ctx.data
      });
    }
    if (this._def.catchall instanceof ZodNever) {
      const unknownKeys = this._def.unknownKeys;
      if (unknownKeys === "passthrough") {
        for (const key of extraKeys) {
          pairs.push({
            key: { status: "valid", value: key },
            value: { status: "valid", value: ctx.data[key] }
          });
        }
      } else if (unknownKeys === "strict") {
        if (extraKeys.length > 0) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.unrecognized_keys,
            keys: extraKeys
          });
          status.dirty();
        }
      } else if (unknownKeys === "strip") {
      } else {
        throw new Error(`Internal ZodObject error: invalid unknownKeys value.`);
      }
    } else {
      const catchall = this._def.catchall;
      for (const key of extraKeys) {
        const value = ctx.data[key];
        pairs.push({
          key: { status: "valid", value: key },
          value: catchall._parse(
            new ParseInputLazyPath(ctx, value, ctx.path, key)
            //, ctx.child(key), value, getParsedType(value)
          ),
          alwaysSet: key in ctx.data
        });
      }
    }
    if (ctx.common.async) {
      return Promise.resolve().then(async () => {
        const syncPairs = [];
        for (const pair of pairs) {
          const key = await pair.key;
          const value = await pair.value;
          syncPairs.push({
            key,
            value,
            alwaysSet: pair.alwaysSet
          });
        }
        return syncPairs;
      }).then((syncPairs) => {
        return ParseStatus.mergeObjectSync(status, syncPairs);
      });
    } else {
      return ParseStatus.mergeObjectSync(status, pairs);
    }
  }
  get shape() {
    return this._def.shape();
  }
  strict(message) {
    errorUtil.errToObj;
    return new _ZodObject({
      ...this._def,
      unknownKeys: "strict",
      ...message !== void 0 ? {
        errorMap: (issue, ctx) => {
          const defaultError = this._def.errorMap?.(issue, ctx).message ?? ctx.defaultError;
          if (issue.code === "unrecognized_keys")
            return {
              message: errorUtil.errToObj(message).message ?? defaultError
            };
          return {
            message: defaultError
          };
        }
      } : {}
    });
  }
  strip() {
    return new _ZodObject({
      ...this._def,
      unknownKeys: "strip"
    });
  }
  passthrough() {
    return new _ZodObject({
      ...this._def,
      unknownKeys: "passthrough"
    });
  }
  // const AugmentFactory =
  //   <Def extends ZodObjectDef>(def: Def) =>
  //   <Augmentation extends ZodRawShape>(
  //     augmentation: Augmentation
  //   ): ZodObject<
  //     extendShape<ReturnType<Def["shape"]>, Augmentation>,
  //     Def["unknownKeys"],
  //     Def["catchall"]
  //   > => {
  //     return new ZodObject({
  //       ...def,
  //       shape: () => ({
  //         ...def.shape(),
  //         ...augmentation,
  //       }),
  //     }) as any;
  //   };
  extend(augmentation) {
    return new _ZodObject({
      ...this._def,
      shape: () => ({
        ...this._def.shape(),
        ...augmentation
      })
    });
  }
  /**
   * Prior to zod@1.0.12 there was a bug in the
   * inferred type of merged objects. Please
   * upgrade if you are experiencing issues.
   */
  merge(merging) {
    const merged = new _ZodObject({
      unknownKeys: merging._def.unknownKeys,
      catchall: merging._def.catchall,
      shape: () => ({
        ...this._def.shape(),
        ...merging._def.shape()
      }),
      typeName: ZodFirstPartyTypeKind.ZodObject
    });
    return merged;
  }
  // merge<
  //   Incoming extends AnyZodObject,
  //   Augmentation extends Incoming["shape"],
  //   NewOutput extends {
  //     [k in keyof Augmentation | keyof Output]: k extends keyof Augmentation
  //       ? Augmentation[k]["_output"]
  //       : k extends keyof Output
  //       ? Output[k]
  //       : never;
  //   },
  //   NewInput extends {
  //     [k in keyof Augmentation | keyof Input]: k extends keyof Augmentation
  //       ? Augmentation[k]["_input"]
  //       : k extends keyof Input
  //       ? Input[k]
  //       : never;
  //   }
  // >(
  //   merging: Incoming
  // ): ZodObject<
  //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
  //   Incoming["_def"]["unknownKeys"],
  //   Incoming["_def"]["catchall"],
  //   NewOutput,
  //   NewInput
  // > {
  //   const merged: any = new ZodObject({
  //     unknownKeys: merging._def.unknownKeys,
  //     catchall: merging._def.catchall,
  //     shape: () =>
  //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
  //     typeName: ZodFirstPartyTypeKind.ZodObject,
  //   }) as any;
  //   return merged;
  // }
  setKey(key, schema) {
    return this.augment({ [key]: schema });
  }
  // merge<Incoming extends AnyZodObject>(
  //   merging: Incoming
  // ): //ZodObject<T & Incoming["_shape"], UnknownKeys, Catchall> = (merging) => {
  // ZodObject<
  //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
  //   Incoming["_def"]["unknownKeys"],
  //   Incoming["_def"]["catchall"]
  // > {
  //   // const mergedShape = objectUtil.mergeShapes(
  //   //   this._def.shape(),
  //   //   merging._def.shape()
  //   // );
  //   const merged: any = new ZodObject({
  //     unknownKeys: merging._def.unknownKeys,
  //     catchall: merging._def.catchall,
  //     shape: () =>
  //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
  //     typeName: ZodFirstPartyTypeKind.ZodObject,
  //   }) as any;
  //   return merged;
  // }
  catchall(index) {
    return new _ZodObject({
      ...this._def,
      catchall: index
    });
  }
  pick(mask) {
    const shape = {};
    for (const key of util.objectKeys(mask)) {
      if (mask[key] && this.shape[key]) {
        shape[key] = this.shape[key];
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => shape
    });
  }
  omit(mask) {
    const shape = {};
    for (const key of util.objectKeys(this.shape)) {
      if (!mask[key]) {
        shape[key] = this.shape[key];
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => shape
    });
  }
  /**
   * @deprecated
   */
  deepPartial() {
    return deepPartialify(this);
  }
  partial(mask) {
    const newShape = {};
    for (const key of util.objectKeys(this.shape)) {
      const fieldSchema = this.shape[key];
      if (mask && !mask[key]) {
        newShape[key] = fieldSchema;
      } else {
        newShape[key] = fieldSchema.optional();
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => newShape
    });
  }
  required(mask) {
    const newShape = {};
    for (const key of util.objectKeys(this.shape)) {
      if (mask && !mask[key]) {
        newShape[key] = this.shape[key];
      } else {
        const fieldSchema = this.shape[key];
        let newField = fieldSchema;
        while (newField instanceof ZodOptional) {
          newField = newField._def.innerType;
        }
        newShape[key] = newField;
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => newShape
    });
  }
  keyof() {
    return createZodEnum(util.objectKeys(this.shape));
  }
};
ZodObject.create = (shape, params) => {
  return new ZodObject({
    shape: () => shape,
    unknownKeys: "strip",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
ZodObject.strictCreate = (shape, params) => {
  return new ZodObject({
    shape: () => shape,
    unknownKeys: "strict",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
ZodObject.lazycreate = (shape, params) => {
  return new ZodObject({
    shape,
    unknownKeys: "strip",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
var ZodUnion = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const options = this._def.options;
    function handleResults(results) {
      for (const result of results) {
        if (result.result.status === "valid") {
          return result.result;
        }
      }
      for (const result of results) {
        if (result.result.status === "dirty") {
          ctx.common.issues.push(...result.ctx.common.issues);
          return result.result;
        }
      }
      const unionErrors = results.map((result) => new ZodError(result.ctx.common.issues));
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union,
        unionErrors
      });
      return INVALID;
    }
    if (ctx.common.async) {
      return Promise.all(options.map(async (option) => {
        const childCtx = {
          ...ctx,
          common: {
            ...ctx.common,
            issues: []
          },
          parent: null
        };
        return {
          result: await option._parseAsync({
            data: ctx.data,
            path: ctx.path,
            parent: childCtx
          }),
          ctx: childCtx
        };
      })).then(handleResults);
    } else {
      let dirty = void 0;
      const issues = [];
      for (const option of options) {
        const childCtx = {
          ...ctx,
          common: {
            ...ctx.common,
            issues: []
          },
          parent: null
        };
        const result = option._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: childCtx
        });
        if (result.status === "valid") {
          return result;
        } else if (result.status === "dirty" && !dirty) {
          dirty = { result, ctx: childCtx };
        }
        if (childCtx.common.issues.length) {
          issues.push(childCtx.common.issues);
        }
      }
      if (dirty) {
        ctx.common.issues.push(...dirty.ctx.common.issues);
        return dirty.result;
      }
      const unionErrors = issues.map((issues2) => new ZodError(issues2));
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union,
        unionErrors
      });
      return INVALID;
    }
  }
  get options() {
    return this._def.options;
  }
};
ZodUnion.create = (types, params) => {
  return new ZodUnion({
    options: types,
    typeName: ZodFirstPartyTypeKind.ZodUnion,
    ...processCreateParams(params)
  });
};
var getDiscriminator = (type) => {
  if (type instanceof ZodLazy) {
    return getDiscriminator(type.schema);
  } else if (type instanceof ZodEffects) {
    return getDiscriminator(type.innerType());
  } else if (type instanceof ZodLiteral) {
    return [type.value];
  } else if (type instanceof ZodEnum) {
    return type.options;
  } else if (type instanceof ZodNativeEnum) {
    return util.objectValues(type.enum);
  } else if (type instanceof ZodDefault) {
    return getDiscriminator(type._def.innerType);
  } else if (type instanceof ZodUndefined) {
    return [void 0];
  } else if (type instanceof ZodNull) {
    return [null];
  } else if (type instanceof ZodOptional) {
    return [void 0, ...getDiscriminator(type.unwrap())];
  } else if (type instanceof ZodNullable) {
    return [null, ...getDiscriminator(type.unwrap())];
  } else if (type instanceof ZodBranded) {
    return getDiscriminator(type.unwrap());
  } else if (type instanceof ZodReadonly) {
    return getDiscriminator(type.unwrap());
  } else if (type instanceof ZodCatch) {
    return getDiscriminator(type._def.innerType);
  } else {
    return [];
  }
};
var ZodDiscriminatedUnion = class _ZodDiscriminatedUnion extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.object) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const discriminator = this.discriminator;
    const discriminatorValue = ctx.data[discriminator];
    const option = this.optionsMap.get(discriminatorValue);
    if (!option) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union_discriminator,
        options: Array.from(this.optionsMap.keys()),
        path: [discriminator]
      });
      return INVALID;
    }
    if (ctx.common.async) {
      return option._parseAsync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
    } else {
      return option._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
    }
  }
  get discriminator() {
    return this._def.discriminator;
  }
  get options() {
    return this._def.options;
  }
  get optionsMap() {
    return this._def.optionsMap;
  }
  /**
   * The constructor of the discriminated union schema. Its behaviour is very similar to that of the normal z.union() constructor.
   * However, it only allows a union of objects, all of which need to share a discriminator property. This property must
   * have a different value for each object in the union.
   * @param discriminator the name of the discriminator property
   * @param types an array of object schemas
   * @param params
   */
  static create(discriminator, options, params) {
    const optionsMap = /* @__PURE__ */ new Map();
    for (const type of options) {
      const discriminatorValues = getDiscriminator(type.shape[discriminator]);
      if (!discriminatorValues.length) {
        throw new Error(`A discriminator value for key \`${discriminator}\` could not be extracted from all schema options`);
      }
      for (const value of discriminatorValues) {
        if (optionsMap.has(value)) {
          throw new Error(`Discriminator property ${String(discriminator)} has duplicate value ${String(value)}`);
        }
        optionsMap.set(value, type);
      }
    }
    return new _ZodDiscriminatedUnion({
      typeName: ZodFirstPartyTypeKind.ZodDiscriminatedUnion,
      discriminator,
      options,
      optionsMap,
      ...processCreateParams(params)
    });
  }
};
function mergeValues(a, b) {
  const aType = getParsedType(a);
  const bType = getParsedType(b);
  if (a === b) {
    return { valid: true, data: a };
  } else if (aType === ZodParsedType.object && bType === ZodParsedType.object) {
    const bKeys = util.objectKeys(b);
    const sharedKeys = util.objectKeys(a).filter((key) => bKeys.indexOf(key) !== -1);
    const newObj = { ...a, ...b };
    for (const key of sharedKeys) {
      const sharedValue = mergeValues(a[key], b[key]);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newObj[key] = sharedValue.data;
    }
    return { valid: true, data: newObj };
  } else if (aType === ZodParsedType.array && bType === ZodParsedType.array) {
    if (a.length !== b.length) {
      return { valid: false };
    }
    const newArray = [];
    for (let index = 0; index < a.length; index++) {
      const itemA = a[index];
      const itemB = b[index];
      const sharedValue = mergeValues(itemA, itemB);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newArray.push(sharedValue.data);
    }
    return { valid: true, data: newArray };
  } else if (aType === ZodParsedType.date && bType === ZodParsedType.date && +a === +b) {
    return { valid: true, data: a };
  } else {
    return { valid: false };
  }
}
var ZodIntersection = class extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    const handleParsed = (parsedLeft, parsedRight) => {
      if (isAborted(parsedLeft) || isAborted(parsedRight)) {
        return INVALID;
      }
      const merged = mergeValues(parsedLeft.value, parsedRight.value);
      if (!merged.valid) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.invalid_intersection_types
        });
        return INVALID;
      }
      if (isDirty(parsedLeft) || isDirty(parsedRight)) {
        status.dirty();
      }
      return { status: status.value, value: merged.data };
    };
    if (ctx.common.async) {
      return Promise.all([
        this._def.left._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        }),
        this._def.right._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        })
      ]).then(([left, right]) => handleParsed(left, right));
    } else {
      return handleParsed(this._def.left._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      }), this._def.right._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      }));
    }
  }
};
ZodIntersection.create = (left, right, params) => {
  return new ZodIntersection({
    left,
    right,
    typeName: ZodFirstPartyTypeKind.ZodIntersection,
    ...processCreateParams(params)
  });
};
var ZodTuple = class _ZodTuple extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.array) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.array,
        received: ctx.parsedType
      });
      return INVALID;
    }
    if (ctx.data.length < this._def.items.length) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.too_small,
        minimum: this._def.items.length,
        inclusive: true,
        exact: false,
        type: "array"
      });
      return INVALID;
    }
    const rest = this._def.rest;
    if (!rest && ctx.data.length > this._def.items.length) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.too_big,
        maximum: this._def.items.length,
        inclusive: true,
        exact: false,
        type: "array"
      });
      status.dirty();
    }
    const items = [...ctx.data].map((item, itemIndex) => {
      const schema = this._def.items[itemIndex] || this._def.rest;
      if (!schema)
        return null;
      return schema._parse(new ParseInputLazyPath(ctx, item, ctx.path, itemIndex));
    }).filter((x) => !!x);
    if (ctx.common.async) {
      return Promise.all(items).then((results) => {
        return ParseStatus.mergeArray(status, results);
      });
    } else {
      return ParseStatus.mergeArray(status, items);
    }
  }
  get items() {
    return this._def.items;
  }
  rest(rest) {
    return new _ZodTuple({
      ...this._def,
      rest
    });
  }
};
ZodTuple.create = (schemas, params) => {
  if (!Array.isArray(schemas)) {
    throw new Error("You must pass an array of schemas to z.tuple([ ... ])");
  }
  return new ZodTuple({
    items: schemas,
    typeName: ZodFirstPartyTypeKind.ZodTuple,
    rest: null,
    ...processCreateParams(params)
  });
};
var ZodRecord = class _ZodRecord extends ZodType {
  get keySchema() {
    return this._def.keyType;
  }
  get valueSchema() {
    return this._def.valueType;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.object) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const pairs = [];
    const keyType = this._def.keyType;
    const valueType = this._def.valueType;
    for (const key in ctx.data) {
      pairs.push({
        key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, key)),
        value: valueType._parse(new ParseInputLazyPath(ctx, ctx.data[key], ctx.path, key)),
        alwaysSet: key in ctx.data
      });
    }
    if (ctx.common.async) {
      return ParseStatus.mergeObjectAsync(status, pairs);
    } else {
      return ParseStatus.mergeObjectSync(status, pairs);
    }
  }
  get element() {
    return this._def.valueType;
  }
  static create(first, second, third) {
    if (second instanceof ZodType) {
      return new _ZodRecord({
        keyType: first,
        valueType: second,
        typeName: ZodFirstPartyTypeKind.ZodRecord,
        ...processCreateParams(third)
      });
    }
    return new _ZodRecord({
      keyType: ZodString.create(),
      valueType: first,
      typeName: ZodFirstPartyTypeKind.ZodRecord,
      ...processCreateParams(second)
    });
  }
};
var ZodMap = class extends ZodType {
  get keySchema() {
    return this._def.keyType;
  }
  get valueSchema() {
    return this._def.valueType;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.map) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.map,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const keyType = this._def.keyType;
    const valueType = this._def.valueType;
    const pairs = [...ctx.data.entries()].map(([key, value], index) => {
      return {
        key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, [index, "key"])),
        value: valueType._parse(new ParseInputLazyPath(ctx, value, ctx.path, [index, "value"]))
      };
    });
    if (ctx.common.async) {
      const finalMap = /* @__PURE__ */ new Map();
      return Promise.resolve().then(async () => {
        for (const pair of pairs) {
          const key = await pair.key;
          const value = await pair.value;
          if (key.status === "aborted" || value.status === "aborted") {
            return INVALID;
          }
          if (key.status === "dirty" || value.status === "dirty") {
            status.dirty();
          }
          finalMap.set(key.value, value.value);
        }
        return { status: status.value, value: finalMap };
      });
    } else {
      const finalMap = /* @__PURE__ */ new Map();
      for (const pair of pairs) {
        const key = pair.key;
        const value = pair.value;
        if (key.status === "aborted" || value.status === "aborted") {
          return INVALID;
        }
        if (key.status === "dirty" || value.status === "dirty") {
          status.dirty();
        }
        finalMap.set(key.value, value.value);
      }
      return { status: status.value, value: finalMap };
    }
  }
};
ZodMap.create = (keyType, valueType, params) => {
  return new ZodMap({
    valueType,
    keyType,
    typeName: ZodFirstPartyTypeKind.ZodMap,
    ...processCreateParams(params)
  });
};
var ZodSet = class _ZodSet extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.set) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.set,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const def = this._def;
    if (def.minSize !== null) {
      if (ctx.data.size < def.minSize.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_small,
          minimum: def.minSize.value,
          type: "set",
          inclusive: true,
          exact: false,
          message: def.minSize.message
        });
        status.dirty();
      }
    }
    if (def.maxSize !== null) {
      if (ctx.data.size > def.maxSize.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_big,
          maximum: def.maxSize.value,
          type: "set",
          inclusive: true,
          exact: false,
          message: def.maxSize.message
        });
        status.dirty();
      }
    }
    const valueType = this._def.valueType;
    function finalizeSet(elements2) {
      const parsedSet = /* @__PURE__ */ new Set();
      for (const element of elements2) {
        if (element.status === "aborted")
          return INVALID;
        if (element.status === "dirty")
          status.dirty();
        parsedSet.add(element.value);
      }
      return { status: status.value, value: parsedSet };
    }
    const elements = [...ctx.data.values()].map((item, i) => valueType._parse(new ParseInputLazyPath(ctx, item, ctx.path, i)));
    if (ctx.common.async) {
      return Promise.all(elements).then((elements2) => finalizeSet(elements2));
    } else {
      return finalizeSet(elements);
    }
  }
  min(minSize, message) {
    return new _ZodSet({
      ...this._def,
      minSize: { value: minSize, message: errorUtil.toString(message) }
    });
  }
  max(maxSize, message) {
    return new _ZodSet({
      ...this._def,
      maxSize: { value: maxSize, message: errorUtil.toString(message) }
    });
  }
  size(size, message) {
    return this.min(size, message).max(size, message);
  }
  nonempty(message) {
    return this.min(1, message);
  }
};
ZodSet.create = (valueType, params) => {
  return new ZodSet({
    valueType,
    minSize: null,
    maxSize: null,
    typeName: ZodFirstPartyTypeKind.ZodSet,
    ...processCreateParams(params)
  });
};
var ZodFunction = class _ZodFunction extends ZodType {
  constructor() {
    super(...arguments);
    this.validate = this.implement;
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.function) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.function,
        received: ctx.parsedType
      });
      return INVALID;
    }
    function makeArgsIssue(args, error) {
      return makeIssue({
        data: args,
        path: ctx.path,
        errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x) => !!x),
        issueData: {
          code: ZodIssueCode.invalid_arguments,
          argumentsError: error
        }
      });
    }
    function makeReturnsIssue(returns, error) {
      return makeIssue({
        data: returns,
        path: ctx.path,
        errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x) => !!x),
        issueData: {
          code: ZodIssueCode.invalid_return_type,
          returnTypeError: error
        }
      });
    }
    const params = { errorMap: ctx.common.contextualErrorMap };
    const fn = ctx.data;
    if (this._def.returns instanceof ZodPromise) {
      const me = this;
      return OK(async function(...args) {
        const error = new ZodError([]);
        const parsedArgs = await me._def.args.parseAsync(args, params).catch((e) => {
          error.addIssue(makeArgsIssue(args, e));
          throw error;
        });
        const result = await Reflect.apply(fn, this, parsedArgs);
        const parsedReturns = await me._def.returns._def.type.parseAsync(result, params).catch((e) => {
          error.addIssue(makeReturnsIssue(result, e));
          throw error;
        });
        return parsedReturns;
      });
    } else {
      const me = this;
      return OK(function(...args) {
        const parsedArgs = me._def.args.safeParse(args, params);
        if (!parsedArgs.success) {
          throw new ZodError([makeArgsIssue(args, parsedArgs.error)]);
        }
        const result = Reflect.apply(fn, this, parsedArgs.data);
        const parsedReturns = me._def.returns.safeParse(result, params);
        if (!parsedReturns.success) {
          throw new ZodError([makeReturnsIssue(result, parsedReturns.error)]);
        }
        return parsedReturns.data;
      });
    }
  }
  parameters() {
    return this._def.args;
  }
  returnType() {
    return this._def.returns;
  }
  args(...items) {
    return new _ZodFunction({
      ...this._def,
      args: ZodTuple.create(items).rest(ZodUnknown.create())
    });
  }
  returns(returnType) {
    return new _ZodFunction({
      ...this._def,
      returns: returnType
    });
  }
  implement(func) {
    const validatedFunc = this.parse(func);
    return validatedFunc;
  }
  strictImplement(func) {
    const validatedFunc = this.parse(func);
    return validatedFunc;
  }
  static create(args, returns, params) {
    return new _ZodFunction({
      args: args ? args : ZodTuple.create([]).rest(ZodUnknown.create()),
      returns: returns || ZodUnknown.create(),
      typeName: ZodFirstPartyTypeKind.ZodFunction,
      ...processCreateParams(params)
    });
  }
};
var ZodLazy = class extends ZodType {
  get schema() {
    return this._def.getter();
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const lazySchema = this._def.getter();
    return lazySchema._parse({ data: ctx.data, path: ctx.path, parent: ctx });
  }
};
ZodLazy.create = (getter, params) => {
  return new ZodLazy({
    getter,
    typeName: ZodFirstPartyTypeKind.ZodLazy,
    ...processCreateParams(params)
  });
};
var ZodLiteral = class extends ZodType {
  _parse(input) {
    if (input.data !== this._def.value) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_literal,
        expected: this._def.value
      });
      return INVALID;
    }
    return { status: "valid", value: input.data };
  }
  get value() {
    return this._def.value;
  }
};
ZodLiteral.create = (value, params) => {
  return new ZodLiteral({
    value,
    typeName: ZodFirstPartyTypeKind.ZodLiteral,
    ...processCreateParams(params)
  });
};
function createZodEnum(values, params) {
  return new ZodEnum({
    values,
    typeName: ZodFirstPartyTypeKind.ZodEnum,
    ...processCreateParams(params)
  });
}
var ZodEnum = class _ZodEnum extends ZodType {
  _parse(input) {
    if (typeof input.data !== "string") {
      const ctx = this._getOrReturnCtx(input);
      const expectedValues = this._def.values;
      addIssueToContext(ctx, {
        expected: util.joinValues(expectedValues),
        received: ctx.parsedType,
        code: ZodIssueCode.invalid_type
      });
      return INVALID;
    }
    if (!this._cache) {
      this._cache = new Set(this._def.values);
    }
    if (!this._cache.has(input.data)) {
      const ctx = this._getOrReturnCtx(input);
      const expectedValues = this._def.values;
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_enum_value,
        options: expectedValues
      });
      return INVALID;
    }
    return OK(input.data);
  }
  get options() {
    return this._def.values;
  }
  get enum() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  get Values() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  get Enum() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  extract(values, newDef = this._def) {
    return _ZodEnum.create(values, {
      ...this._def,
      ...newDef
    });
  }
  exclude(values, newDef = this._def) {
    return _ZodEnum.create(this.options.filter((opt) => !values.includes(opt)), {
      ...this._def,
      ...newDef
    });
  }
};
ZodEnum.create = createZodEnum;
var ZodNativeEnum = class extends ZodType {
  _parse(input) {
    const nativeEnumValues = util.getValidEnumValues(this._def.values);
    const ctx = this._getOrReturnCtx(input);
    if (ctx.parsedType !== ZodParsedType.string && ctx.parsedType !== ZodParsedType.number) {
      const expectedValues = util.objectValues(nativeEnumValues);
      addIssueToContext(ctx, {
        expected: util.joinValues(expectedValues),
        received: ctx.parsedType,
        code: ZodIssueCode.invalid_type
      });
      return INVALID;
    }
    if (!this._cache) {
      this._cache = new Set(util.getValidEnumValues(this._def.values));
    }
    if (!this._cache.has(input.data)) {
      const expectedValues = util.objectValues(nativeEnumValues);
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_enum_value,
        options: expectedValues
      });
      return INVALID;
    }
    return OK(input.data);
  }
  get enum() {
    return this._def.values;
  }
};
ZodNativeEnum.create = (values, params) => {
  return new ZodNativeEnum({
    values,
    typeName: ZodFirstPartyTypeKind.ZodNativeEnum,
    ...processCreateParams(params)
  });
};
var ZodPromise = class extends ZodType {
  unwrap() {
    return this._def.type;
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.promise && ctx.common.async === false) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.promise,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const promisified = ctx.parsedType === ZodParsedType.promise ? ctx.data : Promise.resolve(ctx.data);
    return OK(promisified.then((data) => {
      return this._def.type.parseAsync(data, {
        path: ctx.path,
        errorMap: ctx.common.contextualErrorMap
      });
    }));
  }
};
ZodPromise.create = (schema, params) => {
  return new ZodPromise({
    type: schema,
    typeName: ZodFirstPartyTypeKind.ZodPromise,
    ...processCreateParams(params)
  });
};
var ZodEffects = class extends ZodType {
  innerType() {
    return this._def.schema;
  }
  sourceType() {
    return this._def.schema._def.typeName === ZodFirstPartyTypeKind.ZodEffects ? this._def.schema.sourceType() : this._def.schema;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    const effect = this._def.effect || null;
    const checkCtx = {
      addIssue: (arg) => {
        addIssueToContext(ctx, arg);
        if (arg.fatal) {
          status.abort();
        } else {
          status.dirty();
        }
      },
      get path() {
        return ctx.path;
      }
    };
    checkCtx.addIssue = checkCtx.addIssue.bind(checkCtx);
    if (effect.type === "preprocess") {
      const processed = effect.transform(ctx.data, checkCtx);
      if (ctx.common.async) {
        return Promise.resolve(processed).then(async (processed2) => {
          if (status.value === "aborted")
            return INVALID;
          const result = await this._def.schema._parseAsync({
            data: processed2,
            path: ctx.path,
            parent: ctx
          });
          if (result.status === "aborted")
            return INVALID;
          if (result.status === "dirty")
            return DIRTY(result.value);
          if (status.value === "dirty")
            return DIRTY(result.value);
          return result;
        });
      } else {
        if (status.value === "aborted")
          return INVALID;
        const result = this._def.schema._parseSync({
          data: processed,
          path: ctx.path,
          parent: ctx
        });
        if (result.status === "aborted")
          return INVALID;
        if (result.status === "dirty")
          return DIRTY(result.value);
        if (status.value === "dirty")
          return DIRTY(result.value);
        return result;
      }
    }
    if (effect.type === "refinement") {
      const executeRefinement = (acc) => {
        const result = effect.refinement(acc, checkCtx);
        if (ctx.common.async) {
          return Promise.resolve(result);
        }
        if (result instanceof Promise) {
          throw new Error("Async refinement encountered during synchronous parse operation. Use .parseAsync instead.");
        }
        return acc;
      };
      if (ctx.common.async === false) {
        const inner = this._def.schema._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (inner.status === "aborted")
          return INVALID;
        if (inner.status === "dirty")
          status.dirty();
        executeRefinement(inner.value);
        return { status: status.value, value: inner.value };
      } else {
        return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((inner) => {
          if (inner.status === "aborted")
            return INVALID;
          if (inner.status === "dirty")
            status.dirty();
          return executeRefinement(inner.value).then(() => {
            return { status: status.value, value: inner.value };
          });
        });
      }
    }
    if (effect.type === "transform") {
      if (ctx.common.async === false) {
        const base = this._def.schema._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (!isValid(base))
          return INVALID;
        const result = effect.transform(base.value, checkCtx);
        if (result instanceof Promise) {
          throw new Error(`Asynchronous transform encountered during synchronous parse operation. Use .parseAsync instead.`);
        }
        return { status: status.value, value: result };
      } else {
        return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((base) => {
          if (!isValid(base))
            return INVALID;
          return Promise.resolve(effect.transform(base.value, checkCtx)).then((result) => ({
            status: status.value,
            value: result
          }));
        });
      }
    }
    util.assertNever(effect);
  }
};
ZodEffects.create = (schema, effect, params) => {
  return new ZodEffects({
    schema,
    typeName: ZodFirstPartyTypeKind.ZodEffects,
    effect,
    ...processCreateParams(params)
  });
};
ZodEffects.createWithPreprocess = (preprocess, schema, params) => {
  return new ZodEffects({
    schema,
    effect: { type: "preprocess", transform: preprocess },
    typeName: ZodFirstPartyTypeKind.ZodEffects,
    ...processCreateParams(params)
  });
};
var ZodOptional = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType === ZodParsedType.undefined) {
      return OK(void 0);
    }
    return this._def.innerType._parse(input);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodOptional.create = (type, params) => {
  return new ZodOptional({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodOptional,
    ...processCreateParams(params)
  });
};
var ZodNullable = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType === ZodParsedType.null) {
      return OK(null);
    }
    return this._def.innerType._parse(input);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodNullable.create = (type, params) => {
  return new ZodNullable({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodNullable,
    ...processCreateParams(params)
  });
};
var ZodDefault = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    let data = ctx.data;
    if (ctx.parsedType === ZodParsedType.undefined) {
      data = this._def.defaultValue();
    }
    return this._def.innerType._parse({
      data,
      path: ctx.path,
      parent: ctx
    });
  }
  removeDefault() {
    return this._def.innerType;
  }
};
ZodDefault.create = (type, params) => {
  return new ZodDefault({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodDefault,
    defaultValue: typeof params.default === "function" ? params.default : () => params.default,
    ...processCreateParams(params)
  });
};
var ZodCatch = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const newCtx = {
      ...ctx,
      common: {
        ...ctx.common,
        issues: []
      }
    };
    const result = this._def.innerType._parse({
      data: newCtx.data,
      path: newCtx.path,
      parent: {
        ...newCtx
      }
    });
    if (isAsync(result)) {
      return result.then((result2) => {
        return {
          status: "valid",
          value: result2.status === "valid" ? result2.value : this._def.catchValue({
            get error() {
              return new ZodError(newCtx.common.issues);
            },
            input: newCtx.data
          })
        };
      });
    } else {
      return {
        status: "valid",
        value: result.status === "valid" ? result.value : this._def.catchValue({
          get error() {
            return new ZodError(newCtx.common.issues);
          },
          input: newCtx.data
        })
      };
    }
  }
  removeCatch() {
    return this._def.innerType;
  }
};
ZodCatch.create = (type, params) => {
  return new ZodCatch({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodCatch,
    catchValue: typeof params.catch === "function" ? params.catch : () => params.catch,
    ...processCreateParams(params)
  });
};
var ZodNaN = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.nan) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.nan,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return { status: "valid", value: input.data };
  }
};
ZodNaN.create = (params) => {
  return new ZodNaN({
    typeName: ZodFirstPartyTypeKind.ZodNaN,
    ...processCreateParams(params)
  });
};
var BRAND = /* @__PURE__ */ Symbol("zod_brand");
var ZodBranded = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const data = ctx.data;
    return this._def.type._parse({
      data,
      path: ctx.path,
      parent: ctx
    });
  }
  unwrap() {
    return this._def.type;
  }
};
var ZodPipeline = class _ZodPipeline extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.common.async) {
      const handleAsync = async () => {
        const inResult = await this._def.in._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (inResult.status === "aborted")
          return INVALID;
        if (inResult.status === "dirty") {
          status.dirty();
          return DIRTY(inResult.value);
        } else {
          return this._def.out._parseAsync({
            data: inResult.value,
            path: ctx.path,
            parent: ctx
          });
        }
      };
      return handleAsync();
    } else {
      const inResult = this._def.in._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
      if (inResult.status === "aborted")
        return INVALID;
      if (inResult.status === "dirty") {
        status.dirty();
        return {
          status: "dirty",
          value: inResult.value
        };
      } else {
        return this._def.out._parseSync({
          data: inResult.value,
          path: ctx.path,
          parent: ctx
        });
      }
    }
  }
  static create(a, b) {
    return new _ZodPipeline({
      in: a,
      out: b,
      typeName: ZodFirstPartyTypeKind.ZodPipeline
    });
  }
};
var ZodReadonly = class extends ZodType {
  _parse(input) {
    const result = this._def.innerType._parse(input);
    const freeze = (data) => {
      if (isValid(data)) {
        data.value = Object.freeze(data.value);
      }
      return data;
    };
    return isAsync(result) ? result.then((data) => freeze(data)) : freeze(result);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodReadonly.create = (type, params) => {
  return new ZodReadonly({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodReadonly,
    ...processCreateParams(params)
  });
};
function cleanParams(params, data) {
  const p = typeof params === "function" ? params(data) : typeof params === "string" ? { message: params } : params;
  const p2 = typeof p === "string" ? { message: p } : p;
  return p2;
}
function custom(check, _params = {}, fatal) {
  if (check)
    return ZodAny.create().superRefine((data, ctx) => {
      const r = check(data);
      if (r instanceof Promise) {
        return r.then((r2) => {
          if (!r2) {
            const params = cleanParams(_params, data);
            const _fatal = params.fatal ?? fatal ?? true;
            ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
          }
        });
      }
      if (!r) {
        const params = cleanParams(_params, data);
        const _fatal = params.fatal ?? fatal ?? true;
        ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
      }
      return;
    });
  return ZodAny.create();
}
var late = {
  object: ZodObject.lazycreate
};
var ZodFirstPartyTypeKind;
(function(ZodFirstPartyTypeKind2) {
  ZodFirstPartyTypeKind2["ZodString"] = "ZodString";
  ZodFirstPartyTypeKind2["ZodNumber"] = "ZodNumber";
  ZodFirstPartyTypeKind2["ZodNaN"] = "ZodNaN";
  ZodFirstPartyTypeKind2["ZodBigInt"] = "ZodBigInt";
  ZodFirstPartyTypeKind2["ZodBoolean"] = "ZodBoolean";
  ZodFirstPartyTypeKind2["ZodDate"] = "ZodDate";
  ZodFirstPartyTypeKind2["ZodSymbol"] = "ZodSymbol";
  ZodFirstPartyTypeKind2["ZodUndefined"] = "ZodUndefined";
  ZodFirstPartyTypeKind2["ZodNull"] = "ZodNull";
  ZodFirstPartyTypeKind2["ZodAny"] = "ZodAny";
  ZodFirstPartyTypeKind2["ZodUnknown"] = "ZodUnknown";
  ZodFirstPartyTypeKind2["ZodNever"] = "ZodNever";
  ZodFirstPartyTypeKind2["ZodVoid"] = "ZodVoid";
  ZodFirstPartyTypeKind2["ZodArray"] = "ZodArray";
  ZodFirstPartyTypeKind2["ZodObject"] = "ZodObject";
  ZodFirstPartyTypeKind2["ZodUnion"] = "ZodUnion";
  ZodFirstPartyTypeKind2["ZodDiscriminatedUnion"] = "ZodDiscriminatedUnion";
  ZodFirstPartyTypeKind2["ZodIntersection"] = "ZodIntersection";
  ZodFirstPartyTypeKind2["ZodTuple"] = "ZodTuple";
  ZodFirstPartyTypeKind2["ZodRecord"] = "ZodRecord";
  ZodFirstPartyTypeKind2["ZodMap"] = "ZodMap";
  ZodFirstPartyTypeKind2["ZodSet"] = "ZodSet";
  ZodFirstPartyTypeKind2["ZodFunction"] = "ZodFunction";
  ZodFirstPartyTypeKind2["ZodLazy"] = "ZodLazy";
  ZodFirstPartyTypeKind2["ZodLiteral"] = "ZodLiteral";
  ZodFirstPartyTypeKind2["ZodEnum"] = "ZodEnum";
  ZodFirstPartyTypeKind2["ZodEffects"] = "ZodEffects";
  ZodFirstPartyTypeKind2["ZodNativeEnum"] = "ZodNativeEnum";
  ZodFirstPartyTypeKind2["ZodOptional"] = "ZodOptional";
  ZodFirstPartyTypeKind2["ZodNullable"] = "ZodNullable";
  ZodFirstPartyTypeKind2["ZodDefault"] = "ZodDefault";
  ZodFirstPartyTypeKind2["ZodCatch"] = "ZodCatch";
  ZodFirstPartyTypeKind2["ZodPromise"] = "ZodPromise";
  ZodFirstPartyTypeKind2["ZodBranded"] = "ZodBranded";
  ZodFirstPartyTypeKind2["ZodPipeline"] = "ZodPipeline";
  ZodFirstPartyTypeKind2["ZodReadonly"] = "ZodReadonly";
})(ZodFirstPartyTypeKind || (ZodFirstPartyTypeKind = {}));
var instanceOfType = (cls, params = {
  message: `Input not instance of ${cls.name}`
}) => custom((data) => data instanceof cls, params);
var stringType = ZodString.create;
var numberType = ZodNumber.create;
var nanType = ZodNaN.create;
var bigIntType = ZodBigInt.create;
var booleanType = ZodBoolean.create;
var dateType = ZodDate.create;
var symbolType = ZodSymbol.create;
var undefinedType = ZodUndefined.create;
var nullType = ZodNull.create;
var anyType = ZodAny.create;
var unknownType = ZodUnknown.create;
var neverType = ZodNever.create;
var voidType = ZodVoid.create;
var arrayType = ZodArray.create;
var objectType = ZodObject.create;
var strictObjectType = ZodObject.strictCreate;
var unionType = ZodUnion.create;
var discriminatedUnionType = ZodDiscriminatedUnion.create;
var intersectionType = ZodIntersection.create;
var tupleType = ZodTuple.create;
var recordType = ZodRecord.create;
var mapType = ZodMap.create;
var setType = ZodSet.create;
var functionType = ZodFunction.create;
var lazyType = ZodLazy.create;
var literalType = ZodLiteral.create;
var enumType = ZodEnum.create;
var nativeEnumType = ZodNativeEnum.create;
var promiseType = ZodPromise.create;
var effectsType = ZodEffects.create;
var optionalType = ZodOptional.create;
var nullableType = ZodNullable.create;
var preprocessType = ZodEffects.createWithPreprocess;
var pipelineType = ZodPipeline.create;
var ostring = () => stringType().optional();
var onumber = () => numberType().optional();
var oboolean = () => booleanType().optional();
var coerce = {
  string: ((arg) => ZodString.create({ ...arg, coerce: true })),
  number: ((arg) => ZodNumber.create({ ...arg, coerce: true })),
  boolean: ((arg) => ZodBoolean.create({
    ...arg,
    coerce: true
  })),
  bigint: ((arg) => ZodBigInt.create({ ...arg, coerce: true })),
  date: ((arg) => ZodDate.create({ ...arg, coerce: true }))
};
var NEVER = INVALID;

// src/store.ts
import { chmodSync, existsSync as existsSync3, mkdirSync } from "node:fs";
import { dirname as dirname2 } from "node:path";
import { DatabaseSync } from "node:sqlite";
var MAX_FIX_ROUNDS = 10;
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
  fixes INTEGER NOT NULL DEFAULT 0 CHECK (fixes BETWEEN 0 AND ${MAX_FIX_ROUNDS}),
  last_turn TEXT,
  revision TEXT,
  review_kind TEXT NOT NULL DEFAULT 'pending' CHECK (review_kind IN ('pending','self','independent','human')),
  brief TEXT,
  evidence TEXT,
  sandbox_config TEXT,
  PRIMARY KEY (repo, task)
)`;
var LEGACY_DROP_INDEXES = `
DROP INDEX IF EXISTS one_active_task_per_worktree;
DROP INDEX IF EXISTS one_active_task_per_gemini;
`;
var WORKTREE_LOOKUP_INDEX = `
CREATE INDEX IF NOT EXISTS idx_tasks_worktree_state
ON tasks(worktree, state)`;
var GEMINI_LOOKUP_INDEX = `
CREATE INDEX IF NOT EXISTS idx_tasks_gemini_state
ON tasks(gemini_id, state) WHERE gemini_id IS NOT NULL`;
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
  started_at TEXT,
  finished_at TEXT,
  token_usage TEXT,
  PRIMARY KEY (repo, task, seq),
  FOREIGN KEY (repo, task) REFERENCES tasks(repo, task)
)`;
var TASK_COLS = "repo, task, title, gemini_id, thread_id, project_id, worktree, branch, base_sha, state, writer, seq, fixes, last_turn, revision, review_kind, brief, evidence, sandbox_config";
var RUN_COLS = "repo, task, seq, request_id, actor, action, turn_id, status, summary, started_at, finished_at, token_usage";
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
  "evidence",
  "sandbox_config"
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
    evidence: typeof raw.evidence === "string" ? raw.evidence : null,
    sandbox_config: typeof raw.sandbox_config === "string" ? raw.sandbox_config : null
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
    summary: typeof raw.summary === "string" ? raw.summary : null,
    started_at: typeof raw.started_at === "string" ? raw.started_at : null,
    finished_at: typeof raw.finished_at === "string" ? raw.finished_at : null,
    token_usage: typeof raw.token_usage === "string" ? raw.token_usage : null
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
  const fixesCheck = sqlRow?.sql?.match(/\bfixes\b[^,]*CHECK\s*\(\s*fixes\s+BETWEEN\s+0\s+AND\s+(\d+)\s*\)/i);
  if (fixesCheck && Number(fixesCheck[1]) < MAX_FIX_ROUNDS) return true;
  return false;
}
function readTasksReadOnly(dbPath, task, canonicalRoots) {
  if (!existsSync3(dbPath)) return [];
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
      "evidence",
      "sandbox_config"
    ].filter((c) => cols.has(c)).join(", ");
    const rows = db.prepare(`SELECT ${selectList} FROM tasks WHERE task = ?`).all(task);
    return rows.filter((row) => canonicalRoots.has(String(row.worktree))).map(normalizeTaskRow);
  } finally {
    db.close();
  }
}
function readLatestRunReadOnly(dbPath, repo, task) {
  if (!existsSync3(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const cols = tableColumns(db, "runs");
    if (!cols.size || !cols.has("actor")) return null;
    const selectList = ["repo", "task", "seq", "request_id", "actor", "action", "turn_id", "status", "summary", "started_at", "finished_at", "token_usage"].filter((c) => cols.has(c)).join(", ");
    const row = db.prepare(`SELECT ${selectList} FROM runs WHERE repo = ? AND task = ? ORDER BY seq DESC LIMIT 1`).get(repo, task);
    return row ? normalizeRunRow(row) : null;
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
    const existed = existsSync3(dbPath);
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
        const has = (c) => cols.has(c);
        const existingRunsCols = tableColumns(db, "runs");
        const existingRuns = existingRunsCols.size > 0 ? db.prepare("SELECT * FROM runs").all() : [];
        const existingTasks = db.prepare("SELECT * FROM tasks").all();
        db.exec("DROP TABLE IF EXISTS runs;");
        db.exec("DROP TABLE tasks;");
        db.exec(TASKS_SCHEMA);
        db.exec(WORKTREE_LOOKUP_INDEX);
        db.exec(GEMINI_LOOKUP_INDEX);
        db.exec(RUNS_SCHEMA);
        const insTask = db.prepare(
          `INSERT INTO tasks (${TASK_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
            sandbox_config: has("sandbox_config") ? r.sandbox_config : null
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
            n.evidence,
            n.sandbox_config
          );
        }
        const insRun = db.prepare(
          `INSERT INTO runs (${RUN_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
            typeof r.token_usage === "string" ? r.token_usage : null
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
    const needSandboxCol = !cols.has("sandbox_config");
    const needRunExtraCols = runsCols.size > 0 && (!runsCols.has("started_at") || !runsCols.has("finished_at") || !runsCols.has("token_usage"));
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
  listActiveTasksByWorktree(worktree) {
    const rows = this.db.prepare(`SELECT ${TASK_COLS} FROM tasks WHERE worktree = ? AND state <> 'closed' ORDER BY seq DESC`).all(worktree);
    return rows.map(normalizeTaskRow);
  }
  listActiveTasksByGeminiId(geminiId) {
    const rows = this.db.prepare(`SELECT ${TASK_COLS} FROM tasks WHERE gemini_id = ? AND state <> 'closed' ORDER BY seq DESC`).all(geminiId);
    return rows.map(normalizeTaskRow);
  }
  findActiveTaskByWorktree(worktree) {
    return this.listActiveTasksByWorktree(worktree)[0] ?? null;
  }
  findTaskByGeminiId(geminiId) {
    return this.listActiveTasksByGeminiId(geminiId)[0] ?? null;
  }
  findProjectIdForRepo(repo) {
    const rows = this.db.prepare("SELECT DISTINCT project_id FROM tasks WHERE repo = ? AND project_id IS NOT NULL").all(repo);
    return rows.length === 1 ? rows[0].project_id : null;
  }
  createTask(input) {
    return this.inTx(() => {
      const dup = this.getTask(input.repo, input.task);
      if (dup) {
        throw Error(`\u4EFB\u52A1 ${input.task} \u5DF2\u5B58\u5728\uFF08\u72B6\u6001=${dup.state}\uFF0Cseq=${dup.seq}\uFF09\uFF0C\u8BF7\u4F7F\u7528\u65B0\u4EFB\u52A1\u53F7\u6216\u7EED\u63A5\u539F\u4EFB\u52A1\u3002`);
      }
      this.db.prepare(
        `INSERT INTO tasks (${TASK_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)`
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
        input.sandbox_config ?? null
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
      this.db.prepare(`INSERT INTO runs (${RUN_COLS}) VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', NULL, ?, NULL, NULL)`).run(input.repo, input.task, nextSeq, input.requestId, input.actor, input.action, (/* @__PURE__ */ new Date()).toISOString());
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
        "UPDATE runs SET status = ?, turn_id = COALESCE(?, turn_id), summary = COALESCE(?, summary), finished_at = COALESCE(finished_at, ?), token_usage = COALESCE(?, token_usage) WHERE repo = ? AND task = ? AND seq = ?"
      ).run(
        input.status,
        input.turnId ?? null,
        input.summary ?? null,
        (/* @__PURE__ */ new Date()).toISOString(),
        input.tokenUsage ?? null,
        input.repo,
        input.task,
        input.seq
      ).changes;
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
  /**
   * Rebinds a running task's gemini_id to a new conversation WITHOUT bumping seq,
   * so the in-flight hosted turn's finishRun(seq) still converges cleanly.
   */
  rebindGeminiIdWhileRunning(repo, task, expectedSeq, newGeminiId) {
    return this.inTx(() => {
      const cur = this.getTask(repo, task);
      if (!cur) throw Error(`\u672A\u627E\u5230\u4EFB\u52A1 ${task}\u3002`);
      if (cur.seq !== expectedSeq) {
        throw Error(`\u4EFB\u52A1\u5E8F\u53F7\u5DF2\u53D8\u5316\uFF08\u671F\u671B ${expectedSeq}\uFF0C\u5F53\u524D ${cur.seq}\uFF0C\u72B6\u6001 ${cur.state}\uFF09\uFF0C\u8BF7\u5148\u5237\u65B0\u72B6\u6001\u3002`);
      }
      if (cur.state !== "running") {
        throw Error(`\u4EFB\u52A1 ${task} \u5F53\u524D\u4E0D\u5728\u8FD0\u884C\u4E2D\uFF08\u72B6\u6001 ${cur.state}\uFF09\uFF0C\u8BF7\u4F7F\u7528\u5E38\u89C4\u6362\u7ED1\u6D41\u7A0B\u3002`);
      }
      const changed = this.db.prepare("UPDATE tasks SET gemini_id = ? WHERE repo = ? AND task = ? AND seq = ? AND state = 'running'").run(newGeminiId, repo, task, expectedSeq).changes;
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

// src/status.ts
var context = external_exports.object({
  conversationId: external_exports.string().uuid(),
  workspacePaths: external_exports.array(external_exports.string().startsWith("/")).min(1)
}).strict();
var binding = external_exports.object({
  task: external_exports.string().min(1),
  worktree: external_exports.string().startsWith("/"),
  project_id: external_exports.string().uuid().nullable(),
  thread_id: external_exports.string().uuid(),
  gemini_id: external_exports.string().uuid().nullable(),
  last_turn: external_exports.string().uuid().nullable()
});
var ACTIVE_TURN_STATUSES = /* @__PURE__ */ new Set(["inProgress", "running", "pending", "queued"]);
function parseSandboxConfig(raw) {
  if (!raw) return { extraWritablePaths: [], networkAccess: false };
  try {
    const parsed = JSON.parse(raw);
    const extraWritablePaths = Array.isArray(parsed.extraWritablePaths) ? parsed.extraWritablePaths.filter((p) => typeof p === "string" && p.startsWith("/")) : [];
    const workspaceRoot = typeof parsed.workspaceRoot === "string" && parsed.workspaceRoot.startsWith("/") ? parsed.workspaceRoot : void 0;
    return {
      ...workspaceRoot ? { workspaceRoot } : {},
      extraWritablePaths,
      networkAccess: parsed.networkAccess === true
    };
  } catch {
    return { extraWritablePaths: [], networkAccess: false };
  }
}
function describeSandboxCapabilities(worktree, cfg, mode = "workspace-write") {
  if (mode === "read-only") {
    return {
      mode,
      writableRoots: [],
      extraWritablePaths: cfg.extraWritablePaths,
      networkAccess: false,
      networkScope: "none",
      loopbackBindAllowed: false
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
    loopbackBindAllowed: cfg.networkAccess
  };
}
function truncatePreservingTail(text, maxChars = 6e3, headChars = 2e3) {
  if (text.length <= maxChars) return text;
  const tailBudget = Math.max(500, maxChars - headChars - 40);
  const omitted = text.length - headChars - tailBudget;
  return `${text.slice(0, headChars)}
\u2026[\u4E2D\u95F4\u7701\u7565 ${omitted} \u5B57\u7B26\uFF0C\u5DF2\u4FDD\u7559\u7ED3\u5C3E\u5B8C\u6574\u7ED3\u8BBA]\u2026
${text.slice(-tailBudget)}`;
}
function tailSnippet(text, maxChars = 300) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.length <= maxChars) return trimmed;
  return `\u2026${trimmed.slice(-maxChars)}`;
}
function summarizeTurn(turn) {
  const items = turn.items ?? [];
  const userPrompt = items.filter((i) => i.type === "userMessage").map((i) => i.text ?? i.content?.map((c) => c.text ?? "").join("") ?? "").filter(Boolean).join("\n").trim().slice(0, 300);
  const agentSummaryRaw = items.filter((i) => i.type === "agentMessage").map((i) => i.text ?? i.content?.map((c) => c.text ?? "").join("") ?? "").filter(Boolean).join("\n").trim();
  const agentSummary = truncatePreservingTail(agentSummaryRaw, 6e3, 2e3);
  const commands = items.filter((i) => i.type === "commandExecution").slice(0, 20).map((i) => {
    const outputTail = tailSnippet(i.aggregatedOutput, 300);
    return {
      command: (i.command ?? "").slice(0, 300),
      status: i.status ?? "unknown",
      exitCode: i.exitCode ?? null,
      ...typeof i.durationMs === "number" ? { durationMs: i.durationMs } : {},
      ...outputTail ? { outputTail } : {}
    };
  });
  const changedFileSet = /* @__PURE__ */ new Set();
  for (const item of items) {
    if (item.type === "fileChange" && Array.isArray(item.changes)) {
      for (const ch of item.changes) {
        if (ch.path) changedFileSet.add(ch.path);
      }
    }
  }
  return {
    ...userPrompt ? { userPrompt } : {},
    agentSummary,
    commands,
    changedFiles: [...changedFileSet].slice(0, 100),
    error: turn.error?.message ?? null
  };
}
async function readCodexThreadProgress(client, params) {
  const { thread } = await client.threadRead({ threadId: params.threadId, includeTurns: false });
  const threadCanon = thread.cwd ? (() => {
    try {
      return realpathSync2(thread.cwd);
    } catch {
      return null;
    }
  })() : null;
  const cwdOk = threadCanon !== null && (threadCanon === params.worktree || params.expectedCwd !== void 0 && threadCanon === params.expectedCwd);
  if (thread.id !== params.threadId || params.projectId && thread.projectId !== params.projectId || !cwdOk) {
    throw Error("Codex \u7EBF\u7A0B\u3001\u9879\u76EE\u6216\u76EE\u5F55\u4E0D\u5339\u914D\uFF0C\u5DF2\u505C\u6B62\u67E5\u8BE2\u3002");
  }
  const waitMs = Math.min(Math.max(0, params.waitSeconds ?? 0), 60) * 1e3;
  const pollMs = Math.max(50, params.pollIntervalMs ?? 500);
  const deadline = Date.now() + waitMs;
  const summaryTurns = params.includeSummary ? Math.min(Math.max(1, Math.trunc(params.summaryTurns ?? 1)), 10) : 1;
  let turns = [];
  let latest;
  for (; ; ) {
    const page = await client.threadTurnsList({
      threadId: params.threadId,
      sortDirection: "desc",
      limit: summaryTurns,
      ...params.includeSummary ? { itemsView: "full" } : {}
    });
    turns = page.data ?? page.turns ?? [];
    latest = turns[0];
    if (!latest?.id || !latest.status) throw Error("\u65E0\u6CD5\u786E\u8BA4\u6700\u65B0\u8F6E\u6B21\u3002");
    if (!ACTIVE_TURN_STATUSES.has(latest.status) || Date.now() >= deadline) break;
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
  }
  const recentTurns = params.includeSummary && summaryTurns > 1 ? [...turns].reverse().map((t) => ({
    turnId: t.id,
    status: t.status ?? "unknown",
    ...summarizeTurn(t)
  })) : void 0;
  return {
    thread,
    latest,
    lastTurnSummary: params.includeSummary ? summarizeTurn(latest) : void 0,
    recentTurns
  };
}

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
var KNOWN_COMMANDS = /* @__PURE__ */ new Set(["status", "watch", "takeover", "checkpoint", "review", "pause", "doctor"]);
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
    dbExists = existsSync4(dbPath);
  } catch (err) {
    hints.push(err instanceof Error ? err.message : String(err));
  }
  const globalManifest = join3(home, ".gemini", "config", "plugins", "codebaton", "plugin.json");
  const globalInstalled = existsSync4(globalManifest);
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
function clampInt(val, fallback, min, max) {
  if (val === void 0 || !Number.isFinite(val)) return fallback;
  return Math.min(Math.max(Math.trunc(val), min), max);
}
function formatWatchSnapshot(snap) {
  const lines = [];
  if (snap.state === "unbound") {
    lines.push(`[${snap.task}] \u72B6\u6001\uFF1A\u672A\u7ED1\u5B9A\uFF08\u5DE5\u4F5C\u533A ${snap.worktree}\uFF09`);
    return lines.join("\n");
  }
  const titlePart = snap.title && snap.title !== snap.task ? ` ${snap.title}` : "";
  const turnPart = snap.turnStatus ? ` | turn=${snap.turnStatus}` : "";
  lines.push(`[${snap.task}]${titlePart} | state=${snap.state} seq=${snap.seq ?? 0} writer=${snap.writer ?? "-"}${turnPart}`);
  const revPart = snap.revisionChanged ? "\u5DE5\u4F5C\u533A\u5DF2\u53D8\u5316" : "\u5DE5\u4F5C\u533A\u4E0E\u68C0\u67E5\u70B9\u4E00\u81F4";
  lines.push(`\u76EE\u5F55\uFF1A${snap.worktree}${snap.branch ? ` (${snap.branch})` : ""} | ${revPart}`);
  if (snap.threadId) {
    const effPart = snap.threadEffort ? ` | effort=${snap.threadEffort}` : "";
    lines.push(`Codex \u7EBF\u7A0B\uFF1A${snap.threadId}${effPart}\uFF08\u7EAF\u53EA\u8BFB\u76D1\u63A7\uFF0C\u4E0D\u5360\u5199\u9501\uFF09`);
  } else {
    lines.push("\u6A21\u5F0F\uFF1A\u5355\u7AEF\u4EFB\u52A1\uFF08\u672A\u7ED1\u5B9A Codex \u7EBF\u7A0B\uFF09");
  }
  if (snap.sandbox) {
    const extraPart = snap.sandbox.extraWritablePaths.length ? ` | extra=${snap.sandbox.extraWritablePaths.join(",")}` : "";
    lines.push(`\u6C99\u7BB1\uFF1Anetwork=${snap.sandbox.networkAccess ? "full" : "off"}${extraPart}`);
  }
  if (snap.pendingRun) {
    lines.push(`\u5F85\u5904\u7406\u8BB0\u5F55\uFF1Aseq=${snap.pendingRun.seq} action=${snap.pendingRun.action} status=${snap.pendingRun.status}`);
  } else if (snap.lastRunStatus && snap.lastRunStatus !== "completed") {
    lines.push(`\u4E0A\u6B21\u8FD0\u884C\u72B6\u6001\uFF1A${snap.lastRunStatus}${snap.lastRunSummary ? ` \u2014 ${snap.lastRunSummary}` : ""}`);
  }
  if (snap.error) {
    lines.push(`\u8BFB\u53D6\u63D0\u793A\uFF1A${snap.error}`);
  }
  for (const [idx, t] of (snap.turns ?? []).entries()) {
    lines.push("");
    lines.push(`--- \u8F6E\u6B21 #${idx + 1} [${t.status}] ${t.turnId.slice(0, 8)} ---`);
    if (t.userPrompt) {
      lines.push(`\u6307\u4EE4\uFF1A${t.userPrompt.replace(/\s+/g, " ")}`);
    }
    if (t.commands.length) {
      lines.push("\u547D\u4EE4\uFF1A");
      for (const c of t.commands) {
        const meta = [c.status];
        if (c.exitCode !== null) meta.push(`exit=${c.exitCode}`);
        if (c.durationMs !== void 0) meta.push(`${(c.durationMs / 1e3).toFixed(1)}s`);
        lines.push(`  - [${meta.join(", ")}] ${c.command}`);
        if (c.outputTail) {
          lines.push(`    \u8F93\u51FA\u5C3E\u6BB5\uFF1A${c.outputTail.replace(/\s+/g, " ")}`);
        }
      }
    }
    if (t.changedFiles.length) {
      lines.push(`\u6539\u52A8\u6587\u4EF6\uFF08${t.changedFiles.length}\uFF09\uFF1A${t.changedFiles.join(", ")}`);
    }
    if (t.agentSummary) {
      lines.push(`\u56DE\u590D\u6458\u8981\uFF1A${t.agentSummary}`);
    }
    if (t.error) {
      lines.push(`\u8F6E\u6B21\u9519\u8BEF\uFF1A${t.error}`);
    }
  }
  return lines.join("\n");
}
async function runWatch(options) {
  const task = options.task.trim();
  if (!task) throw Error("\u7F3A\u5C11\u5FC5\u9700\u53C2\u6570 --task\u3002");
  const cwd = realpathSync3(options.cwd || process.cwd());
  const env = options.env ?? process.env;
  const dbPath = join3(resolveDataDir(env), "bridge.sqlite");
  const ws = inspectWorkspace(cwd);
  const summaryTurns = clampInt(options.turns, 3, 1, 10);
  const intervalMs = Math.max(50, options.intervalMs ?? 2e3);
  const write = options.write ?? ((chunk) => {
    process.stdout.write(chunk);
  });
  const maxIterations = options.once ? 1 : options.maxIterations ?? Number.POSITIVE_INFINITY;
  let client = null;
  let lastFingerprint = "";
  let lastSnapshot = { task, state: "unbound", worktree: ws.worktree };
  try {
    for (let iter = 0; iter < maxIterations; iter++) {
      if (options.signal?.aborted) break;
      const matches = readTasksReadOnly(dbPath, task, /* @__PURE__ */ new Set([ws.worktree, cwd]));
      let snap;
      if (!matches.length) {
        snap = { task, state: "unbound", worktree: ws.worktree };
      } else if (matches.length !== 1) {
        throw Error("\u540C\u4E00\u4EFB\u52A1\u53F7\u547D\u4E2D\u4E86\u591A\u4E2A\u5DE5\u4F5C\u76EE\u5F55\uFF0C\u8BF7\u7528 --cwd \u7F29\u5C0F\u8303\u56F4\u3002");
      } else {
        const row = matches[0];
        const sandboxCfg = parseSandboxConfig(row.sandbox_config);
        const sandbox = describeSandboxCapabilities(row.worktree, sandboxCfg);
        const rev = row.revision ? computeRevision(row.worktree, row.base_sha, sandboxCfg.extraWritablePaths) : null;
        const revisionChanged = row.revision ? !rev?.ok || rev.revision !== row.revision : false;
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
          revisionChanged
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
              summaryTurns
            });
            snap.threadUrl = `codex://threads/${progress.thread.id}`;
            snap.threadEffort = progress.thread.reasoningEffort ?? null;
            snap.lastTurn = progress.latest.id;
            snap.turnStatus = progress.latest.status ?? null;
            snap.changedSinceCheckpoint = row.last_turn !== null ? progress.latest.id !== row.last_turn : true;
            snap.turns = progress.recentTurns ?? (progress.lastTurnSummary ? [{ turnId: progress.latest.id, status: progress.latest.status ?? "unknown", ...progress.lastTurnSummary }] : []);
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
          write(`${JSON.stringify(snap, null, options.once ? 2 : 0)}
`);
        } else {
          const prefix = !options.once && iter > 0 ? "\n==================== \u66F4\u65B0 ====================\n" : "";
          write(`${prefix}${formatWatchSnapshot(snap)}
`);
        }
      }
      if (iter + 1 >= maxIterations || options.signal?.aborted) break;
      await sleep2(intervalMs, void 0, { signal: options.signal }).catch(() => {
      });
    }
    return lastSnapshot;
  } finally {
    if (client) await client.close();
  }
}
function parseWatchArgs(args) {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      task: { type: "string" },
      cwd: { type: "string" },
      turns: { type: "string" },
      interval: { type: "string" },
      once: { type: "boolean" },
      json: { type: "boolean" }
    }
  });
  const task = values.task?.trim();
  if (!task) throw Error("\u7F3A\u5C11\u5FC5\u9700\u53C2\u6570 --task\u3002");
  const turns = values.turns !== void 0 ? parseIntArg(values.turns, "turns") : 3;
  if (turns < 1 || turns > 10) throw Error("\u53C2\u6570 --turns \u5FC5\u987B\u5728 1 \u5230 10 \u4E4B\u95F4\u3002");
  const intervalSec = values.interval !== void 0 ? parseIntArg(values.interval, "interval") : 2;
  if (intervalSec < 1 || intervalSec > 30) throw Error("\u53C2\u6570 --interval \u5FC5\u987B\u5728 1 \u5230 30 \u79D2\u4E4B\u95F4\u3002");
  return {
    task,
    cwd: values.cwd,
    turns,
    intervalMs: intervalSec * 1e3,
    once: Boolean(values.once),
    json: Boolean(values.json)
  };
}
function runCli(argv, env = process.env) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    return {
      usage: "codebaton <doctor|watch|status|takeover|checkpoint|review|pause> [options]"
    };
  }
  if (!KNOWN_COMMANDS.has(cmd)) {
    throw Error(`\u672A\u77E5\u5B50\u547D\u4EE4\uFF1A${cmd}`);
  }
  if (cmd === "doctor") {
    throw Error("doctor \u4E3A\u5F02\u6B65\u547D\u4EE4\uFF0C\u8BF7\u901A\u8FC7 CLI \u5165\u53E3\u6216 runDoctor() \u8C03\u7528\u3002");
  }
  if (cmd === "watch") {
    throw Error("watch \u4E3A\u5F02\u6B65\u547D\u4EE4\uFF0C\u8BF7\u901A\u8FC7 CLI \u5165\u53E3\u6216 runWatch() \u8C03\u7528\u3002");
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
  const cwd = realpathSync3(values.cwd || process.cwd());
  const dbPath = join3(resolveDataDir(env), "bridge.sqlite");
  const ws = inspectWorkspace(cwd);
  if (cmd === "status") {
    const matches = readTasksReadOnly(dbPath, task, /* @__PURE__ */ new Set([ws.worktree, cwd]));
    if (!matches.length) return { task, state: "unbound", worktree: ws.worktree };
    if (matches.length !== 1) throw Error("\u540C\u4E00\u4EFB\u52A1\u53F7\u547D\u4E2D\u4E86\u591A\u4E2A\u5DE5\u4F5C\u76EE\u5F55\u3002");
    const row = matches[0];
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
      ...pendingRun ? { pendingRun } : {},
      ...latestRun && latestRun.status !== "completed" ? { lastRunStatus: latestRun.status, lastRunSummary: latestRun.summary } : {},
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
      return {
        status: "paused",
        task: done.task.task,
        seq: done.task.seq,
        state: done.task.state,
        ...existing.thread_id ? { note: "\u672C\u5730 CLI \u4EC5\u5C06\u4EFB\u52A1\u72B6\u6001\u8BBE\u4E3A paused\uFF0C\u4E0D\u4F1A\u5411\u6B63\u5728\u8FD0\u884C\u7684 Codex \u8F6E\u6B21\u53D1\u9001 turn/interrupt\uFF1B\u5982\u9700\u4E2D\u65AD\u8FDC\u7AEF\u8F6E\u6B21\uFF0C\u8BF7\u5728 agy \u4E2D\u8C03\u7528 task_pause\u3002" } : {}
      };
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
      const sandboxCfg = parseSandboxConfig(existing.sandbox_config);
      const rev = computeRevision(existing.worktree, existing.base_sha, sandboxCfg.extraWritablePaths);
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
var isEntrypoint = process.argv[1] && realpathSync3(process.argv[1]) === realpathSync3(fileURLToPath(import.meta.url));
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
  } else if (args[0] === "watch") {
    try {
      const watchOpts = parseWatchArgs(args.slice(1));
      const ac = new AbortController();
      const onSig = () => ac.abort();
      process.once("SIGINT", onSig);
      process.once("SIGTERM", onSig);
      if (!watchOpts.once && !watchOpts.json) {
        process.stderr.write("\u6B63\u5728\u53EA\u8BFB\u76D1\u63A7\u4EFB\u52A1\u8FDB\u5EA6\uFF08\u4E0D\u5360 Codex \u5199\u9501\uFF0C\u6309 Ctrl+C \u9000\u51FA\uFF09...\n");
      }
      runWatch({ ...watchOpts, signal: ac.signal }).catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }).finally(() => {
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
export {
  formatWatchSnapshot,
  parseWatchArgs,
  runCli,
  runDoctor,
  runWatch
};

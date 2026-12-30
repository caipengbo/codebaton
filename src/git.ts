import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const MAX_BUFFER = 32 * 1024 * 1024;
const MAX_WALK_FILES = 2000;
const MAX_WALK_BYTES = 64 * 1024 * 1024;
const MAX_SINGLE_UNTRACKED_BYTES = 16 * 1024 * 1024;
const CHUNK_SIZE = 64 * 1024;
const MAX_DIFF_FILES = 100;
const MAX_DIFF_PREVIEW_FILES = 30;
const MAX_PER_FILE_DIFF_CHARS = 4000;
const MAX_TOTAL_DIFF_CHARS = 48000;
const MAX_UNTRACKED_PREVIEW_BYTES = 64 * 1024;
const PRIVATE_STATE_FILES = new Set(["bridge.sqlite", "bridge.sqlite-wal", "bridge.sqlite-shm"]);
const WALK_SKIP_DIRS = new Set([
  ".git", "node_modules", "target", ".venv", "venv", "dist", "build", "__pycache__", ".cache", ".next", ".turbo",
]);

export interface WorkspaceInfo {
  worktree: string;
  repo: string;
  isGit: boolean;
  branch: string;
  headSha: string;
  isClean: boolean;
}

export interface FileDiffStat {
  path: string;
  absPath: string;
  status: string;
  added: number | null;
  deleted: number | null;
  diffPreview: string | null;
  truncated?: boolean;
  extraRoot?: string;
}

export interface WorkspaceDiffSummary {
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

export type RevisionResult =
  | { ok: true; revision: string; headSha: string; branch: string; isClean: boolean; untrackedCount: number }
  | { ok: false; reason: string };

function runGit(cwd: string, args: string[]): Buffer {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: MAX_BUFFER,
  });
}

function runGitText(cwd: string, args: string[]): string {
  return runGit(cwd, args).toString("utf8").trim();
}

function tryGitText(cwd: string, args: string[]): string | null {
  try {
    return runGitText(cwd, args);
  } catch {
    return null;
  }
}

function filteredStatusEntries(worktree: string): string[] {
  const raw = runGit(worktree, ["status", "--porcelain=v1", "-z", "-uall"]).toString("utf8");
  const tokens = raw.split("\0");
  const entries: string[] = [];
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

export function inspectWorkspace(cwd: string): WorkspaceInfo {
  const canonical = realpathSync(cwd);
  const topLevel = tryGitText(canonical, ["rev-parse", "--show-toplevel"]);
  if (!topLevel) {
    return {
      worktree: canonical,
      repo: canonical,
      isGit: false,
      branch: "",
      headSha: "",
      isClean: true,
    };
  }
  const worktree = realpathSync(topLevel);
  const commonRaw = runGitText(worktree, ["rev-parse", "--git-common-dir"]);
  const commonDir = realpathSync(resolve(worktree, commonRaw));
  const repo = basename(commonDir) === ".git" ? realpathSync(dirname(commonDir)) : commonDir;
  const headSha = tryGitText(worktree, ["rev-parse", "--verify", "HEAD"]) ?? "";
  const branch =
    tryGitText(worktree, ["symbolic-ref", "--short", "HEAD"]) ??
    (headSha ? `detached:${headSha.slice(0, 12)}` : "");
  const entries = filteredStatusEntries(worktree);
  return {
    worktree,
    repo,
    isGit: true,
    branch,
    headSha,
    isClean: entries.length === 0,
  };
}

function feedFrame(hash: ReturnType<typeof createHash>, label: string, data: Buffer | string): void {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  hash.update(`${label}:${buf.length}\n`);
  hash.update(buf);
  hash.update("\n");
}

function isPluginPrivatePath(relPath: string): boolean {
  if (relPath === ".agents/plugins" || relPath.startsWith(".agents/plugins/")) return true;
  return PRIVATE_STATE_FILES.has(basename(relPath));
}

function isGitIgnored(worktree: string, targetPath: string): boolean {
  try {
    execFileSync("git", ["check-ignore", "-q", targetPath], {
      cwd: worktree,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function feedFileChunked(
  hash: ReturnType<typeof createHash>,
  label: string,
  fullPath: string,
  size: number,
  displayPath: string,
): string | null {
  if (size > MAX_SINGLE_UNTRACKED_BYTES) {
    return `未追踪文件 ${displayPath} 体积过大（${Math.round(size / (1024 * 1024))}MB > 16MB），请将其加入 .gitignore 或移除后再复审。`;
  }
  hash.update(`${label}:${size}\n`);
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

function hashDirectoryTree(hash: ReturnType<typeof createHash>, rootDir: string): string | null {
  const state = { files: 0, bytes: 0 };
  const walk = (dir: string, relBase: string): string | null => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (WALK_SKIP_DIRS.has(ent.name) || PRIVATE_STATE_FILES.has(ent.name)) continue;
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (isPluginPrivatePath(rel)) continue;
      const full = join(dir, ent.name);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        const err = walk(full, rel);
        if (err) return err;
      } else if (st.isSymbolicLink()) {
        state.files++;
        if (state.files > MAX_WALK_FILES) return `附加目录 ${rootDir} 文件数超过 ${MAX_WALK_FILES} 上限，请缩小 extraWritablePaths 范围。`;
        feedFrame(hash, "extra_link_path", rel);
        feedFrame(hash, "extra_link_target", readlinkSync(full));
      } else if (st.isFile()) {
        state.files++;
        if (state.files > MAX_WALK_FILES) return `附加目录 ${rootDir} 文件数超过 ${MAX_WALK_FILES} 上限，请缩小 extraWritablePaths 范围。`;
        state.bytes += st.size;
        if (state.bytes > MAX_WALK_BYTES) return `附加目录 ${rootDir} 总大小超过 64MB 上限，请缩小 extraWritablePaths 范围。`;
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

function hashExtraPath(hash: ReturnType<typeof createHash>, extraPath: string): string | null {
  if (!existsSync(extraPath)) {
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
  const wtDiff = info.headSha
    ? runGit(info.worktree, ["diff", "--binary", "--no-ext-diff", "HEAD", ...pathspec])
    : runGit(info.worktree, ["diff", "--binary", "--no-ext-diff", ...pathspec]);
  feedFrame(hash, "extra_diff", wtDiff);
  const stagedDiff = runGit(info.worktree, ["diff", "--cached", "--binary", "--no-ext-diff", ...pathspec]);
  feedFrame(hash, "extra_diff_staged", stagedDiff);
  const statusRaw = runGit(info.worktree, ["status", "--porcelain=v1", "-z", "-uall", ...pathspec]).toString("utf8");
  feedFrame(hash, "extra_status", statusRaw);
  const untrackedRaw = runGit(info.worktree, ["ls-files", "--others", "--exclude-standard", "-z", ...pathspec]);
  const untrackedPaths = untrackedRaw
    .toString("utf8")
    .split("\0")
    .filter((p) => p.length > 0 && !isPluginPrivatePath(p))
    .sort();
  if (untrackedPaths.length > MAX_WALK_FILES) {
    return `附加目录 ${canon} 未追踪文件数超过 ${MAX_WALK_FILES} 上限，请补充 .gitignore 或缩小范围。`;
  }
  let extraUntrackedBytes = 0;
  for (const rel of untrackedPaths) {
    const full = join(info.worktree, rel);
    const st = lstatSync(full);
    feedFrame(hash, "extra_untracked_path", rel);
    feedFrame(hash, "extra_untracked_mode", String(st.mode));
    if (st.isSymbolicLink()) {
      feedFrame(hash, "extra_untracked_link", readlinkSync(full));
    } else if (st.isFile()) {
      extraUntrackedBytes += st.size;
      if (extraUntrackedBytes > MAX_WALK_BYTES) {
        return `附加目录 ${canon} 未追踪文件总大小超过 64MB 上限，请补充 .gitignore 或缩小范围。`;
      }
      const err = feedFileChunked(hash, "extra_untracked_bytes", full, st.size, rel);
      if (err) return err;
    } else {
      return `附加目录未追踪路径 ${rel} 不是常规文件或软链接，无法可靠计算版本摘要。`;
    }
  }
  return null;
}

/**
 * Computes a deterministic SHA-256 revision over base_sha, HEAD, tracked diff,
 * staged diff, status flags, all non-ignored untracked file paths + contents,
 * and any explicitly configured extra writable paths (sibling repos or gitignored dirs).
 */
export function computeRevision(worktree: string, baseSha: string, extraPaths: string[] = []): RevisionResult {
  try {
    const info = inspectWorkspace(worktree);
    if (!info.isGit) {
      return { ok: false, reason: "当前工作目录不是 Git 仓库，无法可靠计算版本摘要。" };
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
    const untrackedPaths = untrackedRaw
      .toString("utf8")
      .split("\0")
      .filter((p) => p.length > 0 && !isPluginPrivatePath(p))
      .sort();

    if (untrackedPaths.length > MAX_WALK_FILES) {
      return { ok: false, reason: `未追踪文件数超过 ${MAX_WALK_FILES} 上限，请补充 .gitignore 后再计算版本摘要。` };
    }
    let untrackedBytes = 0;
    for (const rel of untrackedPaths) {
      const full = join(info.worktree, rel);
      const st = lstatSync(full);
      feedFrame(hash, "untracked_path", rel);
      feedFrame(hash, "untracked_mode", String(st.mode));
      if (st.isSymbolicLink()) {
        feedFrame(hash, "untracked_link", readlinkSync(full));
      } else if (st.isFile()) {
        untrackedBytes += st.size;
        if (untrackedBytes > MAX_WALK_BYTES) {
          return { ok: false, reason: "未追踪文件总大小超过 64MB 上限，请将大文件加入 .gitignore 后再计算版本摘要。" };
        }
        const err = feedFileChunked(hash, "untracked_bytes", full, st.size, rel);
        if (err) return { ok: false, reason: err };
      } else {
        return { ok: false, reason: `未追踪路径 ${rel} 不是常规文件或软链接，无法可靠计算版本摘要。` };
      }
    }

    const normalizedExtras = [
      ...new Set(
        extraPaths.map((p) => {
          if (!existsSync(p)) return p;
          return realpathSync(p);
        }),
      ),
    ]
      .filter((p) => p !== info.worktree)
      .sort();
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
      untrackedCount: untrackedPaths.length,
    };
  } catch (err) {
    return {
      ok: false,
      reason: `计算工作区版本摘要失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function hasValidCommit(worktree: string, ref: string): boolean {
  if (!ref) return false;
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], {
      cwd: worktree,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function parseNameStatusZ(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    if (code.startsWith("R") || code.startsWith("C")) {
      i++; // skip old path
      const newPath = tokens[++i];
      if (newPath) map.set(newPath, code[0]!);
    } else {
      const filePath = tokens[++i];
      if (filePath) map.set(filePath, code[0]!);
    }
  }
  return map;
}

function parseNumstatZ(raw: string): Array<{ path: string; added: number | null; deleted: number | null }> {
  const result: Array<{ path: string; added: number | null; deleted: number | null }> = [];
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const parts = token.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? null : Number.parseInt(parts[0]!, 10);
    const deleted = parts[1] === "-" ? null : Number.parseInt(parts[1]!, 10);
    let filePath = parts.slice(2).join("\t");
    if (!filePath) {
      // Rename format: "<add>\t<del>\t\0<old>\0<new>\0"
      i++; // old path
      filePath = tokens[++i] ?? "";
    }
    if (!filePath || isPluginPrivatePath(filePath)) continue;
    result.push({
      path: filePath,
      added: Number.isFinite(added) ? added : null,
      deleted: Number.isFinite(deleted) ? deleted : null,
    });
  }
  return result;
}

function splitUnifiedDiffByFile(rawDiff: string): Map<string, string> {
  const byPath = new Map<string, string>();
  if (!rawDiff.trim()) return byPath;
  const chunks = rawDiff.split(/(?=^diff --git )/m);
  for (const chunk of chunks) {
    if (!chunk.startsWith("diff --git ")) continue;
    const lines = chunk.split("\n");
    let target: string | null = null;
    for (let i = 1; i < Math.min(lines.length, 10); i++) {
      const line = lines[i]!;
      if (line.startsWith("+++ b/")) {
        target = line.slice(6);
        break;
      }
      if (line.startsWith("rename to ")) {
        target = line.slice(10);
        break;
      }
      if (line.startsWith("+++ /dev/null")) {
        const prev = lines[i - 1] ?? "";
        if (prev.startsWith("--- a/")) {
          target = prev.slice(6);
          break;
        }
      }
    }
    if (!target) {
      const m = /^diff --git a\/.+ b\/(.+)$/.exec(lines[0] ?? "");
      if (m?.[1]) target = m[1];
    }
    if (target) byPath.set(target, chunk.trimEnd());
  }
  return byPath;
}

function collectSingleRepoDiff(
  worktree: string,
  baseRef: string | null,
  budget: { remainingDiffChars: number; previewCount: number },
  extraRootLabel?: string,
  pathspecSub?: string,
): { files: FileDiffStat[]; totalAdded: number; totalDeleted: number; truncatedFiles: number } {
  const pathspec = pathspecSub ? ["--", pathspecSub] : [];
  const diffRefArgs = baseRef ? [baseRef] : [];
  const nameStatusRaw = runGit(worktree, ["-c", "core.quotePath=false", "diff", "--name-status", "-z", ...diffRefArgs, ...pathspec]).toString("utf8");
  const numstatRaw = runGit(worktree, ["-c", "core.quotePath=false", "diff", "--numstat", "-z", ...diffRefArgs, ...pathspec]).toString("utf8");
  const statusMap = parseNameStatusZ(nameStatusRaw);
  const trackedStats = parseNumstatZ(numstatRaw);

  // If no baseRef (repo with no commits yet), also merge staged diff entries not already listed.
  if (!baseRef) {
    const stagedStatusRaw = runGit(worktree, ["-c", "core.quotePath=false", "diff", "--cached", "--name-status", "-z", ...pathspec]).toString("utf8");
    const stagedNumstatRaw = runGit(worktree, ["-c", "core.quotePath=false", "diff", "--cached", "--numstat", "-z", ...pathspec]).toString("utf8");
    const seen = new Set(trackedStats.map((s) => s.path));
    for (const [p, st] of parseNameStatusZ(stagedStatusRaw)) {
      if (!statusMap.has(p)) statusMap.set(p, st);
    }
    for (const s of parseNumstatZ(stagedNumstatRaw)) {
      if (!seen.has(s.path)) {
        trackedStats.push(s);
        seen.add(s.path);
      }
    }
  }

  const untrackedRaw = runGit(worktree, ["ls-files", "--others", "--exclude-standard", "-z", ...pathspec]).toString("utf8");
  const untrackedPaths = untrackedRaw
    .split("\0")
    .filter((p) => p.length > 0 && !isPluginPrivatePath(p))
    .sort();

  const totalCount = trackedStats.length + untrackedPaths.length;
  const truncatedFiles = Math.max(0, totalCount - MAX_DIFF_FILES);
  const previewTargets: string[] = [];
  for (const s of trackedStats) {
    if (s.added === null && s.deleted === null) continue; // binary
    if (budget.previewCount + previewTargets.length >= MAX_DIFF_PREVIEW_FILES) break;
    previewTargets.push(s.path);
  }

  let unifiedByPath = new Map<string, string>();
  if (previewTargets.length > 0 && budget.remainingDiffChars > 0) {
    try {
      const rawDiff = runGit(worktree, [
        "-c", "core.quotePath=false",
        "diff", "--no-ext-diff", "--no-color", "-U3",
        ...diffRefArgs,
        "--",
        ...previewTargets,
      ]).toString("utf8");
      unifiedByPath = splitUnifiedDiffByFile(rawDiff);
    } catch {
      // keep file list even if unified diff fails
    }
  }

  const files: FileDiffStat[] = [];
  let totalAdded = 0;
  let totalDeleted = 0;

  for (const s of trackedStats) {
    if (files.length >= MAX_DIFF_FILES) break;
    if (typeof s.added === "number") totalAdded += s.added;
    if (typeof s.deleted === "number") totalDeleted += s.deleted;
    let diffPreview: string | null = null;
    let truncated = false;
    const rawChunk = unifiedByPath.get(s.path);
    if (rawChunk && budget.remainingDiffChars > 0 && budget.previewCount < MAX_DIFF_PREVIEW_FILES) {
      const cap = Math.min(MAX_PER_FILE_DIFF_CHARS, budget.remainingDiffChars);
      if (rawChunk.length > cap) {
        diffPreview = `${rawChunk.slice(0, cap)}\n…[差异已截断，完整 diff 请点击文件或用 git diff 查看]`;
        truncated = true;
      } else {
        diffPreview = rawChunk;
      }
      budget.remainingDiffChars -= diffPreview.length;
      budget.previewCount++;
    }
    files.push({
      path: extraRootLabel ? `[${extraRootLabel}] ${s.path}` : s.path,
      absPath: join(worktree, s.path),
      status: statusMap.get(s.path) ?? "M",
      added: s.added,
      deleted: s.deleted,
      diffPreview,
      ...(truncated ? { truncated: true } : {}),
      ...(extraRootLabel ? { extraRoot: extraRootLabel } : {}),
    });
  }

  for (const rel of untrackedPaths) {
    if (files.length >= MAX_DIFF_FILES) break;
    const full = join(worktree, rel);
    let added: number | null = null;
    let diffPreview: string | null = null;
    let truncated = false;
    try {
      const st = lstatSync(full);
      if (st.isFile() && st.size <= MAX_UNTRACKED_PREVIEW_BYTES) {
        const buf = readFileSync(full);
        if (!buf.includes(0)) {
          const text = buf.toString("utf8");
          const lines = text.length === 0 ? [] : text.replace(/\n$/, "").split("\n");
          added = lines.length;
          totalAdded += added;
          if (budget.remainingDiffChars > 0 && budget.previewCount < MAX_DIFF_PREVIEW_FILES && lines.length > 0) {
            const formatted = `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}`;
            const cap = Math.min(MAX_PER_FILE_DIFF_CHARS, budget.remainingDiffChars);
            if (formatted.length > cap) {
              diffPreview = `${formatted.slice(0, cap)}\n…[新文件预览已截断，点击文件名打开完整文件]`;
              truncated = true;
            } else {
              diffPreview = formatted;
            }
            budget.remainingDiffChars -= diffPreview.length;
            budget.previewCount++;
          }
        }
      }
    } catch {
      // ignore unreadable untracked file
    }
    files.push({
      path: extraRootLabel ? `[${extraRootLabel}] ${rel}` : rel,
      absPath: full,
      status: "U",
      added,
      deleted: 0,
      diffPreview,
      ...(truncated ? { truncated: true } : {}),
      ...(extraRootLabel ? { extraRoot: extraRootLabel } : {}),
    });
  }

  return { files, totalAdded, totalDeleted, truncatedFiles };
}

/**
 * Pure read-only workspace diff summary (+added/-deleted + bounded per-file diff preview)
 * for the CodeBaton right side pane. Bounded in size to keep MCP tool payloads well under 1 MiB.
 */
export function collectWorkspaceDiffSummary(
  worktree: string,
  baseSha: string,
  extraPaths: string[] = [],
): WorkspaceDiffSummary {
  try {
    if (!existsSync(worktree)) {
      return {
        isGit: false,
        branch: "",
        baseSha,
        headSha: "",
        files: [],
        totalAdded: 0,
        totalDeleted: 0,
        truncatedFiles: 0,
        diffError: `工作目录不存在：${worktree}`,
      };
    }
    const info = inspectWorkspace(worktree);
    if (!info.isGit) {
      return {
        isGit: false,
        branch: "",
        baseSha,
        headSha: "",
        files: [],
        totalAdded: 0,
        totalDeleted: 0,
        truncatedFiles: 0,
      };
    }
    const baseRef = hasValidCommit(info.worktree, baseSha)
      ? baseSha
      : (hasValidCommit(info.worktree, info.headSha) ? "HEAD" : null);
    const budget = { remainingDiffChars: MAX_TOTAL_DIFF_CHARS, previewCount: 0 };
    const primary = collectSingleRepoDiff(info.worktree, baseRef, budget);
    const files = [...primary.files];
    let totalAdded = primary.totalAdded;
    let totalDeleted = primary.totalDeleted;
    let truncatedFiles = primary.truncatedFiles;

    const normalizedExtras = [
      ...new Set(
        extraPaths
          .filter((p) => existsSync(p))
          .map((p) => realpathSync(p)),
      ),
    ]
      .filter((p) => p !== info.worktree)
      .sort();

    for (const extra of normalizedExtras) {
      if (files.length >= MAX_DIFF_FILES) break;
      try {
        const extraInfo = inspectWorkspace(extra);
        if (!extraInfo.isGit || isGitIgnored(extraInfo.worktree, extra)) {
          // Non-git or gitignored extra directory (e.g. scs-dev/artifacts/<job>/): list its files ordered by mtime desc!
          const extraLabel = basename(extra);
          const collected: Array<{ rel: string; full: string; mtimeMs: number; size: number }> = [];
          const walkExtra = (dir: string, relBase: string) => {
            if (collected.length >= 40) return;
            const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
            for (const ent of entries) {
              if (collected.length >= 40) break;
              if (WALK_SKIP_DIRS.has(ent.name) || PRIVATE_STATE_FILES.has(ent.name)) continue;
              const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
              if (isPluginPrivatePath(rel)) continue;
              const full = join(dir, ent.name);
              const st = lstatSync(full);
              if (st.isDirectory()) {
                walkExtra(full, rel);
              } else if (st.isFile()) {
                collected.push({ rel, full, mtimeMs: st.mtimeMs, size: st.size });
              }
            }
          };
          walkExtra(extra, "");
          collected.sort((a, b) => b.mtimeMs - a.mtimeMs);
          for (const item of collected) {
            if (files.length >= MAX_DIFF_FILES) {
              truncatedFiles++;
              break;
            }
            let added: number | null = null;
            let diffPreview: string | null = null;
            let truncated = false;
            try {
              if (item.size <= MAX_UNTRACKED_PREVIEW_BYTES) {
                const buf = readFileSync(item.full);
                if (!buf.includes(0)) {
                  const text = buf.toString("utf8");
                  const lines = text.length === 0 ? [] : text.replace(/\n$/, "").split("\n");
                  added = lines.length;
                  totalAdded += added;
                  if (budget.remainingDiffChars > 0 && budget.previewCount < MAX_DIFF_PREVIEW_FILES && lines.length > 0) {
                    const formatted = `--- ${item.rel}\n${lines.map((l) => `+${l}`).join("\n")}`;
                    const cap = Math.min(MAX_PER_FILE_DIFF_CHARS, budget.remainingDiffChars);
                    if (formatted.length > cap) {
                      diffPreview = `${formatted.slice(0, cap)}\n…[文件预览已截断，可点击加载完整内容或直接打开原文件]`;
                      truncated = true;
                    } else {
                      diffPreview = formatted;
                    }
                    budget.remainingDiffChars -= diffPreview.length;
                    budget.previewCount++;
                  }
                }
              }
            } catch {
              // skip unreadable file preview
            }
            files.push({
              path: `[${extraLabel}] ${item.rel}`,
              absPath: item.full,
              status: "F",
              added,
              deleted: 0,
              diffPreview,
              ...(truncated ? { truncated: true } : {}),
              extraRoot: extraLabel,
            });
          }
          continue;
        }
        const relSub = relative(extraInfo.worktree, extra);
        const extraRef = hasValidCommit(extraInfo.worktree, extraInfo.headSha) ? "HEAD" : null;
        const sub = collectSingleRepoDiff(
          extraInfo.worktree,
          extraRef,
          budget,
          basename(extra),
          relSub || undefined,
        );
        for (const f of sub.files) {
          if (files.length >= MAX_DIFF_FILES) {
            truncatedFiles++;
            break;
          }
          files.push(f);
        }
        totalAdded += sub.totalAdded;
        totalDeleted += sub.totalDeleted;
        truncatedFiles += sub.truncatedFiles;
      } catch {
        // skip unreadable extra repo
      }
    }

    return {
      isGit: true,
      branch: info.branch,
      baseSha,
      headSha: info.headSha,
      files,
      totalAdded,
      totalDeleted,
      truncatedFiles,
    };
  } catch (err) {
    return {
      isGit: false,
      branch: "",
      baseSha,
      headSha: "",
      files: [],
      totalAdded: 0,
      totalDeleted: 0,
      truncatedFiles: 0,
      diffError: err instanceof Error ? err.message : String(err),
    };
  }
}

const MAX_FULL_FILE_DIFF_CHARS = 120_000;

function isPathInsideRoot(target: string, rootDir: string): boolean {
  const rel = relative(rootDir, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

/**
 * On-demand full unified diff (or text file preview for untracked/non-git artifact files)
 * scoped strictly to the task's authorized worktree and extraPaths.
 */
export function readFullFileDiff(
  worktree: string,
  baseSha: string,
  absPath: string,
  extraPaths: string[] = [],
): { ok: true; diff: string; truncated: boolean } | { ok: false; reason: string } {
  try {
    const primaryRoot = existsSync(worktree) ? realpathSync(worktree) : null;
    if (!primaryRoot) return { ok: false, reason: `工作目录不存在：${worktree}` };
    const allowedRoots = [primaryRoot];
    for (const p of extraPaths) {
      if (existsSync(p)) {
        const canon = realpathSync(p);
        if (!allowedRoots.includes(canon)) allowedRoots.push(canon);
      }
    }

    // Deleted files may no longer exist on disk; canonicalize parent directory when needed.
    let targetCanon: string;
    if (existsSync(absPath)) {
      targetCanon = realpathSync(absPath);
    } else {
      const parent = dirname(absPath);
      if (!existsSync(parent)) return { ok: false, reason: `文件或上级目录不存在：${absPath}` };
      targetCanon = join(realpathSync(parent), basename(absPath));
    }

    const matchedRoot = allowedRoots
      .filter((r) => isPathInsideRoot(targetCanon, r))
      .sort((a, b) => b.length - a.length)[0];
    if (!matchedRoot) {
      return { ok: false, reason: "目标文件不在当前任务授权的工作目录或 extraWritablePaths 范围内。" };
    }

    const rootInfo = inspectWorkspace(matchedRoot);
    const isGitTrackedRoot = rootInfo.isGit && (matchedRoot === primaryRoot || !isGitIgnored(rootInfo.worktree, matchedRoot));
    if (isGitTrackedRoot) {
      const rel = relative(rootInfo.worktree, targetCanon);
      const baseRef =
        matchedRoot === primaryRoot
          ? (hasValidCommit(rootInfo.worktree, baseSha) ? baseSha : (hasValidCommit(rootInfo.worktree, rootInfo.headSha) ? "HEAD" : null))
          : (hasValidCommit(rootInfo.worktree, rootInfo.headSha) ? "HEAD" : null);
      const diffArgs = ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-color", "-U3"];
      if (baseRef) diffArgs.push(baseRef);
      diffArgs.push("--", rel);
      const rawDiff = runGit(rootInfo.worktree, diffArgs).toString("utf8").trimEnd();
      if (rawDiff) {
        const truncated = rawDiff.length > MAX_FULL_FILE_DIFF_CHARS;
        return {
          ok: true,
          diff: truncated ? `${rawDiff.slice(0, MAX_FULL_FILE_DIFF_CHARS)}\n…[超过 120KB 上限已截断，请点击文件名打开原文件]` : rawDiff,
          truncated,
        };
      }
    }

    if (!existsSync(targetCanon)) {
      return { ok: false, reason: "未找到该文件的 Git 差异，且磁盘上文件已删除。" };
    }
    const st = lstatSync(targetCanon);
    if (!st.isFile()) return { ok: false, reason: "目标路径不是普通文件。" };
    if (st.size > 512 * 1024) {
      return { ok: false, reason: `文件体积较大（${Math.round(st.size / 1024)}KB），请直接点击文件名在侧栏打开查看。` };
    }
    const buf = readFileSync(targetCanon);
    if (buf.includes(0)) {
      return { ok: false, reason: "二进制文件无法以文本 Diff 预览。" };
    }
    const text = buf.toString("utf8");
    const lines = text.length === 0 ? [] : text.replace(/\n$/, "").split("\n");
    const formatted = `--- ${relative(matchedRoot, targetCanon) || basename(targetCanon)}\n${lines.map((l) => `+${l}`).join("\n")}`;
    const truncated = formatted.length > MAX_FULL_FILE_DIFF_CHARS;
    return {
      ok: true,
      diff: truncated ? `${formatted.slice(0, MAX_FULL_FILE_DIFF_CHARS)}\n…[超过 120KB 上限已截断]` : formatted,
      truncated,
    };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

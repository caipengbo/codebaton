import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const MAX_BUFFER = 32 * 1024 * 1024;
const MAX_WALK_FILES = 2000;
const MAX_WALK_BYTES = 64 * 1024 * 1024;
const MAX_SINGLE_UNTRACKED_BYTES = 16 * 1024 * 1024;
const CHUNK_SIZE = 64 * 1024;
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

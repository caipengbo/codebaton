import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const MAX_BUFFER = 32 * 1024 * 1024;
const PRIVATE_STATE_FILES = new Set(["bridge.sqlite", "bridge.sqlite-wal", "bridge.sqlite-shm"]);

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

/**
 * Computes a deterministic SHA-256 revision over base_sha, HEAD, tracked diff,
 * staged diff, status flags, and all non-ignored untracked file paths + contents.
 */
export function computeRevision(worktree: string, baseSha: string): RevisionResult {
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

    for (const rel of untrackedPaths) {
      const full = join(info.worktree, rel);
      const st = lstatSync(full);
      feedFrame(hash, "untracked_path", rel);
      feedFrame(hash, "untracked_mode", String(st.mode));
      if (st.isSymbolicLink()) {
        feedFrame(hash, "untracked_link", readlinkSync(full));
      } else if (st.isFile()) {
        feedFrame(hash, "untracked_bytes", readFileSync(full));
      } else {
        return { ok: false, reason: `未追踪路径 ${rel} 不是常规文件或软链接，无法可靠计算版本摘要。` };
      }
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

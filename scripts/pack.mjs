#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = JSON.parse(readFileSync(join(rootDir, "plugin.json"), "utf8"));
const version = plugin.version;
const outDir = join(rootDir, "dist");
const zipName = `codebaton-v${version}.zip`;
const zipPath = join(outDir, zipName);

const RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "install.sh",
  "README.md",
  "LICENSE",
  "THIRD-PARTY-NOTICES.txt",
  "assets/logo.svg",
  "assets/codex-panel.html",
  "rules/AGENTS.md",
  "scripts/context.mjs",
  "scripts/codebaton.mjs",
  "scripts/codebaton-cli.mjs",
];

const stageRoot = mkdtempSync(join(tmpdir(), "codebaton-pack-"));
try {
  const pkgDir = join(stageRoot, "codebaton");
  for (const rel of RUNTIME_FILES) {
    const src = join(rootDir, rel);
    const dst = join(pkgDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
  chmodSync(join(pkgDir, "install.sh"), 0o755);
  chmodSync(join(pkgDir, "scripts/codebaton.mjs"), 0o755);
  chmodSync(join(pkgDir, "scripts/codebaton-cli.mjs"), 0o755);

  mkdirSync(outDir, { recursive: true });
  rmSync(zipPath, { force: true });
  execFileSync("zip", ["-rq", zipPath, "codebaton"], { cwd: stageRoot });

  const bytes = readFileSync(zipPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const sizeKb = (statSync(zipPath).size / 1024).toFixed(1);
  console.log(`[pack] Built ${relative(rootDir, zipPath)} (${sizeKb} KB, sha256:${sha256.slice(0, 16)}...)`);
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
}

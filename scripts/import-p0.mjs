// Explicit, local-only bootstrap for the completed Phase 0 demo. No MCP write tool.
import { readFileSync, realpathSync, mkdirSync } from 'node:fs';
import { isAbsolute, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
const report = realpathSync(process.argv[2]);
const r = JSON.parse(readFileSync(report,'utf8'));
const dir = process.env.PLUGIN_DATA;
assert(dir && isAbsolute(dir), '指定 PLUGIN_DATA 绝对目录');
assert(r.phase === 'done' && r.version.startsWith('codex-cli ') && r.backend.projectAndPath && r.backend.listed);
assert.match(r.projectName, /^Bridge-P0-[0-9a-f]{8}$/);
for (const id of [r.thread, r.project, r.turns.last]) assert.match(id,/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const worktree = realpathSync(join(dirname(report),r.projectName));
process.umask(0o077);
mkdirSync(dir,{recursive:true,mode:0o700});
const db = new DatabaseSync(join(dir,'bridge.sqlite'));
try {
  db.exec(`CREATE TABLE IF NOT EXISTS tasks(
    repo TEXT NOT NULL, task TEXT NOT NULL, worktree TEXT NOT NULL,
    project_id TEXT NOT NULL, thread_id TEXT UNIQUE, gemini_id TEXT UNIQUE,
    last_turn TEXT, PRIMARY KEY(repo,task)
  )`);
  const row = [worktree, 'P0', worktree, r.project, r.thread, r.turns.last];
  db.prepare('INSERT INTO tasks(repo,task,worktree,project_id,thread_id,last_turn) VALUES(?,?,?,?,?,?) ON CONFLICT(repo,task) DO NOTHING').run(...row);
  const saved = db.prepare('SELECT repo,task,worktree,project_id,thread_id,last_turn FROM tasks WHERE repo=? AND task=?').get(worktree,'P0');
  assert.deepEqual(Object.values(saved),row,'已有不同绑定，未覆盖');
} finally { db.close(); }

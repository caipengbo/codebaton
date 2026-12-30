import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildCodexEnv, CodexAppServerClient } from '../dist/codex/app-server-client.js';
import { computeRevision, inspectWorkspace } from '../dist/git.js';
import { readTasksReadOnly, TaskStore } from '../dist/store.js';

function initGitRepo(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-git-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  return dir;
}

test('TaskStore enforces schema, worktree lock, expectedSeq, idempotency and stale-seq protection', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-store-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'sub', 'bridge.sqlite');
  const store = TaskStore.open(dbPath);
  try {
    const t1 = store.createTask({
      repo: '/repo/a',
      task: 'CTS-001',
      title: 'Fix alert',
      worktree: '/repo/a',
      branch: 'main',
      base_sha: 'abc123',
    });
    assert.equal(t1.seq, 0);
    assert.equal(t1.state, 'ready');
    assert.equal(t1.gemini_id, null);
    assert.equal(t1.thread_id, null);

    // Same worktree allows multiple active tasks with distinct task IDs, while duplicate (repo, task) is rejected.
    const t2 = store.createTask({
      repo: '/repo/a',
      task: 'CTS-002',
      title: 'Other task in same workspace',
      worktree: '/repo/a',
      branch: 'main',
      base_sha: 'abc123',
    });
    assert.equal(t2.task, 'CTS-002');
    assert.equal(store.listActiveTasksByWorktree('/repo/a').length, 2);
    assert.throws(() => store.createTask({
      repo: '/repo/a',
      task: 'CTS-001',
      title: 'Duplicate task ID',
      worktree: '/repo/a',
      branch: 'main',
      base_sha: 'abc123',
    }), /任务 CTS-001 已存在/);

    // Reserve run & verify idempotent replay.
    const r1 = store.reserveRun({
      repo: '/repo/a',
      task: 'CTS-001',
      expectedSeq: 0,
      requestId: 'req-1',
      actor: 'codex',
      action: 'implement',
      writer: 'codex',
      nextState: 'running',
    });
    assert.equal(r1.duplicate, false);
    assert.equal(r1.seq, 1);
    assert.equal(r1.task.state, 'running');
    assert.equal(r1.task.writer, 'codex');

    const dup = store.reserveRun({
      repo: '/repo/a',
      task: 'CTS-001',
      expectedSeq: 99,
      requestId: 'req-1',
      actor: 'codex',
      action: 'implement',
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.seq, 1);

    // Mismatched duplicate requestId rejected.
    assert.throws(() => store.reserveRun({
      repo: '/repo/a',
      task: 'CTS-001',
      expectedSeq: 1,
      requestId: 'req-1',
      actor: 'codex',
      action: 'analyze',
    }), /不匹配/);

    // Stale expectedSeq rejected.
    assert.throws(() => store.reserveRun({
      repo: '/repo/a',
      task: 'CTS-001',
      expectedSeq: 0,
      requestId: 'req-2',
      actor: 'gemini',
      action: 'takeover',
    }), /序号已变化/);

    // Concurrent write while running rejected.
    assert.throws(() => store.reserveRun({
      repo: '/repo/a',
      task: 'CTS-001',
      expectedSeq: 1,
      requestId: 'req-2',
      actor: 'gemini',
      action: 'takeover',
    }), /正在执行中/);

    // Pause while running bumps seq to 2.
    const paused = store.reserveRun({
      repo: '/repo/a',
      task: 'CTS-001',
      expectedSeq: 1,
      requestId: 'req-pause',
      actor: 'gemini',
      action: 'pause',
      writer: null,
      nextState: 'paused',
      allowWhileRunning: true,
    });
    assert.equal(paused.seq, 2);
    store.finishRun({ repo: '/repo/a', task: 'CTS-001', seq: 2, status: 'completed', summary: 'paused' });

    // Late completion from seq=1 must NOT overwrite seq=2 task state!
    const late = store.finishRun({
      repo: '/repo/a',
      task: 'CTS-001',
      seq: 1,
      status: 'completed',
      turnId: randomUUID(),
      summary: 'late result',
      taskPatch: { state: 'review', writer: 'codex' },
    });
    assert.equal(late.appliedToTask, false);
    assert.equal(late.task.seq, 2);
    assert.equal(late.task.state, 'paused');
    assert.equal(late.task.writer, null);
    assert.equal(late.run.status, 'completed');

    // Close task and verify worktree is released for a new task.
    const closed = store.updateTaskWithSeq('/repo/a', 'CTS-001', 2, { state: 'closed', writer: null });
    assert.equal(closed.seq, 3);
    assert.equal(closed.state, 'closed');

    const t3 = store.createTask({
      repo: '/repo/a',
      task: 'CTS-003',
      title: 'Next task',
      worktree: '/repo/a',
      branch: 'main',
      base_sha: 'abc123',
      project_id: randomUUID(),
    });
    assert.equal(store.findProjectIdForRepo('/repo/a'), t3.project_id);
    assert.equal(store.listRuns('/repo/a', 'CTS-001').length, 2);
  } finally {
    store.close();
  }
});

test('TaskStore migrates legacy P0 and v1.0 NOT NULL schemas cleanly without data loss', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-mig-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'bridge.sqlite');
  const projectId = randomUUID();
  const threadId = randomUUID();
  const turnId = randomUUID();

  // Create legacy P0 7-column DB.
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE tasks(
    repo TEXT NOT NULL, task TEXT NOT NULL, worktree TEXT NOT NULL,
    project_id TEXT NOT NULL, thread_id TEXT UNIQUE, gemini_id TEXT UNIQUE,
    last_turn TEXT, PRIMARY KEY(repo,task)
  )`);
  legacy.prepare('INSERT INTO tasks(repo,task,worktree,project_id,thread_id,last_turn) VALUES(?,?,?,?,?,?)')
    .run('/work/p0', 'P0', '/work/p0', projectId, threadId, turnId);
  legacy.close();

  // Read-only lookup works BEFORE migration and leaves DB bytes identical.
  const rawBefore = readFileSync(dbPath);
  const ro = readTasksReadOnly(dbPath, 'P0', new Set(['/work/p0']));
  assert.equal(ro.length, 1);
  assert.equal(ro[0].thread_id, threadId);
  assert.deepEqual(readFileSync(dbPath), rawBefore);

  // Opening TaskStore migrates to v1.1 and preserves the P0 row.
  const store = TaskStore.open(dbPath);
  try {
    const migrated = store.getTask('/work/p0', 'P0');
    assert.ok(migrated);
    assert.equal(migrated.project_id, projectId);
    assert.equal(migrated.thread_id, threadId);
    assert.equal(migrated.last_turn, turnId);
    assert.equal(migrated.state, 'ready');
    assert.equal(migrated.review_kind, 'pending');

    // Now supports nullable gemini_id and project_id for v1.1 single-agent tasks.
    const single = store.createTask({
      repo: '/work/single',
      task: 'S-1',
      title: 'Codex only',
      worktree: '/work/single',
      branch: 'main',
      base_sha: '',
      writer: 'codex',
    });
    assert.equal(single.gemini_id, null);
    assert.equal(single.project_id, null);
  } finally {
    store.close();
  }

  // Legacy v1.1 DB with one_active_task_per_worktree / one_active_task_per_gemini drops both indexes non-destructively!
  const v11Path = join(dir, 'v11-legacy-idx.sqlite');
  const raw = new DatabaseSync(v11Path);
  raw.exec(`
    CREATE TABLE tasks (
      repo TEXT NOT NULL, task TEXT NOT NULL, title TEXT NOT NULL,
      gemini_id TEXT, thread_id TEXT UNIQUE, project_id TEXT,
      worktree TEXT NOT NULL, branch TEXT NOT NULL, base_sha TEXT NOT NULL,
      state TEXT NOT NULL, writer TEXT, seq INTEGER NOT NULL DEFAULT 0, fixes INTEGER NOT NULL DEFAULT 0,
      last_turn TEXT, revision TEXT, review_kind TEXT NOT NULL DEFAULT 'pending', brief TEXT, evidence TEXT, sandbox_config TEXT,
      PRIMARY KEY (repo, task)
    );
    CREATE UNIQUE INDEX one_active_task_per_worktree ON tasks(worktree) WHERE state <> 'closed';
    CREATE UNIQUE INDEX one_active_task_per_gemini ON tasks(gemini_id) WHERE gemini_id IS NOT NULL AND state <> 'closed';
  `);
  raw.prepare("INSERT INTO tasks (repo,task,title,gemini_id,worktree,branch,base_sha,state) VALUES ('/ws','W1','Work 1','conv-1','/ws','main','sha1','passed')").run();
  raw.close();

  const migratedV11 = TaskStore.open(v11Path);
  try {
    const w2 = migratedV11.createTask({
      repo: '/ws', task: 'W2', title: 'Work 2 in same workspace', gemini_id: 'conv-1', worktree: '/ws', branch: 'main', base_sha: 'sha1',
    });
    assert.equal(w2.task, 'W2');
    assert.equal(migratedV11.listActiveTasksByWorktree('/ws').length, 2);
    assert.equal(migratedV11.listActiveTasksByGeminiId('conv-1').length, 2);
  } finally {
    migratedV11.close();
  }
});

test('git inspectWorkspace & computeRevision track worktrees, unborn branches, staged and untracked changes', (t) => {
  const nonGit = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-nongit-')));
  t.after(() => rmSync(nonGit, { recursive: true, force: true }));
  assert.equal(inspectWorkspace(nonGit).isGit, false);
  assert.equal(computeRevision(nonGit, '').ok, false);

  const repo = initGitRepo(t);
  // Unborn branch (0 commits).
  const unbornInfo = inspectWorkspace(repo);
  assert.equal(unbornInfo.isGit, true);
  assert.equal(unbornInfo.branch, 'main');
  assert.equal(unbornInfo.headSha, '');
  writeFileSync(join(repo, 'a.txt'), 'v1\n');
  const revUnborn1 = computeRevision(repo, '');
  assert.equal(revUnborn1.ok, true);

  // Untracked edit changes revision.
  writeFileSync(join(repo, 'a.txt'), 'v2\n');
  const revUnborn2 = computeRevision(repo, '');
  assert.equal(revUnborn2.ok, true);
  assert.notEqual(revUnborn1.revision, revUnborn2.revision);

  // Plugin private files are ignored by revision.
  mkdirSync(join(repo, '.agents', 'plugins', 'codebaton'), { recursive: true });
  writeFileSync(join(repo, '.agents', 'plugins', 'codebaton', 'plugin.json'), '{}');
  const revWithPlugin = computeRevision(repo, '');
  assert.equal(revWithPlugin.ok, true);
  assert.equal(revWithPlugin.revision, revUnborn2.revision);

  // Commit baseline.
  execFileSync('git', ['add', 'a.txt'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  const base = inspectWorkspace(repo);
  assert.match(base.headSha, /^[0-9a-f]{40}$/);
  assert.equal(base.isClean, true);

  const rClean = computeRevision(repo, base.headSha);
  assert.equal(rClean.ok, true);

  // Tracked modification changes revision, staging changes revision again.
  writeFileSync(join(repo, 'a.txt'), 'v3\n');
  const rDirty = computeRevision(repo, base.headSha);
  assert.notEqual(rDirty.revision, rClean.revision);
  execFileSync('git', ['add', 'a.txt'], { cwd: repo });
  const rStaged = computeRevision(repo, base.headSha);
  assert.notEqual(rStaged.revision, rDirty.revision);

  // Untracked symlink hashed safely.
  symlinkSync('a.txt', join(repo, 'link.txt'));
  const rLink = computeRevision(repo, base.headSha);
  assert.equal(rLink.ok, true);
  assert.notEqual(rLink.revision, rStaged.revision);

  // Linked worktree resolves to the same canonical repo root.
  const wtParent = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-wt-')));
  t.after(() => rmSync(wtParent, { recursive: true, force: true }));
  const wtDir = join(wtParent, 'feature');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat-1', wtDir], { cwd: repo });
  const wtInfo = inspectWorkspace(wtDir);
  assert.equal(wtInfo.repo, repo);
  assert.equal(wtInfo.worktree, realpathSync(wtDir));
  assert.equal(wtInfo.branch, 'feat-1');
});

test('buildCodexEnv preserves dev toolchain vars, strips secrets, captures stderr tail, and git handles deleted extraPath & oversized untracked files', async (t) => {
  const clean = buildCodexEnv({
    PATH: '/usr/bin',
    HOME: '/Users/test',
    LC_ALL: 'en_US.UTF-8',
    CODEX_HOME: '/Users/test/.codex',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    GOPROXY: 'https://goproxy.cn,direct',
    GOPATH: '/Users/test/go',
    CARGO_HOME: '/Users/test/.cargo',
    VIRTUAL_ENV: '/Users/test/.venv',
    JAVA_HOME: '/Library/Java/Home',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387',
    CODEX_SESSION_ID: 'sess-1',
    CODEX_THREAD_ID: 'th-1',
    CODEX_TOOL_CALL_ID: 'tc-1',
    OPENAI_API_KEY: 'sk-secret',
    GITHUB_TOKEN: 'ghp-secret',
  });
  assert.equal(clean.PATH, '/usr/bin');
  assert.equal(clean.LC_ALL, 'en_US.UTF-8');
  assert.equal(clean.CODEX_HOME, '/Users/test/.codex');
  assert.equal(clean.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(clean.GOPROXY, 'https://goproxy.cn,direct');
  assert.equal(clean.GOPATH, '/Users/test/go');
  assert.equal(clean.CARGO_HOME, '/Users/test/.cargo');
  assert.equal(clean.VIRTUAL_ENV, '/Users/test/.venv');
  assert.equal(clean.JAVA_HOME, '/Library/Java/Home');
  assert.equal(clean.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(clean.ANTIGRAVITY_LS_ADDRESS, undefined);
  assert.equal(clean.CODEX_SESSION_ID, undefined);
  assert.equal(clean.CODEX_THREAD_ID, undefined);
  assert.equal(clean.CODEX_TOOL_CALL_ID, undefined);
  assert.equal(clean.OPENAI_API_KEY, undefined);
  assert.equal(clean.GITHUB_TOKEN, undefined);

  // Spawn ENOENT fails cleanly.
  const client = new CodexAppServerClient({
    codexBin: '/nonexistent/codex-binary-for-test',
    clientName: 'codebaton',
    clientTitle: 'CodeBaton',
    clientVersion: '0.1.0',
    idleTtlMs: 1000,
    rpcTimeoutMs: 2000,
  });
  await assert.rejects(client.threadRead({ threadId: randomUUID() }), /failed to start|exited unexpectedly/);
  await client.close();

  // Exit error includes stderr diagnostic tail (P2-2).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-stderr-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeBin = join(dir, 'fail-codex.sh');
  writeFileSync(fakeBin, '#!/bin/sh\necho "AUTH_ERR_DIAG_42" >&2\nexit 1\n', { mode: 0o755 });
  const failClient = new CodexAppServerClient({
    codexBin: fakeBin,
    clientName: 'codebaton',
    clientTitle: 'CodeBaton',
    clientVersion: '0.1.0',
    idleTtlMs: 1000,
    rpcTimeoutMs: 2000,
  });
  await assert.rejects(failClient.threadRead({ threadId: randomUUID() }), /AUTH_ERR_DIAG_42/);
  await failClient.close();

  // P1-6: computeRevision handles deleted extraPath cleanly, skips build dirs (dist/target/.venv), and rejects >16MB untracked files without OOM.
  const repo = initGitRepo(t);
  writeFileSync(join(repo, 'base.txt'), 'ok\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  const baseSha = inspectWorkspace(repo).headSha;

  const extraDir = join(dir, 'extra-artifacts');
  mkdirSync(join(extraDir, 'dist'), { recursive: true });
  mkdirSync(join(extraDir, 'target'), { recursive: true });
  writeFileSync(join(extraDir, 'report.md'), 'v1\n');
  writeFileSync(join(extraDir, 'dist', 'bundle.bin'), 'ignored-build-output\n');
  const revWithExtra = computeRevision(repo, baseSha, [extraDir]);
  assert.equal(revWithExtra.ok, true);
  // Modifying skipped build dir does NOT disturb revision!
  writeFileSync(join(extraDir, 'dist', 'bundle.bin'), 'changed-build-output\n');
  assert.equal(computeRevision(repo, baseSha, [extraDir]).revision, revWithExtra.revision);
  // Deleting extraDir does NOT throw ENOENT; instead produces a distinct deterministic missing-path revision!
  rmSync(extraDir, { recursive: true, force: true });
  const revMissing = computeRevision(repo, baseSha, [extraDir]);
  assert.equal(revMissing.ok, true);
  assert.notEqual(revMissing.revision, revWithExtra.revision);

  // Single untracked file >16MB returns clear actionable error instead of OOM.
  const hugeFile = join(repo, 'huge.bin');
  writeFileSync(hugeFile, Buffer.alloc(17 * 1024 * 1024, 0));
  const revHuge = computeRevision(repo, baseSha);
  assert.equal(revHuge.ok, false);
  assert.match(revHuge.reason, /\.gitignore/);
});

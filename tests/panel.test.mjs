import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectWorkspaceDiffSummary, inspectWorkspace, readFullFileDiff } from '../dist/git.js';
import { computePayloadFingerprint, describeBatonRun, formatRunTimestamp, normalizeEpochMs, renderSafeMarkdown, splitDisplayPath } from '../dist/panel-format.js';
import { CodeBatonService } from '../dist/service.js';
import { summarizeTurnForPanel } from '../dist/status.js';
import { listAllTasksReadOnly, listRunsReadOnly, readLatestRunReadOnly, TaskStore } from '../dist/store.js';

const root = join(import.meta.dirname, '..');

function initRepo(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-panel-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'calc.ts'), 'export const add = (a: number, b: number) => a - b;\n');
  writeFileSync(join(dir, 'old.txt'), 'remove me\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function createPanelMockCodex() {
  const threads = new Map();
  const turns = new Map();
  const notifHandlers = new Set();
  const calls = [];
  const behavior = {
    completeTurn: false,
    threadReadError: null,
  };

  function makeClient() {
    return {
      onNotification(h) { notifHandlers.add(h); return () => notifHandlers.delete(h); },
      onServerRequest() { return () => {}; },
      respondToServerRequest() {},
      respondErrorToServerRequest() {},
      markTurnActive() {},
      getServerInfo() { return { codexBin: 'mock', running: true }; },
      async close() {},
      async accountRead() { return { account: { id: 'u1' } }; },
      async projectList() { return { data: [] }; },
      async projectRead() { throw Error('not found'); },
      async projectCreate() { throw Error('unused'); },
      async threadStart(params) {
        calls.push({ method: 'thread/start', params });
        const thread = { id: randomUUID(), cwd: params.cwd, projectId: null, reasoningEffort: 'high', ephemeral: false };
        threads.set(thread.id, thread);
        turns.set(thread.id, []);
        return { thread, reasoningEffort: 'high' };
      },
      async threadResume(params) {
        calls.push({ method: 'thread/resume', params });
        const thread = threads.get(params.threadId);
        if (!thread) throw Error('thread not found');
        return { thread, reasoningEffort: thread.reasoningEffort ?? null };
      },
      async threadRead({ threadId }) {
        calls.push({ method: 'thread/read', threadId });
        if (behavior.threadReadError) throw Error(behavior.threadReadError);
        const thread = threads.get(threadId);
        if (!thread) throw Error('thread not found');
        return { thread };
      },
      async threadTurnsList({ threadId, sortDirection, limit }) {
        calls.push({ method: 'thread/turns/list', threadId });
        const list = [...(turns.get(threadId) ?? [])];
        if (sortDirection === 'desc') list.reverse();
        return { data: limit ? list.slice(0, limit) : list };
      },
      async threadItemsList() { return { data: [] }; },
      async threadList() { return { data: [...threads.values()] }; },
      async threadSetName() { return {}; },
      async threadMetadataUpdate() { return {}; },
      async threadUnsubscribe() { return { status: 'ok' }; },
      async threadArchive(params) { calls.push({ method: 'thread/archive', params }); return {}; },
      async threadUnarchive(params) { calls.push({ method: 'thread/unarchive', params }); return {}; },
      async turnSteer(params) {
        calls.push({ method: 'turn/steer', params });
        return { turnId: params.expectedTurnId };
      },
      async turnStart(params) {
        calls.push({ method: 'turn/start', params });
        const turnId = randomUUID();
        const turnObj = {
          id: turnId,
          status: behavior.completeTurn ? 'completed' : 'inProgress',
          durationMs: 1450,
          items: [
            { type: 'userMessage', id: 'u1', text: params.input?.[0]?.text ?? '' },
            { type: 'reasoning', id: 'r1', summary: ['Checked add() sign bug'] },
            {
              type: 'commandExecution',
              id: 'c1',
              command: 'npm test',
              cwd: params.cwd,
              status: 'failed',
              exitCode: 1,
              durationMs: 420,
              aggregatedOutput: 'AssertionError: expected 5 got -1\n',
            },
            {
              type: 'fileChange',
              id: 'f1',
              changes: [{ path: 'calc.ts', kind: 'modify', diff: '@@ -1 +1 @@\n-a - b\n+a + b' }],
            },
            { type: 'mcpToolCall', id: 't1', server: 'docs', tool: 'lookup', status: 'completed' },
            { type: 'agentMessage', id: 'a1', text: 'Fixed add() operator and verified tests.' },
          ],
        };
        turns.get(params.threadId).push(turnObj);
        if (behavior.completeTurn) {
          setTimeout(() => {
            for (const h of notifHandlers) h('turn/completed', { threadId: params.threadId, turn: turnObj });
          }, 10);
        }
        return { turn: turnObj };
      },
      async turnInterrupt({ threadId, turnId }) {
        calls.push({ method: 'turn/interrupt', threadId, turnId });
        const list = turns.get(threadId) ?? [];
        const t = list.find((x) => x.id === turnId) ?? list.at(-1);
        if (t) t.status = 'interrupted';
        return {};
      },
    };
  }

  return {
    threads,
    turns,
    calls,
    behavior,
    makeClient,
    emit(method, params) {
      for (const h of notifHandlers) h(method, params);
    },
  };
}

test('store read-only list helpers and git collectWorkspaceDiffSummary handle tracked, untracked, binary, extra repos, and non-git cleanly', (t) => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-diff-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const nonexistentDb = join(scratch, 'missing.sqlite');
  assert.deepEqual(listAllTasksReadOnly(nonexistentDb), []);
  assert.deepEqual(listRunsReadOnly(nonexistentDb, '/r', 'T'), []);
  assert.equal(existsSync(nonexistentDb), false);

  const nonGit = join(scratch, 'plain');
  mkdirSync(nonGit);
  const nonGitDiff = collectWorkspaceDiffSummary(nonGit, '');
  assert.equal(nonGitDiff.isGit, false);
  assert.deepEqual(nonGitDiff.files, []);

  const missingDiff = collectWorkspaceDiffSummary(join(scratch, 'nope'), '');
  assert.equal(missingDiff.isGit, false);
  assert.match(missingDiff.diffError, /不存在/);

  const repo = initRepo(t);
  const sibling = initRepo(t);
  const baseSha = inspectWorkspace(repo).headSha;
  writeFileSync(join(repo, 'calc.ts'), 'export const add = (a: number, b: number) => a + b;\nexport const mul = (a: number, b: number) => a * b;\n');
  rmSync(join(repo, 'old.txt'));
  writeFileSync(join(repo, 'new-file.ts'), 'export const ok = true;\n');
  writeFileSync(join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 4]));
  writeFileSync(join(repo, 'bridge.sqlite'), 'ignored private state');
  writeFileSync(join(sibling, 'calc.ts'), 'export const add = (a: number, b: number) => a + b;\n');

  const diff = collectWorkspaceDiffSummary(repo, baseSha, [sibling]);
  assert.equal(diff.isGit, true);
  assert.equal(diff.branch, 'main');
  const byPath = new Map(diff.files.map((f) => [f.path, f]));
  assert.equal(byPath.has('bridge.sqlite'), false);
  assert.equal(byPath.get('calc.ts')?.status, 'M');
  assert.equal(byPath.get('calc.ts')?.added, 2);
  assert.equal(byPath.get('calc.ts')?.deleted, 1);
  assert.equal(byPath.get('calc.ts')?.absPath, join(repo, 'calc.ts'));
  assert.match(byPath.get('calc.ts')?.diffPreview ?? '', /\+export const add/);
  assert.equal(byPath.get('old.txt')?.status, 'D');
  assert.equal(byPath.get('new-file.ts')?.status, 'U');
  assert.equal(byPath.get('new-file.ts')?.added, 1);
  assert.match(byPath.get('new-file.ts')?.diffPreview ?? '', /\+export const ok = true;/);
  assert.equal(byPath.get('bin.dat')?.status, 'U');
  assert.equal(byPath.get('bin.dat')?.added, null);
  const siblingEntry = diff.files.find((f) => f.extraRoot && f.path.endsWith('calc.ts'));
  assert(siblingEntry, 'sibling repo diff entry included');
  assert.equal(siblingEntry.absPath, join(sibling, 'calc.ts'));
  assert(diff.totalAdded >= 4);
  assert(diff.totalDeleted >= 3);
});

test('panel live telemetry captures plan/tokens/reasoning/command/diff without thread/resume, retains after completion, and supports safe app pause', async (t) => {
  const repo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-panel-svc-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const mock = createPanelMockCodex();
  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  const svc = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  t.after(() => svc.shutdown());

  // Empty DB returns clean empty state without creating DB.
  const empty = await svc.getPanelDetail({}, ctx);
  assert.equal(empty.empty, true);
  assert.equal(existsSync(dbPath), false);

  // Start a running Codex turn (waitSeconds=0) and stream v2 notifications.
  const started = await svc.taskRun({ task: 'PNL-1', title: 'Right Pane Live', action: 'implement', goal: 'fix calc', waitSeconds: 0 }, ctx);
  assert.equal(started.status, 'running');
  const tid = started.threadId;

  mock.emit('turn/plan/updated', {
    threadId: tid,
    turnId: started.turnId,
    explanation: 'Fix add bug and run unit tests',
    plan: [
      { step: 'Inspect calc.ts', status: 'completed' },
      { step: 'Patch operator and run npm test', status: 'in_progress' },
    ],
  });
  mock.emit('thread/tokenUsage/updated', {
    threadId: tid,
    turnId: started.turnId,
    tokenUsage: {
      modelContextWindow: 200000,
      last: { inputTokens: 12000, cachedInputTokens: 4000, outputTokens: 800, reasoningOutputTokens: 300, totalTokens: 12800 },
      total: { inputTokens: 40000, cachedInputTokens: 18000, outputTokens: 2000, reasoningOutputTokens: 900, totalTokens: 42000 },
    },
  });
  mock.emit('thread/tokenUsage/updated', {
    threadId: tid,
    turnId: started.turnId,
    tokenUsage: {
      modelContextWindow: 200000,
      last: { inputTokens: 7500, cachedInputTokens: 3000, outputTokens: 700, reasoningOutputTokens: 200, totalTokens: 8200 },
      total: { inputTokens: 47500, cachedInputTokens: 21000, outputTokens: 2700, reasoningOutputTokens: 1100, totalTokens: 50200 },
    },
  });
  mock.emit('item/reasoning/summaryTextDelta', { threadId: tid, turnId: started.turnId, itemId: 'r1', delta: 'Found subtraction instead of addition.' });
  mock.emit('item/started', { threadId: tid, turnId: started.turnId, item: { type: 'commandExecution', id: 'c1', command: 'npm test' } });
  mock.emit('item/commandExecution/outputDelta', { threadId: tid, turnId: started.turnId, itemId: 'c1', delta: 'FAIL calc.test.ts\n' });
  mock.emit('item/mcpToolCall/progress', { threadId: tid, turnId: started.turnId, itemId: 't1', message: 'Fetching test fixtures' });
  mock.emit('turn/diff/updated', { threadId: tid, turnId: started.turnId, diff: 'diff --git a/calc.ts b/calc.ts\n-a - b\n+a + b\n' });
  mock.emit('item/agentMessage/delta', { threadId: tid, turnId: started.turnId, itemId: 'a1', delta: 'Applying fix now...' });

  const resumeCountBefore = mock.calls.filter((c) => c.method === 'thread/resume').length;
  const liveDetail = await svc.getPanelDetail({ task: 'PNL-1' }, ctx);
  const resumeCountAfter = mock.calls.filter((c) => c.method === 'thread/resume').length;
  assert.equal(resumeCountAfter, resumeCountBefore, 'panel read must NEVER call thread/resume');

  assert.equal(liveDetail.empty, false);
  assert.equal(liveDetail.selected.isLiveHosted, true);
  assert.equal(liveDetail.selected.threadEffort, 'high');
  assert.equal(liveDetail.selected.plan?.steps.length, 2);
  assert.equal(liveDetail.selected.tokenUsage?.turn?.totalTokens, 21000, 'exact multi-step turn delta (12800 + 8200)');
  assert.equal(liveDetail.selected.tokenUsage?.total?.totalTokens, 50200);
  assert.equal(liveDetail.selected.batonRuns[0]?.tokenUsage?.turn?.totalTokens, 21000);
  assert.equal(liveDetail.selected.live?.currentCommand, 'npm test');
  assert.match(liveDetail.selected.live?.commandOutputTail ?? '', /FAIL calc\.test\.ts/);
  assert.match(liveDetail.selected.live?.reasoningTail ?? '', /Found subtraction/);
  assert.match(liveDetail.selected.live?.agentTextTail ?? '', /Applying fix now/);
  assert.match(liveDetail.selected.live?.liveDiff ?? '', /\+a \+ b/);
  assert(liveDetail.selected.live?.events.some((e) => e.text.includes('Fetching test fixtures')));

  // Complete the turn and verify plan + tokenUsage are retained after turn settles!
  writeFileSync(join(repo, 'calc.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  const activeTurn = mock.turns.get(tid).at(-1);
  activeTurn.status = 'completed';
  mock.emit('turn/completed', { threadId: tid, turn: activeTurn });
  await svc.taskStatus({ task: 'PNL-1', waitSeconds: 1 }, ctx);

  const afterDetail = await svc.getPanelDetail({ task: 'PNL-1' }, ctx);
  assert.equal(afterDetail.selected.state, 'review');
  assert.equal(afterDetail.selected.isLiveHosted, false);
  assert.equal(afterDetail.selected.live, null);
  assert.equal(afterDetail.selected.plan?.steps.length, 2, 'plan retained after completion');
  assert.equal(afterDetail.selected.tokenUsage?.turn?.totalTokens, 21000, 'per-turn token usage retained');
  assert.equal(afterDetail.selected.tokenUsage?.total?.totalTokens, 50200, 'thread total retained');
  assert.equal(afterDetail.selected.turns.length, 1);
  assert.equal(afterDetail.selected.turns[0].tokenUsage?.turn?.totalTokens, 21000, 'turn card exposes persisted tokenUsage');
  assert.equal(afterDetail.selected.batonRuns[0].tokenUsage?.turn?.totalTokens, 21000, 'timeline run exposes persisted tokenUsage');

  // Verify tokenUsage persists across a fresh CodeBatonService instance (MCP restart)!
  const restartedSvc = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  const persistedDetail = await restartedSvc.getPanelDetail({ task: 'PNL-1' }, ctx);
  assert.equal(persistedDetail.selected.tokenUsage?.turn?.totalTokens, 21000);
  assert.equal(persistedDetail.selected.turns[0].tokenUsage?.turn?.totalTokens, 21000);
  assert.equal(persistedDetail.selected.batonRuns[0].tokenUsage?.turn?.totalTokens, 21000);
  assert.equal(afterDetail.selected.turns[0].failedCommandCount, 1);
  assert.equal(afterDetail.selected.turns[0].toolCalls[0].name, 'docs/lookup');
  assert.equal(afterDetail.selected.workspaceDiff?.files[0]?.path, 'calc.ts');
  assert(afterDetail.selected.batonRuns.length >= 1);
  assert(typeof afterDetail.selected.batonRuns[0].startedAt === 'string', 'new run records startedAt');
  assert(typeof afterDetail.selected.batonRuns[0].finishedAt === 'string', 'completed run records finishedAt');
  assert(typeof afterDetail.selected.batonRuns[0].durationMs === 'number', 'completed run computes durationMs');

  // Graceful degradation when Codex read throws: local DB + git diff still returned!
  mock.behavior.threadReadError = 'codex offline';
  const degraded = await svc.getPanelDetail({ task: 'PNL-1' }, ctx);
  assert.equal(degraded.selected.codexReadError, 'codex offline');
  assert.equal(degraded.selected.workspaceDiff?.files[0]?.path, 'calc.ts');
  mock.behavior.threadReadError = null;

  // Start another live turn and pause it via app-only pausePanelTask!
  const resumed = await svc.taskRun({ task: 'PNL-1', action: 'resume', expectedSeq: afterDetail.selected.seq, waitSeconds: 0, goal: 'keep running' }, ctx);
  assert.equal(resumed.status, 'running');
  await assert.rejects(
    svc.pausePanelTask({ repo: afterDetail.selected.repo, task: 'PNL-1', expectedSeq: resumed.seq - 1 }),
    /序号已变化/,
  );
  const paused = await svc.pausePanelTask({
    repo: afterDetail.selected.repo,
    task: 'PNL-1',
    expectedSeq: resumed.seq,
    reason: '面板点击暂停',
  });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.state, 'paused');

  // Closed task rejects app-only pause too!
  const closed = await svc.taskReview({ task: 'PNL-1', expectedSeq: paused.seq, verdict: 'close' }, ctx);
  assert.equal(closed.state, 'closed');
  await assert.rejects(
    svc.pausePanelTask({ repo: afterDetail.selected.repo, task: 'PNL-1', expectedSeq: closed.seq }),
    /已关闭/,
  );

  // Direct summarizeTurnForPanel sanity check on empty turn.
  const emptySum = summarizeTurnForPanel({ id: 't-empty', status: 'completed', items: [] });
  assert.equal(emptySum.failedCommandCount, 0);
  assert.equal(emptySum.agentSummary, '');
});

test('MCP stdio open_codex_panel and app-only tools work end-to-end on seeded tasks', async (t) => {
  const repo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-panel-mcp-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const ws = inspectWorkspace(repo);
  const convId = randomUUID();

  const store = TaskStore.open(dbPath);
  store.createTask({
    repo: ws.repo,
    task: 'UI-1',
    title: 'Single-agent Task For Panel',
    gemini_id: convId,
    worktree: ws.worktree,
    branch: ws.branch,
    base_sha: ws.headSha,
    state: 'ready',
    writer: 'gemini',
  });
  store.close();

  writeFileSync(join(repo, 'calc.ts'), 'export const add = (a: number, b: number) => a + b;\n');

  const rpc = JSON.parse(readFileSync(join(root, 'mcp_config.json'), 'utf8')).mcpServers.rpc;
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'codebaton-panel-test', version: '0.2.0' });
  try {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: rpc.args.map((x) => x.replace('${PLUGIN_ROOT}', root)),
      env: { ...rpc.env, PLUGIN_DATA: dataDir },
    });
    await client.connect(transport);

    // 1. Entrypoint "+" menu call with empty {} works cleanly without bridgeContext.
    const opened = await client.callTool({ name: 'open_codex_panel', arguments: {} });
    assert.equal(opened.structuredContent?.empty, false);
    assert.equal(opened.structuredContent?.selected?.task, 'UI-1');
    assert.equal(opened.structuredContent?.selected?.workspaceDiff?.files?.[0]?.path, 'calc.ts');
    assert.match(opened.content[0].text, /task=UI-1/);

    // 2. App-only task list & detail calls work cleanly.
    const listRes = await client.callTool({ name: 'app_panel_tasks', arguments: {} });
    assert.equal(listRes.structuredContent?.tasks?.length, 1);

    const detailRes = await client.callTool({
      name: 'app_panel_detail',
      arguments: { repo: ws.repo, task: 'UI-1', turns: 4 },
    });
    assert.equal(detailRes.structuredContent?.selected?.task, 'UI-1');

    // 3. App-only pause works cleanly with expectedSeq.
    const pauseRes = await client.callTool({
      name: 'app_pause_task',
      arguments: { repo: ws.repo, task: 'UI-1', expectedSeq: 0, reason: 'panel smoke pause' },
    });
    assert.equal(pauseRes.structuredContent?.status, 'paused');
    assert.equal(pauseRes.structuredContent?.seq, 1);
  } finally {
    await client.close();
  }
});

test('panel-format Markdown renderer is strictly XSS-safe, splits narrow paths cleanly, and fingerprints without volatile timer churn', () => {
  // 1. Markdown structure + inline code protection + XSS neutralization.
  const md = [
    '### 修复摘要 <script>alert(1)</script>',
    '',
    '已完成 **R-1 游标** 与 *边界* 修复，保留 `**raw** <img src=x onerror=alert(1)>` 原样。',
    '- 第一项 <svg onload=alert(1)>',
    '- 第二项',
    '',
    '1. 复跑单测',
    '2. 核对 diff',
    '',
    '```go',
    'if a < b && b > 0 { println("ok") }',
    '```',
  ].join('\n');
  const html = renderSafeMarkdown(md);
  assert.match(html, /<div class="md-h md-h3">修复摘要 &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/div>/);
  assert.match(html, /<strong>R-1 游标<\/strong>/);
  assert.match(html, /<em>边界<\/em>/);
  assert.match(html, /<code class="md-code">\*\*raw\*\* &lt;img src=x onerror=alert\(1\)&gt;<\/code>/);
  assert.match(html, /<ul class="md-list"><li>第一项 &lt;svg onload=alert\(1\)&gt;<\/li><li>第二项<\/li><\/ul>/);
  assert.match(html, /<ol class="md-list md-list-ol"><li>复跑单测<\/li><li>核对 diff<\/li><\/ol>/);
  assert.match(html, /<span class="md-pre-lang">go<\/span><pre class="md-pre"><code>if a &lt; b &amp;&amp; b &gt; 0/);
  assert.equal(/<script|<img|<svg/i.test(html), false, 'no unescaped HTML tags allowed');
  assert.equal(renderSafeMarkdown('   '), '');

  // 1b. GFM Markdown tables, safe links, blockquotes, horizontal rules, strikethrough, and XSS hardening.
  const richMd = [
    '## 验证结果',
    '',
    '| 检查项 | 覆盖率 | 结果 |',
    '|---|---:|:---:|',
    '| `gofmt -l *.go` | 100% | ✅ 通过 |',
    '| **增量覆盖率** | 94.70% | A \\| B <script>x</script> |',
    '',
    '> 引用提示 ~~旧结论~~',
    '',
    '---',
    '',
    '- [正式仓库 README](/Users/caipengbo/baidu/scs/scs-op-tools/sync-checker/README.md)',
    '- [带行号](file:///Users/caipengbo/test.go#L10-L20)',
    '- [外链](https://example.com/a?x=1&y=2)',
    '- [拦截脚本](javascript:alert(1))',
    '- [拦截数据](data:text/html,<script>alert(1)</script>)',
  ].join('\n');
  const richHtml = renderSafeMarkdown(richMd);
  assert.match(richHtml, /<div class="md-table-wrap"><table class="md-table"><thead><tr><th>检查项<\/th><th class="md-ta-right">覆盖率<\/th><th class="md-ta-center">结果<\/th><\/tr><\/thead><tbody>/);
  assert.match(richHtml, /<td><code class="md-code">gofmt -l \*\.go<\/code><\/td><td class="md-ta-right">100%<\/td><td class="md-ta-center">✅ 通过<\/td>/);
  assert.match(richHtml, /<td><strong>增量覆盖率<\/strong><\/td><td class="md-ta-right">94\.70%<\/td><td class="md-ta-center">A \| B &lt;script&gt;x&lt;\/script&gt;<\/td>/);
  assert.match(richHtml, /<blockquote class="md-quote">引用提示 <del>旧结论<\/del><\/blockquote>/);
  assert.match(richHtml, /<hr class="md-hr" \/>/);
  assert.match(richHtml, /data-open-md-file="\/Users\/caipengbo\/baidu\/scs\/scs-op-tools\/sync-checker\/README\.md"/);
  assert.match(richHtml, /data-open-md-file="file:\/\/\/Users\/caipengbo\/test\.go"/);
  assert.match(richHtml, /<a class="md-link" href="https:\/\/example\.com\/a\?x=1&amp;y=2" data-open-url="https:\/\/example\.com\/a\?x=1&amp;y=2"/);
  assert.equal(/javascript:|data:text\/html|<script/i.test(richHtml), false, 'unsafe link schemes neutralized');
  assert.match(richHtml, /<li>拦截脚本<\/li>/);
  assert.match(richHtml, /<li>拦截数据<\/li>/);

  // 2. Basename-prominent path splitting for narrow side panes.
  assert.deepEqual(splitDisplayPath('calc.ts'), { extraRoot: null, dir: '', name: 'calc.ts' });
  assert.deepEqual(splitDisplayPath('internal/diff/cross_region/comparator_test.go'), {
    extraRoot: null,
    dir: 'internal/diff/cross_region/',
    name: 'comparator_test.go',
  });
  assert.deepEqual(splitDisplayPath('[proxy] internal/router/slot_cache.go'), {
    extraRoot: 'proxy',
    dir: 'internal/router/',
    name: 'slot_cache.go',
  });

  // 3. Fingerprint ignores volatile timestamps/ticks but detects real content changes.
  const base = {
    generatedAt: '2026-12-27T01:00:00Z',
    selected: { state: 'running', live: { elapsedSeconds: 10.1, idleSeconds: 1.2, commandOutputTail: 'line 1' } },
  };
  const sameContent = {
    generatedAt: '2026-12-27T01:00:02Z',
    selected: { state: 'running', live: { elapsedSeconds: 12.1, idleSeconds: 3.2, commandOutputTail: 'line 1' } },
  };
  const newOutput = {
    generatedAt: '2026-12-27T01:00:04Z',
    selected: { state: 'running', live: { elapsedSeconds: 14.1, idleSeconds: 0.1, commandOutputTail: 'line 1\nline 2' } },
  };
  assert.equal(computePayloadFingerprint(base), computePayloadFingerprint(sameContent));
  assert.notEqual(computePayloadFingerprint(base), computePayloadFingerprint(newOutput));

  // 4. Human-readable Baton Timeline labels & timestamps.
  assert.equal(describeBatonRun({ actor: 'codex', action: 'bind', status: 'completed', summary: '绑定已有 Codex 线程进入待审状态' }).title, '绑定已有 Codex 会话进入待审');
  assert.equal(describeBatonRun({ actor: 'gemini', action: 'review', status: 'completed', summary: 'pass:independent:sha256:abc' }).title, 'Gemini 独立评审通过');
  assert.equal(describeBatonRun({ actor: 'gemini', action: 'review', status: 'completed', summary: 'pass:independent:sha256:abc' }).detail, null);
  assert.equal(describeBatonRun({ actor: 'gemini', action: 'review', status: 'completed', summary: 'close:done' }).title, '关闭任务并归档');
  assert.equal(describeBatonRun({ actor: 'codex', action: 'fix', status: 'completed', summary: 'fixed' }).title, 'Codex 按评审意见修改');
  assert.equal(describeBatonRun({ actor: 'codex', action: 'fix', status: 'blocked', summary: 'blocked' }).statusLabel, '被阻塞');
  assert.equal(describeBatonRun({ actor: 'human', action: 'pause', status: 'completed', summary: '已暂停并确认停止' }).title, '我 暂停协同');
  assert.equal(describeBatonRun({ actor: 'gemini', action: 'claim', status: 'completed', summary: null }).title, '换绑到新对话继续处理');
  assert.equal(describeBatonRun({ actor: 'gemini', action: 'reopen', status: 'completed', summary: null }).title, '重新开启已关闭任务');
  assert.equal(describeBatonRun({ actor: 'human', action: 'steer', status: 'completed', summary: null }).title, '我 中途补充指令');
  const todayRef = new Date(2026, 11, 27, 14, 0, 0).getTime();
  const sameDayIso = new Date(2026, 11, 27, 9, 5, 8).toISOString();
  const prevDayIso = new Date(2026, 11, 26, 21, 30, 0).toISOString();
  assert.equal(formatRunTimestamp(sameDayIso, todayRef), '09:05:08');
  assert.equal(formatRunTimestamp(prevDayIso, todayRef), '12-26 21:30');
  assert.equal(formatRunTimestamp(null, todayRef), '');
  // Unix seconds (e.g. Codex turn.completedAt = 1798298809) normalize to ms instead of 1970-01-22.
  const secEpoch = Math.floor(new Date(2026, 11, 26, 23, 26, 49).getTime() / 1000);
  assert.equal(normalizeEpochMs(secEpoch), secEpoch * 1000);
  assert.equal(normalizeEpochMs(secEpoch * 1000), secEpoch * 1000);
  assert.equal(formatRunTimestamp(secEpoch, todayRef), '12-26 23:26');
  assert.equal(formatRunTimestamp(secEpoch * 1000, todayRef), '12-26 23:26');

  // 5. Built HTML bundle includes CodeBaton naming, status guide, timeline, tables, steer/close/reconcile/full-diff controls, and strict CSP compliance.
  const builtHtml = readFileSync(join(root, 'assets/codex-panel.html'), 'utf8');
  assert(builtHtml.includes('<title>CodeBaton</title>'));
  assert(builtHtml.includes('diff-inner'));
  assert(builtHtml.includes('guide-card'));
  assert(builtHtml.includes('active-strip'));
  assert(builtHtml.includes('data-pick-task'));
  assert(builtHtml.includes('steer-input'));
  assert(builtHtml.includes('btn-copy-pending'));
  assert(builtHtml.includes('btn-reconcile'));
  assert(builtHtml.includes('btn-close-ask'));
  assert(builtHtml.includes('data-load-full-diff'));
  assert(builtHtml.includes('timeline'));
  assert(builtHtml.includes('md-prose'));
  assert(builtHtml.includes('md-table-wrap'));
  assert.equal((builtHtml.match(/<\/script>/gi) || []).length, 1);
  assert.equal(/<script[^>]+src=|<link[^>]+href=/i.test(builtHtml), false);
});

test('legacy pre-timestamp runs table stays read-only compatible, migrates non-destructively, and backfills turn timestamps', async (t) => {
  const repo = initRepo(t);
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-legacy-ts-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const dbPath = join(scratch, 'bridge.sqlite');
  const ws = inspectWorkspace(repo);
  const tid = randomUUID();
  const turnId = randomUUID();

  // Seed a v1.1 pre-timestamp DB (runs table WITHOUT started_at / finished_at columns).
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE tasks (
      repo TEXT NOT NULL, task TEXT NOT NULL, title TEXT NOT NULL, gemini_id TEXT, thread_id TEXT UNIQUE,
      project_id TEXT, worktree TEXT NOT NULL, branch TEXT NOT NULL, base_sha TEXT NOT NULL,
      state TEXT NOT NULL, writer TEXT, seq INTEGER NOT NULL DEFAULT 0, fixes INTEGER NOT NULL DEFAULT 0,
      last_turn TEXT, revision TEXT, review_kind TEXT NOT NULL DEFAULT 'pending', brief TEXT, evidence TEXT, sandbox_config TEXT,
      PRIMARY KEY (repo, task)
    );
    CREATE TABLE runs (
      repo TEXT NOT NULL, task TEXT NOT NULL, seq INTEGER NOT NULL, request_id TEXT NOT NULL UNIQUE,
      actor TEXT NOT NULL, action TEXT NOT NULL, turn_id TEXT, status TEXT NOT NULL, summary TEXT,
      PRIMARY KEY (repo, task, seq), FOREIGN KEY (repo, task) REFERENCES tasks(repo, task)
    );
  `);
  rawDb.prepare(`INSERT INTO tasks (repo,task,title,thread_id,worktree,branch,base_sha,state,seq,last_turn) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(ws.repo, 'OLD-1', 'Legacy Task', tid, ws.worktree, ws.branch, ws.headSha, 'review', 1, turnId);
  rawDb.prepare(`INSERT INTO runs (repo,task,seq,request_id,actor,action,turn_id,status,summary) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(ws.repo, 'OLD-1', 1, 'old-req-1', 'codex', 'implement', turnId, 'completed', 'legacy run');
  rawDb.close();

  // 1. Pure read-only queries work on un-migrated DB without throwing.
  const preRuns = listRunsReadOnly(dbPath, ws.repo, 'OLD-1');
  assert.equal(preRuns.length, 1);
  assert.equal(preRuns[0].started_at, null);
  assert.equal(readLatestRunReadOnly(dbPath, ws.repo, 'OLD-1')?.finished_at, null);

  // 2. getPanelDetail backfills historical run timestamp from Codex turn item startedAtMs/completedAtMs!
  const itemStartMs = Date.UTC(2026, 11, 26, 10, 0, 0);
  const itemEndMs = Date.UTC(2026, 11, 26, 10, 0, 15);
  const mock = createPanelMockCodex();
  mock.threads.set(tid, { id: tid, cwd: ws.worktree, projectId: null, reasoningEffort: 'high', ephemeral: false });
  mock.turns.set(tid, [{
    id: turnId,
    status: 'completed',
    items: [
      { type: 'agentMessage', id: 'a1', text: 'old summary', startedAtMs: itemStartMs, completedAtMs: itemEndMs },
    ],
  }]);
  const svc = new CodeBatonService({ dbPath, createClient: mock.makeClient });
  const detail = await svc.getPanelDetail({ task: 'OLD-1' });
  assert.equal(detail.selected.batonRuns[0].startedAt, new Date(itemStartMs).toISOString());
  assert.equal(detail.selected.batonRuns[0].finishedAt, new Date(itemEndMs).toISOString());
  assert.equal(detail.selected.batonRuns[0].durationMs, 15000);

  // 2b. When Codex items have no timestamps, a UUIDv7 turnId still yields its exact millisecond timestamp!
  const v7TurnId = '01a2b225-1419-7453-b5da-edb302abada0';
  mock.turns.set(tid, [{ id: v7TurnId, status: 'completed', items: [{ type: 'agentMessage', id: 'a2', text: 'v7' }] }]);
  const rawDb2 = new DatabaseSync(dbPath);
  rawDb2.prepare('UPDATE runs SET turn_id = ? WHERE task = ?').run(v7TurnId, 'OLD-1');
  rawDb2.close();
  const detailV7 = await svc.getPanelDetail({ task: 'OLD-1' });
  assert.equal(detailV7.selected.batonRuns[0].startedAt, new Date(0x01a2b2251419).toISOString());

  // 3. Opening TaskStore migrates runs non-destructively and records timestamps for new runs!
  const store = TaskStore.open(dbPath);
  const reserved = store.reserveRun({
    repo: ws.repo,
    task: 'OLD-1',
    expectedSeq: 1,
    requestId: 'new-req-2',
    actor: 'gemini',
    action: 'pause',
    nextState: 'paused',
  });
  assert(typeof reserved.run.started_at === 'string');
  const finished = store.finishRun({ repo: ws.repo, task: 'OLD-1', seq: 2, status: 'completed', summary: 'paused' });
  assert(typeof finished.run.finished_at === 'string');
  assert.equal(store.listRuns(ws.repo, 'OLD-1').length, 2);
  store.close();
});

test('non-Git extraPaths artifacts visibility, readFullFileDiff bounds, lightweight polling cache, pendingIssues, and panel steer/reconcile/close', async (t) => {
  const repo = initRepo(t);
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-panel-ext-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const artifactsJobDir = join(scratch, 'job-abc');
  mkdirSync(artifactsJobDir, { recursive: true });
  const designDoc = join(artifactsJobDir, 'design.md');
  writeFileSync(designDoc, `${'# Design\n'.repeat(600)}END_MARKER\n`);
  const outsideFile = join(scratch, 'outside-secret.txt');
  writeFileSync(outsideFile, 'secret\n');

  // 1. collectWorkspaceDiffSummary surfaces non-Git extraPaths files with status 'F' & truncated preview!
  const baseSha = inspectWorkspace(repo).headSha;
  const bigChange = Array.from({ length: 300 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  writeFileSync(join(repo, 'calc.ts'), bigChange);
  const diff = collectWorkspaceDiffSummary(repo, baseSha, [artifactsJobDir]);
  const artifactEntry = diff.files.find((f) => f.absPath === designDoc);
  assert(artifactEntry, 'non-Git artifact file must appear in workspaceDiff');
  assert.equal(artifactEntry.status, 'F');
  assert.equal(artifactEntry.extraRoot, 'job-abc');
  assert.equal(artifactEntry.truncated, true);
  const calcEntry = diff.files.find((f) => f.path === 'calc.ts');
  assert.equal(calcEntry?.truncated, true);

  // 2. readFullFileDiff loads full git diff & full non-Git artifact content, and blocks unauthorized paths!
  const fullCalc = readFullFileDiff(repo, baseSha, join(repo, 'calc.ts'), [artifactsJobDir]);
  assert.equal(fullCalc.ok, true);
  assert.match(fullCalc.diff, /export const v299 = 299;/);
  const fullDesign = readFullFileDiff(repo, baseSha, designDoc, [artifactsJobDir]);
  assert.equal(fullDesign.ok, true);
  assert.match(fullDesign.diff, /END_MARKER/);
  const blocked = readFullFileDiff(repo, baseSha, outsideFile, [artifactsJobDir]);
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /不在当前任务授权/);

  // 3. Lightweight running-mode polling reuses cached Codex turns without spawning new thread/read RPCs!
  const dbDir = join(scratch, 'state-db');
  mkdirSync(dbDir, { recursive: true });
  const dbPath = join(dbDir, 'bridge.sqlite');
  const mock = createPanelMockCodex();
  const svc = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  t.after(() => svc.shutdown());
  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  const run = await svc.taskRun({
    task: 'EXT-1',
    title: 'Artifacts & Lightweight Poll',
    action: 'implement',
    extraWritablePaths: [artifactsJobDir],
    waitSeconds: 0,
    goal: 'edit calc and design.md',
  }, ctx);
  assert.equal(run.status, 'running');

  const fullDetail = await svc.getPanelDetail({ task: 'EXT-1' }, ctx);
  assert.equal(fullDetail.selected.isLiveHosted, true);
  assert(fullDetail.selected.workspaceDiff?.files.some((f) => f.absPath === designDoc));
  const readsAfterFull = mock.calls.filter((c) => c.method === 'thread/read').length;

  // Panel steer injects live turn/steer without bumping seq!
  const steered = await svc.steerPanelTask({
    repo: fullDetail.selected.repo,
    task: 'EXT-1',
    text: 'Keep calc.ts backwards compatible',
  });
  assert.equal(steered.status, 'steered');
  assert.equal(mock.calls.some((c) => c.method === 'turn/steer' && c.params.input[0].text.includes('backwards compatible')), true);

  // Lightweight tick reads live telemetry (including steer event) with ZERO extra thread/read calls!
  const lightDetail = await svc.getPanelDetail({ task: 'EXT-1', lightweight: true }, ctx);
  assert.equal(mock.calls.filter((c) => c.method === 'thread/read').length, readsAfterFull, 'lightweight poll must skip Codex thread/read');
  assert(lightDetail.selected.live?.events.some((e) => e.text.includes('backwards compatible')));

  // App-only getPanelFileDiff works on both repo file and non-Git artifact file.
  const appFullDiff = svc.getPanelFileDiff({ repo: fullDetail.selected.repo, task: 'EXT-1', absPath: designDoc });
  assert.equal(appFullDiff.ok, true);
  assert.match(appFullDiff.diff, /END_MARKER/);

  // Complete turn cleanly -> test detached reconcile + closePanelTask!
  const activeTurn = mock.turns.get(run.threadId).at(-1);
  activeTurn.status = 'completed';
  mock.emit('turn/completed', { threadId: run.threadId, turn: activeTurn });
  await svc.taskStatus({ task: 'EXT-1', waitSeconds: 1 }, ctx);

  // Simulate detached running state (as if MCP restarted) -> reconcilePanelTask converges to review!
  const rawDb = new DatabaseSync(dbPath);
  rawDb.prepare("UPDATE tasks SET state = 'running', writer = 'codex' WHERE task = 'EXT-1'").run();
  rawDb.close();
  const detachedDetail = await svc.getPanelDetail({ task: 'EXT-1' }, ctx);
  assert.equal(detachedDetail.selected.needsReconcile, true);
  const reconciled = await svc.reconcilePanelTask({ repo: detachedDetail.selected.repo, task: 'EXT-1' });
  assert.equal(reconciled.status, 'reconciled');
  assert.equal(reconciled.state, 'review');

  // Simulate active_writer_conflict pending reject issues -> getPanelDetail exposes pendingIssues!
  const store = TaskStore.open(dbPath);
  const curRow = store.getTask(detachedDetail.selected.repo, 'EXT-1');
  const pendingPayload = 'active_writer_conflict_reject:' + JSON.stringify({
    issues: [{ id: 'R-1', location: 'calc.ts:1', expected: 'add', actual: 'sub' }],
    evidence: 'unit test failed',
  });
  const resFix = store.reserveRun({
    repo: curRow.repo,
    task: 'EXT-1',
    expectedSeq: curRow.seq,
    requestId: 'req-pending-1',
    actor: 'codex',
    action: 'fix',
    writer: 'codex',
    nextState: 'running',
  });
  store.finishRun({
    repo: curRow.repo,
    task: 'EXT-1',
    seq: resFix.seq,
    status: 'blocked',
    summary: pendingPayload,
    taskPatch: { state: 'review', writer: null },
  });
  store.close();

  const withPending = await svc.getPanelDetail({ task: 'EXT-1' }, ctx);
  assert.equal(withPending.selected.pendingIssues?.length, 1);
  assert.equal(withPending.selected.pendingIssues?.[0]?.id, 'R-1');
  assert.equal(withPending.selected.pendingEvidence, 'unit test failed');

  // Close task from panel (confirm-gated with expectedSeq) archives thread!
  const closed = await svc.closePanelTask({
    repo: withPending.selected.repo,
    task: 'EXT-1',
    expectedSeq: withPending.selected.seq,
  });
  assert.equal(closed.status, 'closed');
  assert.equal(closed.state, 'closed');
  assert.equal(closed.archivedThread, true);
  assert.equal(mock.calls.some((c) => c.method === 'thread/archive' && c.params.threadId === run.threadId), true);
});

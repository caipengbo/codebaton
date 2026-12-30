import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatWatchSnapshot, parseWatchArgs, runCli, runDoctor, runWatch } from '../dist/cli.js';
import { computeRevision, inspectWorkspace } from '../dist/git.js';
import { CodeBatonService } from '../dist/service.js';
import { status } from '../dist/status.js';
import { TaskStore } from '../dist/store.js';

const root = join(import.meta.dirname, '..');
const hookFile = join(root, 'scripts/context.mjs');
const runHook = (event) => JSON.parse(execFileSync(process.execPath, [hookFile], { input: JSON.stringify(event) }));

function initRepo(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-wf-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'sum.ts'), 'export const sum = (a: number, b: number) => a - b;\n');
  execFileSync('git', ['add', 'sum.ts'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function createMockCodex() {
  const projects = new Map();
  const threads = new Map();
  const turns = new Map();
  const notifHandlers = new Set();
  const reqHandlers = new Set();
  const calls = [];

  const behavior = {
    resumeError: null,
    turnStartError: null,
    interruptError: null,
    archiveError: null,
    completeTurn: true,
    completeDelayMs: 15,
    turnFinalStatus: 'completed',
    sendApprovalRequest: false,
    onTurnStart: null,
    interruptClearsActive: true,
  };

  function makeClient() {
    let closed = false;
    return {
      onNotification(h) { notifHandlers.add(h); return () => notifHandlers.delete(h); },
      onServerRequest(h) { reqHandlers.add(h); return () => reqHandlers.delete(h); },
      respondToServerRequest(id, result) { calls.push({ method: 'serverResponse', id, result }); },
      respondErrorToServerRequest(id, code, message) { calls.push({ method: 'serverError', id, code, message }); },
      markTurnActive() {},
      getServerInfo() { return { codexBin: 'mock', running: !closed }; },
      async close() { closed = true; calls.push({ method: 'client/close' }); },
      async accountRead() { return { account: { id: 'u1' } }; },
      async projectList() {
        calls.push({ method: 'project/list' });
        return { data: [...projects.values()] };
      },
      async projectRead({ projectId }) {
        calls.push({ method: 'project/read', projectId });
        const project = projects.get(projectId);
        if (!project) throw Error('project not found');
        return { project };
      },
      async projectCreate({ name, roots }) {
        calls.push({ method: 'project/create', name, roots });
        const project = { id: randomUUID(), name, roots };
        projects.set(project.id, project);
        return { project };
      },
      async threadStart(params) {
        calls.push({ method: 'thread/start', params });
        const thread = { id: randomUUID(), cwd: params.cwd, projectId: params.projectId ?? null, reasoningEffort: 'high', ephemeral: Boolean(params.ephemeral) };
        threads.set(thread.id, thread);
        turns.set(thread.id, []);
        return { thread, reasoningEffort: thread.reasoningEffort };
      },
      async threadResume(params) {
        calls.push({ method: 'thread/resume', params });
        if (behavior.resumeError) throw Error(behavior.resumeError);
        const thread = threads.get(params.threadId);
        if (!thread) throw Error('thread not found');
        return { thread, reasoningEffort: thread.reasoningEffort ?? null };
      },
      async threadRead({ threadId }) {
        calls.push({ method: 'thread/read', threadId });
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
      async threadSetName(params) { calls.push({ method: 'thread/name/set', params }); return {}; },
      async threadMetadataUpdate() { return {}; },
      async threadUnsubscribe(params) { calls.push({ method: 'thread/unsubscribe', params }); return { status: 'ok' }; },
      async threadArchive(params) {
        calls.push({ method: 'thread/archive', params });
        if (behavior.archiveError) throw Error(behavior.archiveError);
        const thread = threads.get(params.threadId);
        if (thread) thread.archived = true;
        return {};
      },
      async threadUnarchive(params) {
        calls.push({ method: 'thread/unarchive', params });
        const thread = threads.get(params.threadId);
        if (thread) thread.archived = false;
        return {};
      },
      async turnStart(params) {
        calls.push({ method: 'turn/start', params });
        if (behavior.turnStartError) throw Error(behavior.turnStartError);
        const turnId = randomUUID();
        const turnObj = {
          id: turnId,
          status: behavior.completeTurn ? behavior.turnFinalStatus : 'inProgress',
          items: [
            { type: 'userMessage', id: randomUUID(), text: params.input?.[0]?.text ?? '' },
            { type: 'agentMessage', id: randomUUID(), text: 'done: updated files and tests' },
          ],
        };
        if (params.effort) {
          const th = threads.get(params.threadId);
          if (th) th.reasoningEffort = params.effort;
        }
        turns.get(params.threadId).push(turnObj);
        if (behavior.onTurnStart) behavior.onTurnStart(params, turnObj);
        if (behavior.sendApprovalRequest) {
          for (const h of reqHandlers) {
            h(99, 'item/commandExecution/requestApproval', { command: 'rm -rf /' });
          }
        }
        if (behavior.completeTurn) {
          setTimeout(() => {
            for (const h of notifHandlers) {
              h('turn/completed', { threadId: params.threadId, turn: turnObj });
            }
          }, behavior.completeDelayMs);
        }
        return { turn: { id: turnId, status: 'inProgress' } };
      },
      async turnSteer(params) {
        calls.push({ method: 'turn/steer', params });
        return { turnId: params.expectedTurnId };
      },
      async turnInterrupt({ threadId, turnId }) {
        calls.push({ method: 'turn/interrupt', threadId, turnId });
        if (behavior.interruptError) throw Error(behavior.interruptError);
        if (behavior.interruptClearsActive) {
          const list = turns.get(threadId) ?? [];
          const target = list.find((x) => x.id === turnId) ?? list.at(-1);
          if (target) target.status = 'interrupted';
        }
        return {};
      },
      async reviewStart() { throw Error('not used'); },
    };
  }

  function emitNotification(method, params) {
    for (const h of notifHandlers) h(method, params);
  }

  return { projects, threads, turns, calls, behavior, makeClient, emitNotification };
}

test('hooks.json and context.mjs match all 4 eager tools and prefer non-empty rootConversationId', () => {
  const matcher = new RegExp(JSON.parse(readFileSync(join(root, 'hooks.json'), 'utf8')).codebaton.PreToolUse[0].matcher);
  const rootId = randomUUID();
  const childId = randomUUID();
  for (const tool of ['mcp_codebaton_rpc_task_status', 'mcp_codebaton_rpc_task_run', 'mcp_codebaton_rpc_task_pause', 'mcp_codebaton_rpc_task_review']) {
    assert.equal(matcher.test(tool), true);
    const out = runHook({ hookEventName: 'PreToolUse', toolCall: { name: tool }, conversationId: childId, rootConversationId: rootId, workspacePaths: [root] });
    assert.deepEqual(out, { overwrite: { bridgeContext: { conversationId: rootId, workspacePaths: [root] } } });
  }
  // Empty rootConversationId falls back cleanly to conversationId.
  const fallback = runHook({ hookEventName: 'PreToolUse', toolCall: { name: 'mcp_codebaton_rpc_task_run' }, conversationId: childId, rootConversationId: '  ', workspacePaths: [root] });
  assert.deepEqual(fallback, { overwrite: { bridgeContext: { conversationId: childId, workspacePaths: [root] } } });
  assert.equal(matcher.test('run_command'), false);
  assert.deepEqual(runHook({ hookEventName: 'PreToolUse', toolCall: { name: 'call_mcp_tool' }, conversationId: childId, workspacePaths: [root] }), {});
});

test('dual-agent lifecycle: analyze -> implement -> 10 reworks -> 11th rework blocked -> stale review rejected -> pass -> close', async (t) => {
  const repo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-db-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const mock = createMockCodex();
  const service = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  // 1. Read-only analyze creates project + single thread.
  const a1 = await service.taskRun({
    task: 'CTS-042',
    title: 'Rate limit alert false positive',
    action: 'analyze',
    goal: 'Find root cause',
    acceptance: ['No false alerts'],
  }, ctx);
  assert.equal(a1.status, 'completed');
  assert.equal(a1.state, 'ready');
  assert.equal(a1.seq, 1);
  const threadId = a1.threadId;
  const startCall = mock.calls.find((c) => c.method === 'thread/start');
  assert.equal(startCall.params.sandbox, 'read-only');
  assert.equal(startCall.params.ephemeral, false);
  assert.equal(startCall.params.projectId, undefined);
  assert.equal(mock.calls.filter((c) => c.method === 'project/create').length, 0);
  assert.equal(a1.threadUrl, `codex://threads/${threadId}`);

  // 2. Implement reuses exact same threadId with workspace-write.
  mock.behavior.onTurnStart = () => {
    writeFileSync(join(repo, 'sum.ts'), 'export const sum = (a: number, b: number) => a + b;\n');
  };
  const impl = await service.taskRun({
    task: 'CTS-042',
    action: 'implement',
    expectedSeq: 1,
    goal: 'Fix sum',
  }, ctx);
  assert.equal(impl.status, 'completed');
  assert.equal(impl.state, 'review');
  assert.equal(impl.threadId, threadId);
  assert.equal(mock.calls.filter((c) => c.method === 'thread/start').length, 1);
  assert.equal(mock.calls.find((c) => c.method === 'thread/resume').params.sandbox, 'workspace-write');

  // 3. Rework #1..#10 succeed on same thread; #11 is blocked!
  mock.behavior.onTurnStart = null;
  let lastRw = impl;
  for (let i = 1; i <= 10; i++) {
    lastRw = await service.taskReview({
      task: 'CTS-042',
      expectedSeq: lastRw.seq,
      verdict: 'reject',
      revision: lastRw.revision,
      turnId: lastRw.turnId,
      issues: [{ id: `R${i}-01`, expected: `fix issue ${i}`, actual: `issue ${i} present` }],
    }, ctx);
    assert.equal(lastRw.fixes, i);
    assert.equal(lastRw.threadId, threadId);
  }
  const rw2 = lastRw;

  await assert.rejects(service.taskReview({
    task: 'CTS-042',
    expectedSeq: rw2.seq,
    verdict: 'reject',
    revision: rw2.revision,
    turnId: rw2.turnId,
    issues: [{ id: 'R11-01', expected: 'x', actual: 'y' }],
  }, ctx), /最大自动返工次数（10 次）/);

  // 4. Modifying an untracked file during Review invalidates pass!
  writeFileSync(join(repo, 'untracked-note.txt'), 'changed during review\n');
  await assert.rejects(service.taskReview({
    task: 'CTS-042',
    expectedSeq: rw2.seq,
    verdict: 'pass',
    revision: rw2.revision,
    turnId: rw2.turnId,
    reviewKind: 'independent',
    evidence: 'all tests pass',
  }, ctx), /代码版本已变化/);
  rmSync(join(repo, 'untracked-note.txt'));

  // 5. Unverified pauses instead of passing.
  const unv = await service.taskReview({
    task: 'CTS-042',
    expectedSeq: rw2.seq,
    verdict: 'unverified',
    evidence: 'staging test env unreachable',
  }, ctx);
  assert.equal(unv.status, 'unverified');
  assert.equal(unv.state, 'paused');
  assert.equal(unv.reviewKind, 'pending');

  // 6. Valid independent pass on verified revision & turnId, then close.
  const passed = await service.taskReview({
    task: 'CTS-042',
    expectedSeq: unv.seq,
    verdict: 'pass',
    revision: rw2.revision,
    turnId: rw2.turnId,
    reviewKind: 'independent',
    evidence: 'npm test 4/4 passed',
  }, ctx);
  assert.equal(passed.status, 'passed');
  assert.equal(passed.reviewKind, 'independent');

  const closed = await service.taskReview({
    task: 'CTS-042',
    expectedSeq: passed.seq,
    verdict: 'close',
    evidence: 'done',
  }, ctx);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.state, 'closed');
  assert.equal(closed.archivedThread, true);
  assert.equal(mock.calls.some((c) => c.method === 'thread/archive' && c.params.threadId === threadId), true);
});

test('manual Codex turn blocks old dispatch until ackTurnId; active writer conflict & ambiguous project & approval decline & timeout & pause', async (t) => {
  const repo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-edge-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const mock = createMockCodex();
  const service = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  // Ambiguous Codex projects -> stops without guessing, flags Desktop-registered project.
  mock.projects.set('11111111-1111-4111-8111-111111111111', {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'desktop-proj',
    roots: [{ path: repo }],
    metadata: { 'codex.localProjectId': 'local-1' },
  });
  mock.projects.set('22222222-2222-4222-8222-222222222222', {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'orphan-proj',
    roots: [{ path: repo }],
    metadata: {},
  });
  const amb = await service.taskRun({ task: 'T-1', action: 'analyze', goal: 'check' }, ctx);
  assert.equal(amb.status, 'project_ambiguous');
  assert.equal(amb.candidates.length, 2);
  assert.equal(amb.candidates.find((c) => c.id === '11111111-1111-4111-8111-111111111111').isDesktopProject, true);
  assert.equal(amb.candidates.find((c) => c.id === '22222222-2222-4222-8222-222222222222').isDesktopProject, false);

  // Explicit projectId resolves ambiguity and creates thread.
  const ok = await service.taskRun({
    task: 'T-1',
    action: 'analyze',
    expectedSeq: amb.seq,
    projectId: '11111111-1111-4111-8111-111111111111',
    goal: 'check',
  }, ctx);
  assert.equal(ok.status, 'completed');
  const turnsBefore = mock.calls.filter((c) => c.method === 'turn/start').length;

  // User manually appends "不新增配置" in Codex Desktop -> must detect BEFORE sending old command!
  const manualTurnId = randomUUID();
  mock.turns.get(ok.threadId).push({
    id: manualTurnId,
    status: 'completed',
    items: [
      { type: 'userMessage', id: randomUUID(), text: '不新增配置' },
      { type: 'agentMessage', id: randomUUID(), text: '明白，不新增配置。' },
    ],
  });
  const detected = await service.taskRun({
    task: 'T-1',
    action: 'implement',
    expectedSeq: ok.seq,
    goal: 'old instruction',
  }, ctx);
  assert.equal(detected.status, 'manual_turns_detected');
  assert.equal(detected.latestTurnId, manualTurnId);
  assert.match(detected.newTurns[0].userPreview, /不新增配置/);
  assert.equal(mock.calls.filter((c) => c.method === 'turn/start').length, turnsBefore);

  // Active writer conflict on resume -> restores previous state (ready), no new thread created!
  mock.behavior.resumeError = `thread/resume: thread ${ok.threadId} already has an active writer`;
  const conflict = await service.taskRun({
    task: 'T-1',
    action: 'implement',
    expectedSeq: ok.seq,
    ackTurnId: manualTurnId,
    goal: 'updated without config',
  }, ctx);
  assert.equal(conflict.status, 'active_writer_conflict');
  assert.equal(conflict.state, 'ready');
  assert.match(conflict.reason, /⌘Q/);
  assert.match(conflict.reason, /仅切换会话通常不会释放/);
  assert.match(conflict.nextAction, /expectedSeq/);
  assert.equal(mock.calls.filter((c) => c.method === 'thread/start').length, 1);

  // Server approval request -> fail-closed decline & blocked!
  mock.behavior.resumeError = null;
  mock.behavior.sendApprovalRequest = true;
  const blocked = await service.taskRun({
    task: 'T-1',
    action: 'implement',
    expectedSeq: conflict.seq,
    ackTurnId: manualTurnId,
    goal: 'run command',
  }, ctx);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.state, 'paused');
  assert.equal(mock.calls.some((c) => c.method === 'serverResponse' && c.result.decision === 'decline'), true);

  // In-flight turn with waitSeconds=0 -> running -> pause interrupts & confirms stopped!
  mock.behavior.sendApprovalRequest = false;
  mock.behavior.completeTurn = false;
  const running = await service.taskRun({
    task: 'T-1',
    action: 'implement',
    expectedSeq: blocked.seq,
    waitSeconds: 0,
    goal: 'long work',
  }, ctx);
  assert.equal(running.status, 'running');
  assert.equal(running.state, 'running');

  // Cannot dispatch again while previous run is still running.
  const inspect = await service.taskRun({
    task: 'T-1',
    action: 'implement',
    expectedSeq: running.seq,
    goal: 'duplicate dispatch',
  }, ctx);
  assert.equal(inspect.status, 'needs_inspection');

  // Pause blocks new dispatches and interrupts the active turn.
  const paused = await service.taskPause({
    task: 'T-1',
    expectedSeq: running.seq,
    reason: 'manual takeover',
  }, ctx);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.confirmedStopped, true);
  assert.equal(paused.interruptedTurnId, running.turnId);

  // Disconnect/error during turn/start marks run unverified -> next task_run returns needs_inspection.
  mock.behavior.completeTurn = true;
  mock.behavior.turnStartError = 'codex RPC turn/start timed out';
  await assert.rejects(service.taskRun({
    task: 'T-1',
    action: 'implement',
    expectedSeq: paused.seq,
    goal: 'disconnected write',
  }, ctx), /timed out/);
  const afterCrash = await service.taskRun({
    task: 'T-1',
    action: 'implement',
    expectedSeq: paused.seq + 1,
    goal: 'blind retry',
  }, ctx);
  assert.equal(afterCrash.status, 'needs_inspection');
});

test('v1.1 single-agent mode (Gemini takeover & Codex CLI) works without other client and enforces self vs independent review', async (t) => {
  const repo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-v11-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  let codexSpawned = 0;
  const service = new CodeBatonService({
    dbPath,
    createClient: () => { codexSpawned++; throw Error('Codex should not be started in single-agent mode'); },
  });
  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  // 1. Gemini-only single-agent flow (never spawns Codex!).
  const took = await service.taskRun({ task: 'G-1', action: 'takeover', goal: 'Redis upgrade plan & impl' }, ctx);
  assert.equal(took.status, 'taken_over');
  assert.equal(took.writer, 'gemini');
  assert.equal(codexSpawned, 0);

  // Read-only status works without spawning Codex!
  const st1 = await status(() => { codexSpawned++; throw Error('no codex'); }, dbPath, 'G-1', ctx);
  assert.equal(st1.threadId, null);
  assert.equal(st1.writer, 'gemini');
  assert.equal(codexSpawned, 0);

  // Gemini edits code and records checkpoint via shared local CLI.
  writeFileSync(join(repo, 'sum.ts'), 'export const sum = (a: number, b: number) => a + b;\n');
  const env = { ...process.env, CODEBATON_DATA_DIR: dataDir };
  const cp = runCli(['checkpoint', '--task', 'G-1', '--actor', 'gemini', '--expected-seq', '0', '--cwd', repo, '--evidence', 'unit tests ok'], env);
  assert.equal(cp.status, 'checkpointed');
  assert.equal(cp.seq, 1);

  // Gemini CANNOT label its own edited revision as independent!
  await assert.rejects(service.taskReview({
    task: 'G-1',
    expectedSeq: 1,
    verdict: 'pass',
    revision: cp.revision,
    reviewKind: 'independent',
    evidence: 'self checked',
  }, ctx), /不能标为 independent/);

  // Gemini CAN label it as self!
  const selfPass = await service.taskReview({
    task: 'G-1',
    expectedSeq: 1,
    verdict: 'pass',
    revision: cp.revision,
    reviewKind: 'self',
    evidence: 'self checked; pending independent review',
  }, ctx);
  assert.equal(selfPass.status, 'passed');
  assert.equal(selfPass.reviewKind, 'self');
  assert.equal(codexSpawned, 0);

  // Close G-1 via CLI to free worktree.
  const closedG = runCli(['review', '--task', 'G-1', '--actor', 'gemini', '--expected-seq', String(selfPass.seq), '--verdict', 'close', '--cwd', repo], env);
  assert.equal(closedG.status, 'closed');

  // 2. Codex-only single-agent flow via shared CLI (no Gemini/Antigravity needed!).
  const cTake = runCli(['takeover', '--task', 'C-1', '--actor', 'codex', '--cwd', repo, '--title', 'CTS alert fix'], env);
  assert.equal(cTake.status, 'taken_over');
  assert.equal(cTake.writer, 'codex');

  writeFileSync(join(repo, 'sum.ts'), 'export const sum = (a: number, b: number) => a + b + 0;\n');
  const cCp = runCli(['checkpoint', '--task', 'C-1', '--actor', 'codex', '--expected-seq', '0', '--cwd', repo], env);
  assert.equal(cCp.status, 'checkpointed');

  // Codex cannot self-approve as independent.
  assert.throws(() => runCli([
    'review', '--task', 'C-1', '--actor', 'codex', '--expected-seq', '1',
    '--verdict', 'pass', '--kind', 'independent', '--revision', cCp.revision, '--cwd', repo,
  ], env), /不能标为 independent/);

  // Codex self-review succeeds; status CLI reports accurately.
  const cPass = runCli([
    'review', '--task', 'C-1', '--actor', 'codex', '--expected-seq', '1',
    '--verdict', 'pass', '--kind', 'self', '--revision', cCp.revision, '--evidence', 'tests pass', '--cwd', repo,
  ], env);
  assert.equal(cPass.status, 'passed');
  assert.equal(cPass.reviewKind, 'self');

  const cStatus = runCli(['status', '--task', 'C-1', '--cwd', repo], env);
  assert.equal(cStatus.state, 'passed');
  assert.equal(cStatus.reviewKind, 'self');
  assert.equal(cStatus.revisionChanged, false);

  const cPause = runCli(['pause', '--task', 'C-1', '--actor', 'human', '--expected-seq', '2', '--cwd', repo], env);
  assert.equal(cPause.status, 'paused');
  assert.match(runCli(['--help'], env).usage, /codebaton/);
  assert.equal(runCli(['status', '--task', 'UNBOUND-X', '--cwd', repo], env).state, 'unbound');
  const cReTake = runCli(['takeover', '--task', 'C-1', '--actor', 'codex', '--expected-seq', '3', '--request-id', 'r-dup', '--cwd', repo], env);
  assert.equal(cReTake.status, 'taken_over');
  assert.equal(runCli(['takeover', '--task', 'C-1', '--actor', 'codex', '--expected-seq', '9', '--request-id', 'r-dup', '--cwd', repo].slice(), env).status, 'duplicate');
  assert.equal(runCli(['review', '--task', 'C-1', '--actor', 'codex', '--expected-seq', '4', '--verdict', 'unverified', '--cwd', repo], env).status, 'unverified');
  assert.throws(() => runCli(['review', '--task', 'C-1', '--actor', 'codex', '--expected-seq', '5', '--verdict', 'pass', '--revision', 'sha256:stale', '--cwd', repo], env), /版本已变化/);
  assert.throws(() => runCli(['unknown-cmd', '--task', 'C-1', '--cwd', repo], env), /未知子命令/);
  assert.equal(codexSpawned, 0);
});

test('explicit bindThreadId (including Desktop projectId=null), status includeSummary, and archiveThread options work accurately', async (t) => {
  const repo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-bind-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const mock = createMockCodex();
  const threadId = randomUUID();
  const turn0 = randomUUID();
  // Native Codex Desktop threads have projectId: null.
  mock.threads.set(threadId, { id: threadId, cwd: repo, projectId: null, ephemeral: false });
  mock.turns.set(threadId, [{ id: turn0, status: 'completed', items: [] }]);

  const service = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  const res = await service.taskRun({
    task: 'B-1',
    action: 'analyze',
    bindThreadId: threadId,
    goal: 'continue existing desktop thread',
  }, ctx);
  assert.equal(res.status, 'completed');
  assert.equal(res.threadId, threadId);
  assert.equal(res.projectId, null);
  assert.equal(mock.calls.filter((c) => c.method === 'thread/start').length, 0);

  // Simulate an in-progress turn with commands and file changes completing during status polling.
  const turn2 = {
    id: randomUUID(),
    status: 'inProgress',
    items: [
      { type: 'commandExecution', id: 'c1', command: 'npm test', status: 'completed', exitCode: 0 },
      { type: 'fileChange', id: 'f1', changes: [{ path: 'sum.ts', kind: 'update' }] },
      { type: 'agentMessage', id: 'm1', text: 'Fixed sum.ts and verified npm test.' },
    ],
  };
  mock.turns.get(threadId).push(turn2);
  setTimeout(() => { turn2.status = 'completed'; }, 80);
  const st = await status(mock.makeClient(), dbPath, 'B-1', ctx, { waitSeconds: 2, pollIntervalMs: 30, includeSummary: true });
  assert.equal(st.lastTurn, turn2.id);
  assert.equal(st.turnStatus, 'completed');
  assert.equal(st.changedSinceCheckpoint, true);
  assert.equal(st.threadUrl, `codex://threads/${threadId}`);
  assert.equal(st.lastTurnSummary.agentSummary, 'Fixed sum.ts and verified npm test.');
  assert.deepEqual(st.lastTurnSummary.commands, [{ command: 'npm test', status: 'completed', exitCode: 0 }]);
  assert.deepEqual(st.lastTurnSummary.changedFiles, ['sum.ts']);

  // archiveThread: false skips thread/archive; archive failure degrades cleanly without blocking close.
  const closedNoArchive = await service.taskReview({
    task: 'B-1',
    expectedSeq: res.seq,
    verdict: 'close',
    archiveThread: false,
  }, ctx);
  assert.equal(closedNoArchive.status, 'closed');
  assert.equal(closedNoArchive.archivedThread, false);
  assert.equal(mock.calls.some((c) => c.method === 'thread/archive'), false);

  // Second task where archive throws: close still succeeds and reports archiveError transparently.
  const r2 = await service.taskRun({ task: 'B-2', action: 'analyze', goal: 'archive fail test' }, ctx);
  mock.behavior.archiveError = 'already archived';
  const closedFailArchive = await service.taskReview({
    task: 'B-2',
    expectedSeq: r2.seq,
    verdict: 'close',
  }, ctx);
  assert.equal(closedFailArchive.status, 'closed');
  assert.equal(closedFailArchive.archivedThread, false);
  assert.match(closedFailArchive.archiveError, /already archived/);
});

test('parallel tasks isolate worktrees, auto-id, duplicate requestId, single-agent reject, and multi-root guards', async (t) => {
  const repo = initRepo(t);
  const wtParent = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-wt2-')));
  t.after(() => rmSync(wtParent, { recursive: true, force: true }));
  const wtB = join(wtParent, 'wt-b');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat-b', wtB], { cwd: repo });
  const canonB = realpathSync(wtB);

  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-iso-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const mock = createMockCodex();
  const service = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });

  const ctxA = { conversationId: randomUUID(), workspacePaths: [repo] };
  const ctxB = { conversationId: randomUUID(), workspacePaths: [repo, canonB] };

  // Multi-workspace context requires explicit worktree and blocks unauthorized paths.
  await assert.rejects(service.taskRun({ task: 'P-B', action: 'takeover' }, ctxB), /显式指定 worktree/);
  await assert.rejects(service.taskRun({ task: 'P-B', action: 'takeover', worktree: dataDir }, ctxB), /不在当前会话获准/);

  // Auto-allocated short task ID when task omitted.
  const auto1 = await service.taskRun({ action: 'takeover', title: 'Auto task' }, ctxA);
  assert.match(auto1.task, /^CB-[0-9a-f]{6}$/);
  // Re-calling with omitted task resolves the same task by gemini_id.
  const auto2 = await service.taskRun({ action: 'takeover', expectedSeq: 0, requestId: 'dup-take' }, ctxA);
  assert.equal(auto2.task, auto1.task);
  assert.equal(auto2.seq, 1);
  const autoDup = await service.taskRun({ action: 'takeover', expectedSeq: 99, requestId: 'dup-take' }, ctxA);
  assert.equal(autoDup.status, 'duplicate');

  // Multiple active tasks can coexist AND run concurrently in the SAME workspace (e.g. scs-dev + artifacts/worktrees)!
  const sameWsTask = await service.taskRun({ task: 'P-SAME-WS', action: 'takeover', worktree: repo }, ctxB);
  assert.equal(sameWsTask.worktree, repo);

  // Same conversation can hold multiple explicit tasks; omitting task when >1 active asks to specify task!
  const secondInCtxA = await service.taskRun({ task: 'P-A2', action: 'takeover', title: 'Second task in same chat' }, ctxA);
  assert.equal(secondInCtxA.task, 'P-A2');
  await assert.rejects(service.taskRun({ action: 'takeover' }, ctxA), /多个未关闭任务/);

  // Two Codex tasks in the SAME workspace run simultaneously in parallel with independent threads & extraWritablePaths!
  const subWt1 = join(wtParent, 'sub-wt-1');
  const subWt2 = join(wtParent, 'sub-wt-2');
  mkdirSync(subWt1);
  mkdirSync(subWt2);
  mock.behavior.completeTurn = false;
  const runPar1 = await service.taskRun({
    task: 'PAR-1',
    action: 'implement',
    worktree: repo,
    extraWritablePaths: [subWt1],
    waitSeconds: 0,
    goal: 'work 1 in sub-wt-1',
  }, ctxB);
  assert.equal(runPar1.status, 'running');
  const runPar2 = await service.taskRun({
    task: 'PAR-2',
    action: 'implement',
    worktree: repo,
    extraWritablePaths: [subWt2],
    waitSeconds: 0,
    goal: 'work 2 in sub-wt-2',
  }, { conversationId: randomUUID(), workspacePaths: [repo] });
  assert.equal(runPar2.status, 'running');
  assert.notEqual(runPar1.threadId, runPar2.threadId);
  assert.equal(runPar2.concurrentRunningTasks?.some((c) => c.task === 'PAR-1'), true);
  assert.equal(runPar2.overlapWarning, undefined, 'disjoint extraWritablePaths produce no overlap warning');

  // Overlapping extraWritablePaths emits a clear non-blocking overlapWarning while still allowing parallel execution!
  const runPar3 = await service.taskRun({
    task: 'PAR-3',
    action: 'implement',
    worktree: repo,
    extraWritablePaths: [subWt1],
    waitSeconds: 0,
    goal: 'overlap check',
  }, { conversationId: randomUUID(), workspacePaths: [repo] });
  assert.equal(runPar3.status, 'running');
  assert.match(runPar3.overlapWarning ?? '', /PAR-1/);
  mock.behavior.completeTurn = true;

  // Separate worktree B also works cleanly alongside workspace tasks.
  const taskB = await service.taskRun({ task: 'P-B', action: 'takeover', worktree: canonB }, ctxB);
  assert.equal(taskB.worktree, canonB);

  // Single-agent reject records rework without spawning Codex.
  const revB = computeRevision(canonB, inspectWorkspace(canonB).headSha);
  const rej = await service.taskReview({
    task: 'P-B',
    expectedSeq: 0,
    verdict: 'reject',
    revision: revB.revision,
    worktree: canonB,
    issues: [{ expected: 'a', actual: 'b' }],
  }, ctxB);
  assert.equal(rej.status, 'rework_recorded');
  assert.equal(rej.fixes, 1);

  // Running timeout keeps task running in background without closing/retrying; shutdown cleans up cleanly.
  mock.behavior.completeTurn = false;
  const timed = await service.taskRun({
    task: 'P-B',
    action: 'implement',
    expectedSeq: rej.seq,
    worktree: canonB,
    waitSeconds: 0.05,
    goal: 'slow turn',
  }, ctxB);
  assert.equal(timed.status, 'running_timeout');
  assert.equal(timed.state, 'running');
  await service.shutdown();
});

test('bundled MCP stdio server (all 4 tools) and bundled local CLI work end-to-end', async (t) => {
  const repo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-e2e-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const rpc = JSON.parse(readFileSync(join(root, 'mcp_config.json'), 'utf8')).mcpServers.rpc;

  // Test bundled CLI subprocess directly.
  const cliPath = join(root, 'scripts/codebaton-cli.mjs');
  const cliEnv = { ...process.env, CODEBATON_DATA_DIR: dataDir };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [cliPath, ...args], { env: cliEnv, encoding: 'utf8' }));
  assert.match(cli('--help').usage, /codebaton/);
  assert.equal(cli('status', '--task', 'E2E-1', '--cwd', repo).state, 'unbound');
  const c1 = cli('takeover', '--task', 'E2E-1', '--actor', 'codex', '--cwd', repo);
  assert.equal(c1.seq, 0);
  const c2 = cli('takeover', '--task', 'E2E-1', '--actor', 'codex', '--expected-seq', '0', '--request-id', 'cli-dup', '--cwd', repo);
  assert.equal(c2.seq, 1);
  assert.equal(cli('takeover', '--task', 'E2E-1', '--actor', 'codex', '--expected-seq', '9', '--request-id', 'cli-dup', '--cwd', repo).status, 'duplicate');
  assert.equal(cli('review', '--task', 'E2E-1', '--actor', 'codex', '--expected-seq', '1', '--verdict', 'unverified', '--cwd', repo).status, 'unverified');
  assert.equal(cli('review', '--task', 'E2E-1', '--actor', 'codex', '--expected-seq', '2', '--verdict', 'close', '--cwd', repo).status, 'closed');
  assert.throws(() => execFileSync(process.execPath, [cliPath, 'unknown', '--task', 'E2E-1', '--cwd', repo], { env: cliEnv, stdio: 'pipe' }));

  // Test all 4 MCP tools through the bundled stdio server + native PreToolUse hook.
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'codebaton-e2e', version: '0.1.0' });
  const convId = randomUUID();
  const callWithHook = async (toolName, args) => {
    const hookOut = runHook({
      hookEventName: 'PreToolUse',
      toolCall: { name: `mcp_codebaton_rpc_${toolName}` },
      conversationId: convId,
      workspacePaths: [repo],
    });
    const res = await client.callTool({ name: toolName, arguments: { ...args, ...hookOut.overwrite } });
    assert.equal(res.isError, undefined);
    return JSON.parse(res.content[0].text);
  };
  try {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: rpc.args.map((x) => x.replace('${PLUGIN_ROOT}', root)),
      env: { ...rpc.env, CODEBATON_DATA_DIR: dataDir },
    });
    await client.connect(transport);
    const taken = await callWithHook('task_run', { task: 'MCP-1', action: 'takeover', goal: 'single-agent e2e' });
    assert.equal(taken.status, 'taken_over');
    const st = await callWithHook('task_status', { task: 'MCP-1' });
    assert.equal(st.writer, 'gemini');
    assert.equal(st.threadId, null);
    const paused = await callWithHook('task_pause', { task: 'MCP-1', expectedSeq: 0, reason: 'check pause' });
    assert.equal(paused.status, 'paused');
    const closed = await callWithHook('task_review', { task: 'MCP-1', expectedSeq: paused.seq, verdict: 'close' });
    assert.equal(closed.status, 'closed');
  } finally {
    await client.close();
  }
});

test('Scenario A: listCandidates discovers native Codex threads read-only, bind enters review with 0 turns, then reject/pass/close', async (t) => {
  const repo = initRepo(t);
  const otherRepo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-scena-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const mock = createMockCodex();

  const targetId = randomUUID();
  const otherId = randomUUID();
  const archivedId = randomUUID();
  const runningId = randomUUID();
  const turnDone = randomUUID();
  const turnRunning = randomUUID();

  mock.threads.set(targetId, { id: targetId, name: 'Codex native fix', cwd: repo, projectId: null, ephemeral: false, archived: false, updatedAt: 1700 });
  mock.turns.set(targetId, [{ id: turnDone, status: 'completed', items: [{ type: 'agentMessage', id: 'm1', text: 'fixed add' }] }]);
  mock.threads.set(otherId, { id: otherId, name: 'Other repo thread', cwd: otherRepo, projectId: null, ephemeral: false, archived: false });
  mock.threads.set(archivedId, { id: archivedId, name: 'Archived thread', cwd: repo, projectId: null, ephemeral: false, archived: true });
  mock.threads.set(runningId, { id: runningId, name: 'Still running', cwd: repo, projectId: null, ephemeral: false, archived: false });
  mock.turns.set(runningId, [{ id: turnRunning, status: 'inProgress', items: [] }]);

  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  // 1. Read-only listCandidates filters strictly to active non-ephemeral threads in repo.
  const discovery = await status(mock.makeClient(), dbPath, 'SCEN-A', ctx, { listCandidates: true });
  assert.equal(discovery.state, 'unbound');
  assert.deepEqual(discovery.candidates.map((c) => c.threadId).sort(), [runningId, targetId].sort());
  assert.equal(discovery.candidates.some((c) => c.threadId === otherId || c.threadId === archivedId), false);

  const service = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });

  // 2. Guardrails on bind: missing bindThreadId, archived thread, running thread, wrong cwd.
  await assert.rejects(service.taskRun({ task: 'SCEN-A', action: 'bind' }, ctx), /必须显式传入 bindThreadId/);
  await assert.rejects(service.taskRun({ task: 'SCEN-A', action: 'bind', bindThreadId: archivedId }, ctx), /已归档/);
  await assert.rejects(service.taskRun({ task: 'SCEN-A', action: 'bind', bindThreadId: runningId }, ctx), /运行中的轮次/);
  await assert.rejects(service.taskRun({ task: 'SCEN-A', action: 'bind', bindThreadId: otherId }, ctx), /工作目录.*不匹配/);

  // 3. Valid bind enters `review` directly with 0 Codex turns dispatched!
  writeFileSync(join(repo, 'sum.ts'), 'export const sum = (a: number, b: number) => a + b;\n');
  const bound = await service.taskRun({
    task: 'SCEN-A',
    action: 'bind',
    bindThreadId: targetId,
    requestId: 'bind-req-1',
  }, ctx);
  assert.equal(bound.status, 'bound_for_review');
  assert.equal(bound.state, 'review');
  assert.equal(bound.threadId, targetId);
  assert.equal(bound.turnId, turnDone);
  assert.equal(bound.projectId, null);
  assert.equal(bound.seq, 1);
  assert.equal(mock.calls.filter((c) => c.method === 'turn/start').length, 0);
  assert.equal(mock.calls.filter((c) => c.method === 'thread/start').length, 0);
  assert.equal(mock.calls.filter((c) => c.method === 'thread/resume').length, 0);

  // Idempotent duplicate bind returns duplicate without touching Codex.
  const dup = await service.taskRun({
    task: 'SCEN-A',
    action: 'bind',
    bindThreadId: targetId,
    expectedSeq: 99,
    requestId: 'bind-req-1',
  }, ctx);
  assert.equal(dup.status, 'duplicate');

  // 4. Reject bounces rework straight into the bound original Codex thread!
  const rw = await service.taskReview({
    task: 'SCEN-A',
    expectedSeq: bound.seq,
    verdict: 'reject',
    revision: bound.revision,
    turnId: bound.turnId,
    issues: [{ id: 'R1', expected: 'edge case covered', actual: 'missing negative test' }],
  }, ctx);
  assert.equal(rw.status, 'completed');
  assert.equal(rw.threadId, targetId);
  assert.equal(rw.fixes, 1);
  assert.equal(mock.calls.filter((c) => c.method === 'thread/start').length, 0);

  // 5. Independent pass succeeds (Gemini never wrote code), then close auto-archives!
  const passed = await service.taskReview({
    task: 'SCEN-A',
    expectedSeq: rw.seq,
    verdict: 'pass',
    revision: rw.revision,
    turnId: rw.turnId,
    reviewKind: 'independent',
    evidence: 'verified diff and tests',
  }, ctx);
  assert.equal(passed.status, 'passed');
  assert.equal(passed.reviewKind, 'independent');

  const closed = await service.taskReview({
    task: 'SCEN-A',
    expectedSeq: passed.seq,
    verdict: 'close',
  }, ctx);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.archivedThread, true);
});

test('CLI doctor checks macOS environment, Node version, Codex app-server login, and shared storage without leaking secrets', async (t) => {
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-doc-')));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));

  // Sync runCli rejects doctor with clear hint.
  assert.throws(() => runCli(['doctor']), /异步命令/);

  // Happy path with mocked Codex App Server client.
  const okReport = await runDoctor({
    home: fakeHome,
    env: { PATH: process.env.PATH, HOME: fakeHome },
    platform: 'darwin',
    nodeVersion: '22.22.3',
    createClient: () => ({
      async accountRead() { return { account: { type: 'chatgpt', email: 'private@example.com' } }; },
      getServerInfo() { return { codexBin: 'codex', userAgent: 'codex-test/0.180', running: true }; },
      async close() {},
    }),
  });
  assert.equal(okReport.ok, true);
  assert.equal(okReport.appServer.loggedIn, true);
  assert.equal(okReport.appServer.accountType, 'chatgpt');
  assert.equal(JSON.stringify(okReport).includes('private@example.com'), false);
  assert.equal(okReport.hints.length, 0);

  // Logged-out account + non-darwin + old node produce actionable hints.
  const warnReport = await runDoctor({
    home: fakeHome,
    env: { PATH: process.env.PATH, HOME: fakeHome },
    platform: 'linux',
    nodeVersion: '20.11.0',
    createClient: () => ({
      async accountRead() { return { account: null }; },
      getServerInfo() { return { codexBin: 'codex', running: true }; },
      async close() {},
    }),
  });
  assert.equal(warnReport.ok, false);
  assert.equal(warnReport.node.ok, false);
  assert.equal(warnReport.hints.some((h) => h.includes('macOS')), true);
  assert.equal(warnReport.hints.some((h) => h.includes('22.18')), true);
  assert.equal(warnReport.hints.some((h) => h.includes('登录')), true);

  // App Server failure degrades cleanly with hint.
  const errReport = await runDoctor({
    home: fakeHome,
    env: { PATH: process.env.PATH, HOME: fakeHome },
    platform: 'darwin',
    nodeVersion: '22.22.3',
    createClient: () => ({
      async accountRead() { throw Error('rpc unreachable'); },
      getServerInfo() { return { codexBin: 'codex', running: false }; },
      async close() {},
    }),
  });
  assert.equal(errReport.ok, false);
  assert.equal(errReport.appServer.connected, false);
  assert.match(errReport.appServer.error, /rpc unreachable/);

  // Bundled CLI doctor --offline runs cleanly as a subprocess.
  const cliPath = join(root, 'scripts/codebaton-cli.mjs');
  const out = JSON.parse(execFileSync(process.execPath, [cliPath, 'doctor', '--offline'], {
    env: { PATH: process.env.PATH, HOME: fakeHome },
    encoding: 'utf8',
  }));
  assert.equal(out.ok, true);
  assert.equal(out.appServer.checked, false);
  assert.equal(out.storage.dbExists, false);
});

test('pack.mjs produces a clean runtime zip and install.sh installs from both local repo and zip', (t) => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-inst-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  execFileSync(process.execPath, [join(root, 'scripts/pack.mjs')], { cwd: root, stdio: 'pipe' });
  const pkgVersion = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8')).version;
  const zipPath = join(root, `dist/codebaton-v${pkgVersion}.zip`);
  const entries = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' }).trim().split('\n');
  assert.equal(entries.includes('codebaton/plugin.json'), true);
  assert.equal(entries.includes('codebaton/install.sh'), true);
  assert.equal(entries.includes('codebaton/assets/codex-panel.html'), true);
  assert.equal(entries.includes('codebaton/scripts/codebaton.mjs'), true);
  assert.equal(entries.includes('codebaton/scripts/codebaton-cli.mjs'), true);
  assert.equal(entries.some((e) => e.includes('node_modules') || e.includes('/src/') || e.includes('/tests/')), false);

  // Install from local directory into isolated destination.
  const destLocal = join(scratch, 'installed-local');
  execFileSync('bash', [join(root, 'install.sh'), '--dest', destLocal, '--no-doctor'], { cwd: root, stdio: 'pipe' });
  assert.equal(JSON.parse(readFileSync(join(destLocal, 'plugin.json'), 'utf8')).name, 'codebaton');
  assert.equal(readFileSync(join(destLocal, 'mcp_config.json'), 'utf8'), readFileSync(join(root, 'mcp_config.json'), 'utf8'));
  assert(readFileSync(join(destLocal, 'assets/codex-panel.html'), 'utf8').includes('ui/initialize'));

  // Install from zip into isolated destination and run doctor --offline against installed CLI.
  const destZip = join(scratch, 'installed-zip');
  execFileSync('bash', [join(root, 'install.sh'), '--from', zipPath, '--dest', destZip, '--no-doctor'], { cwd: scratch, stdio: 'pipe' });
  assert(readFileSync(join(destZip, 'assets/codex-panel.html'), 'utf8').includes('ui/initialize'));
  const doc = JSON.parse(execFileSync(process.execPath, [join(destZip, 'scripts/codebaton-cli.mjs'), 'doctor', '--offline'], {
    env: { PATH: process.env.PATH, HOME: scratch },
    encoding: 'utf8',
  }));
  assert.equal(doc.ok, true);
});

test('read-only summaryTurns, enriched command metadata, and CLI watch never acquire Codex writer lock', async (t) => {
  const repo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-watch-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const env = { ...process.env, CODEBATON_DATA_DIR: dataDir };
  const mock = createMockCodex();
  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  // parseWatchArgs validation and sync runCli guard.
  assert.throws(() => runCli(['watch']), /异步命令/);
  assert.throws(() => parseWatchArgs([]), /--task/);
  assert.throws(() => parseWatchArgs(['--task', 'W-1', '--turns', '0']), /1 到 10/);
  assert.throws(() => parseWatchArgs(['--task', 'W-1', '--interval', '60']), /1 到 30/);
  const parsed = parseWatchArgs(['--task', 'W-1', '--turns', '4', '--interval', '3', '--once', '--json']);
  assert.deepEqual(parsed, { task: 'W-1', cwd: undefined, turns: 4, intervalMs: 3000, once: true, json: true });

  // Unbound watch never spawns Codex and formats cleanly.
  let spawned = 0;
  const unboundChunks = [];
  const unboundSnap = await runWatch({
    task: 'W-1',
    cwd: repo,
    once: true,
    env,
    createClient: () => { spawned++; return mock.makeClient(); },
    write: (c) => unboundChunks.push(c),
  });
  assert.equal(unboundSnap.state, 'unbound');
  assert.equal(spawned, 0);
  assert.match(unboundChunks.join(''), /未绑定/);

  // Single-agent task watch never spawns Codex.
  runCli(['takeover', '--task', 'W-SOLO', '--actor', 'codex', '--cwd', repo], env);
  const soloChunks = [];
  const soloSnap = await runWatch({
    task: 'W-SOLO',
    cwd: repo,
    once: true,
    env,
    createClient: () => { spawned++; return mock.makeClient(); },
    write: (c) => soloChunks.push(c),
  });
  assert.equal(soloSnap.threadId, null);
  assert.equal(spawned, 0);
  assert.match(soloChunks.join(''), /单端任务/);
  runCli(['review', '--task', 'W-SOLO', '--actor', 'codex', '--expected-seq', '0', '--verdict', 'close', '--cwd', repo], env);

  // Bind an existing thread with 3 rich turns (durationMs, long outputTail, error, fileChange).
  const threadId = randomUUID();
  const t1 = randomUUID();
  const t2 = randomUUID();
  const t3 = randomUUID();
  const longOutput = `${'x'.repeat(350)}TAIL_MARKER_OK`;
  mock.threads.set(threadId, { id: threadId, name: 'Watch target', cwd: repo, projectId: null, ephemeral: false, archived: false });
  mock.turns.set(threadId, [
    {
      id: t1,
      status: 'completed',
      items: [
        { type: 'userMessage', id: 'u1', text: 'First analyze step' },
        { type: 'commandExecution', id: 'c1', command: 'git status', status: 'completed', exitCode: 0, durationMs: 120, aggregatedOutput: 'clean' },
        { type: 'agentMessage', id: 'a1', text: 'Analysis complete.' },
      ],
    },
    {
      id: t2,
      status: 'failed',
      error: { message: 'lint failed' },
      items: [
        { type: 'userMessage', id: 'u2', text: 'Second implement step' },
        { type: 'commandExecution', id: 'c2', command: 'npm test', status: 'failed', exitCode: 1, durationMs: 2450, aggregatedOutput: longOutput },
        { type: 'fileChange', id: 'f2', changes: [{ path: 'sum.ts', kind: 'update' }] },
      ],
    },
    {
      id: t3,
      status: 'inProgress',
      items: [
        { type: 'userMessage', id: 'u3', text: 'Fix lint error' },
        { type: 'commandExecution', id: 'c3', command: 'npm run build', status: 'inProgress', exitCode: null },
      ],
    },
  ]);

  // First bind t1..t2 while t3 is temporarily completed, then flip t3 to inProgress for live watch test.
  mock.turns.get(threadId)[2].status = 'completed';
  const service = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  const bound = await service.taskRun({ task: 'W-1', action: 'bind', bindThreadId: threadId }, ctx);
  assert.equal(bound.status, 'bound_for_review');
  mock.calls.length = 0;

  // status(includeSummary=true, summaryTurns=3) returns chronological recentTurns + rich command fields without thread/resume.
  const st = await status(mock.makeClient(), dbPath, 'W-1', ctx, { includeSummary: true, summaryTurns: 3 });
  assert.equal(st.recentTurns.length, 3);
  assert.deepEqual(st.recentTurns.map((x) => x.turnId), [t1, t2, t3]);
  assert.equal(st.recentTurns[0].userPrompt, 'First analyze step');
  assert.equal(st.recentTurns[0].commands[0].durationMs, 120);
  assert.equal(st.recentTurns[0].commands[0].outputTail, 'clean');
  assert.equal(st.recentTurns[1].commands[0].durationMs, 2450);
  assert.match(st.recentTurns[1].commands[0].outputTail, /^….*TAIL_MARKER_OK$/);
  assert.equal(st.recentTurns[1].error, 'lint failed');
  assert.equal(mock.calls.some((c) => c.method === 'thread/resume'), false);

  // Continuous runWatch polls, skips duplicate frames, emits update on change, and never calls thread/resume.
  mock.turns.get(threadId)[2].status = 'inProgress';
  const liveChunks = [];
  let pollCount = 0;
  const watchSnap = await runWatch({
    task: 'W-1',
    cwd: repo,
    turns: 3,
    intervalMs: 50,
    maxIterations: 3,
    env,
    createClient: () => {
      const base = mock.makeClient();
      return {
        ...base,
        async threadTurnsList(p) {
          pollCount++;
          if (pollCount === 3) {
            mock.turns.get(threadId)[2].status = 'completed';
            mock.turns.get(threadId)[2].items.push({ type: 'agentMessage', id: 'a3', text: 'All green now.' });
          }
          return base.threadTurnsList(p);
        },
      };
    },
    write: (c) => liveChunks.push(c),
  });
  assert.equal(watchSnap.turnStatus, 'completed');
  // Iteration 1 wrote initial frame, iteration 2 was identical (deduped), iteration 3 emitted update!
  assert.equal(liveChunks.length, 2);
  assert.match(liveChunks[0], /纯只读监控，不占写锁/);
  assert.match(liveChunks[0], /TAIL_MARKER_OK/);
  assert.match(liveChunks[1], /更新/);
  assert.match(liveChunks[1], /All green now\./);
  assert.equal(mock.calls.some((c) => c.method === 'thread/resume'), false);

  // JSON watch mode & RPC error resilience.
  const jsonChunks = [];
  const errSnap = await runWatch({
    task: 'W-1',
    cwd: repo,
    once: true,
    json: true,
    env,
    createClient: () => ({
      async threadRead() { throw Error('mock rpc down'); },
      async threadTurnsList() { throw Error('mock rpc down'); },
      async close() {},
    }),
    write: (c) => jsonChunks.push(c),
  });
  assert.match(errSnap.error, /mock rpc down/);
  assert.equal(JSON.parse(jsonChunks.join('')).error, 'mock rpc down');
  assert.match(formatWatchSnapshot(errSnap), /读取提示：mock rpc down/);

  // Bundled CLI subprocess watch --once --json on unbound task works end-to-end.
  const cliPath = join(root, 'scripts/codebaton-cli.mjs');
  const subOut = JSON.parse(execFileSync(process.execPath, [cliPath, 'watch', '--task', 'UNBOUND-W', '--cwd', repo, '--once', '--json'], {
    env,
    encoding: 'utf8',
  }));
  assert.equal(subOut.state, 'unbound');
});

test('P0-1 & P0-2: running_timeout keeps hosted turn alive until task_status converges; pause handles thread-not-found & already-stopped idempotently', async (t) => {
  const repo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-p0-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const mock = createMockCodex();
  const service = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  t.after(() => service.shutdown());
  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  // 1. P0-1: Turn completes AFTER waitSeconds expires -> must NOT close client or interrupt turn!
  mock.behavior.completeTurn = true;
  mock.behavior.completeDelayMs = 200;
  mock.behavior.onTurnStart = () => {
    writeFileSync(join(repo, 'sum.ts'), 'export const sum = (a: number, b: number) => a + b;\n');
  };
  const closesBefore = mock.calls.filter((c) => c.method === 'client/close').length;
  const timed = await service.taskRun({
    task: 'BG-1',
    action: 'implement',
    goal: 'long running background edit',
    waitSeconds: 0.05,
  }, ctx);
  assert.equal(timed.status, 'running_timeout');
  assert.equal(timed.state, 'running');
  assert.match(timed.nextAction, /task_status/);
  // Client stayed open while turn is running in background!
  assert.equal(mock.calls.filter((c) => c.method === 'client/close').length, closesBefore);

  // taskStatus(waitSeconds=2) waits on hosted turn and returns converged review state + closes client!
  const converged = await service.taskStatus({ task: 'BG-1', waitSeconds: 2, includeSummary: true }, ctx);
  assert.equal(converged.state, 'review');
  assert.equal(converged.writer, null);
  assert.equal(converged.reconciled, true);
  assert.equal(converged.revisionChanged, false);
  assert.equal(mock.calls.filter((c) => c.method === 'client/close').length > closesBefore, true);

  // 2. P0-2A: Simulated restart while DB says state='running', Codex turn already 'interrupted' -> task_status auto-reconciles!
  mock.behavior.completeTurn = false;
  mock.behavior.onTurnStart = null;
  const serviceA = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  const r2 = await serviceA.taskRun({
    task: 'BG-1',
    action: 'resume',
    expectedSeq: converged.seq,
    waitSeconds: 0,
    goal: 'interrupted turn',
  }, ctx);
  assert.equal(r2.status, 'running');
  // Mark Codex turn interrupted externally and query via a fresh service instance (simulating MCP restart).
  mock.turns.get(r2.threadId).at(-1).status = 'interrupted';
  const serviceB = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  const autoReconciled = await serviceB.taskStatus({ task: 'BG-1', includeSummary: true }, ctx);
  assert.equal(autoReconciled.state, 'paused');
  assert.equal(autoReconciled.writer, null);
  assert.equal(autoReconciled.reconciled, true);
  assert.match(autoReconciled.nextAction, /expectedSeq/);
  await serviceA.shutdown();

  // 3. P0-2B: task_pause with explicit turnId on already-stopped turn OR thread-not-found succeeds idempotently without leaving pendingRun!
  mock.behavior.completeTurn = false;
  const r3 = await serviceB.taskRun({
    task: 'BG-1',
    action: 'resume',
    expectedSeq: autoReconciled.seq,
    waitSeconds: 0,
    goal: 'stale interrupt test',
  }, ctx);
  // Fresh serviceC (not hosting the turn) where turn is still marked inProgress in mock, and turnInterrupt throws thread not found while turn becomes interrupted.
  const serviceC = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  mock.behavior.interruptError = 'codex RPC turn/interrupt error (-32600): thread not found: ' + r3.threadId;
  // First test already-stopped turn with explicit turnId -> skips turnInterrupt completely!
  mock.turns.get(r3.threadId).at(-1).status = 'interrupted';
  const pauseAlreadyStopped = await serviceC.taskPause({
    task: 'BG-1',
    expectedSeq: r3.seq,
    turnId: r3.turnId,
  }, ctx);
  assert.equal(pauseAlreadyStopped.status, 'paused');
  assert.equal(pauseAlreadyStopped.confirmedStopped, true);

  // Immediately resume after pause -> MUST NOT fail with needs_inspection!
  mock.behavior.interruptError = null;
  mock.behavior.completeTurn = true;
  mock.behavior.completeDelayMs = 15;
  const resumedAfterPause = await serviceC.taskRun({
    task: 'BG-1',
    action: 'resume',
    expectedSeq: pauseAlreadyStopped.seq,
    goal: 'clean resume after idempotent pause',
  }, ctx);
  assert.equal(resumedAfterPause.status, 'completed');
  assert.equal(resumedAfterPause.state, 'review');

  // Also test active turn where turnInterrupt throws 'thread not found' right as turn stops -> idempotent paused!
  mock.behavior.completeTurn = false;
  const r4 = await serviceC.taskRun({
    task: 'BG-1',
    action: 'resume',
    expectedSeq: resumedAfterPause.seq,
    waitSeconds: 0,
    goal: 'race interrupt',
  }, ctx);
  const serviceD = new CodeBatonService({
    dbPath,
    createClient: () => {
      const base = mock.makeClient();
      return {
        ...base,
        async turnInterrupt() {
          mock.turns.get(r4.threadId).at(-1).status = 'interrupted';
          throw Error('codex RPC turn/interrupt error (-32600): thread not found: ' + r4.threadId);
        },
      };
    },
    pollIntervalMs: 20,
  });
  const pauseRace = await serviceD.taskPause({
    task: 'BG-1',
    expectedSeq: r4.seq,
    turnId: r4.turnId,
  }, ctx);
  assert.equal(pauseRace.status, 'paused');
  assert.equal(pauseRace.confirmedStopped, true);
  await serviceB.shutdown();
  await serviceC.shutdown();
});

test('P1-1, P1-2, P2-1 & P2-2: extraWritablePaths + networkAccess + revision coverage, reject conflict rollback/replay, includeBrief & tail-preserving summary', async (t) => {
  const repo = initRepo(t);
  const sibling = initRepo(t);
  const siblingPkg = join(sibling, 'pkg');
  mkdirSync(siblingPkg, { recursive: true });
  writeFileSync(join(siblingPkg, 'helper.go'), 'package pkg\n');
  execFileSync('git', ['add', '.'], { cwd: sibling });
  execFileSync('git', ['commit', '-q', '-m', 'add pkg'], { cwd: sibling });

  // Create gitignored artifacts dir inside main repo.
  writeFileSync(join(repo, '.gitignore'), 'artifacts/\n');
  execFileSync('git', ['add', '.gitignore'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'ignore artifacts'], { cwd: repo });
  const artifactsDir = join(repo, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  writeFileSync(join(artifactsDir, 'design.md'), 'v1\n');

  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-p12-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const mock = createMockCodex();
  const service = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  // Guardrail rejects dangerous roots like '/' and homedir.
  await assert.rejects(service.taskRun({ task: 'X-BAD', action: 'analyze', extraWritablePaths: ['/'] }, ctx), /系统根目录/);
  await assert.rejects(service.taskRun({ task: 'X-BAD', action: 'analyze', extraWritablePaths: [homedir()] }, ctx), /用户主目录/);

  // 1. P1-1: extraWritablePaths & networkAccess persisted, enforced in sandboxPolicy, and surfaced in sandbox capabilities!
  const impl = await service.taskRun({
    task: 'CROSS-1',
    action: 'implement',
    goal: 'edit sibling repo and run localhost tests',
    extraWritablePaths: [siblingPkg, artifactsDir],
    networkAccess: true,
  }, ctx);
  assert.equal(impl.status, 'completed');
  assert.equal(impl.state, 'review');
  assert.equal(impl.sandbox.networkAccess, true);
  assert.equal(impl.sandbox.loopbackBindAllowed, true);
  assert.deepEqual(impl.sandbox.extraWritablePaths, [artifactsDir, siblingPkg].sort());
  const turnStartCall = mock.calls.find((c) => c.method === 'turn/start');
  assert.equal(turnStartCall.params.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(turnStartCall.params.sandboxPolicy.networkAccess, true);
  assert.equal(turnStartCall.params.sandboxPolicy.writableRoots.includes(siblingPkg), true);
  assert.equal(turnStartCall.params.sandboxPolicy.writableRoots.includes(artifactsDir), true);

  // Modifying sibling repo OR gitignored artifacts MUST invalidate revision!
  writeFileSync(join(siblingPkg, 'helper.go'), 'package pkg\n// modified\n');
  const stSibling = await service.taskStatus({ task: 'CROSS-1' }, ctx);
  assert.equal(stSibling.revisionChanged, true);
  await assert.rejects(service.taskReview({
    task: 'CROSS-1',
    expectedSeq: impl.seq,
    verdict: 'pass',
    revision: impl.revision,
    turnId: impl.turnId,
  }, ctx), /代码版本已变化/);
  writeFileSync(join(siblingPkg, 'helper.go'), 'package pkg\n');

  writeFileSync(join(artifactsDir, 'design.md'), 'v2 updated\n');
  const stArtifacts = await service.taskStatus({ task: 'CROSS-1' }, ctx);
  assert.equal(stArtifacts.revisionChanged, true);
  writeFileSync(join(artifactsDir, 'design.md'), 'v1\n');
  assert.equal((await service.taskStatus({ task: 'CROSS-1' }, ctx)).revisionChanged, false);

  // 2. P1-2: reject hitting active_writer_conflict MUST NOT consume fixes, keeps state='review', and saves issues for one-click replay!
  mock.behavior.resumeError = `thread/resume: thread ${impl.threadId} already has an active writer`;
  const issues = [{ id: 'P0-1', location: 'pkg/helper.go', expected: 'fix bug', actual: 'buggy' }];
  const rejBlocked = await service.taskReview({
    task: 'CROSS-1',
    expectedSeq: impl.seq,
    verdict: 'reject',
    revision: impl.revision,
    turnId: impl.turnId,
    issues,
  }, ctx);
  assert.equal(rejBlocked.status, 'active_writer_conflict');
  assert.equal(rejBlocked.fixes, 0);
  assert.equal(rejBlocked.state, 'review');
  assert.deepEqual(rejBlocked.pendingIssues, issues);
  assert.match(rejBlocked.nextAction, /未消耗返工次数/);

  // Release lock and retry reject WITHOUT re-supplying issues -> replays saved issues and increments fixes to 1!
  mock.behavior.resumeError = null;
  const rejReplay = await service.taskReview({
    task: 'CROSS-1',
    expectedSeq: rejBlocked.seq,
    verdict: 'reject',
    revision: impl.revision,
    turnId: impl.turnId,
  }, ctx);
  assert.equal(rejReplay.status, 'completed');
  assert.equal(rejReplay.fixes, 1);
  const fixTurnCall = mock.calls.filter((c) => c.method === 'turn/start').at(-1);
  assert.match(fixTurnCall.params.input[0].text, /P0-1/);
  assert.equal(fixTurnCall.params.sandboxPolicy.networkAccess, true);

  // 3. P2-1 & P2-2: includeBrief defaults false, true returns brief; long agentSummary preserves final conclusion tail!
  const longAgent = `START_HEADER\n${'middle '.repeat(1200)}\nFINAL_VERIFICATION_TABLE_ALL_69_PASS`;
  mock.turns.get(impl.threadId).at(-1).items = [{ type: 'agentMessage', id: 'long1', text: longAgent }];
  const stDefault = await service.taskStatus({ task: 'CROSS-1', includeSummary: true }, ctx);
  assert.equal(stDefault.brief, undefined);
  assert.match(stDefault.lastTurnSummary.agentSummary, /^START_HEADER/);
  assert.match(stDefault.lastTurnSummary.agentSummary, /FINAL_VERIFICATION_TABLE_ALL_69_PASS$/);
  assert.match(stDefault.lastTurnSummary.agentSummary, /已保留结尾完整结论/);
  const stWithBrief = await service.taskStatus({ task: 'CROSS-1', includeSummary: true, includeBrief: true }, ctx);
  assert.match(stWithBrief.brief, /edit sibling repo/);
});

test('Feedback-2: progress-refreshing idle watchdog, max-duration ceiling, live activity telemetry, and default effort inheritance', async (t) => {
  const repo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-fb2-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const mock = createMockCodex();
  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  // 1. Effort inheritance across listCandidates -> bind -> status -> resume (omitted) -> resume ("inherit") -> reject (omitted) -> explicit override!
  const nativeId = randomUUID();
  const t0 = randomUUID();
  mock.threads.set(nativeId, {
    id: nativeId,
    name: 'High-effort session',
    cwd: repo,
    projectId: null,
    reasoningEffort: 'high',
    ephemeral: false,
    archived: false,
  });
  mock.turns.set(nativeId, [{ id: t0, status: 'completed', items: [{ type: 'agentMessage', id: 'm0', text: 'initial' }] }]);

  const service = new CodeBatonService({
    dbPath,
    createClient: mock.makeClient,
    pollIntervalMs: 20,
    idleTimeoutMs: 220,
    maxTurnDurationMs: 2000,
  });
  t.after(() => service.shutdown());

  const cand = await service.taskStatus({ task: 'EFF-1', listCandidates: true }, ctx);
  assert.equal(cand.candidates[0].reasoningEffort, 'high');

  const bound = await service.taskRun({ task: 'EFF-1', action: 'bind', bindThreadId: nativeId }, ctx);
  assert.equal(bound.threadEffort, 'high');
  assert.equal(bound.effectiveEffort, 'high');

  const stBound = await service.taskStatus({ task: 'EFF-1' }, ctx);
  assert.equal(stBound.threadEffort, 'high');
  assert.equal(stBound.effectiveEffort, 'high');

  // Resume omitting effort -> turn/start MUST omit effort field and report effectiveEffort='high'.
  const rOmit = await service.taskRun({ task: 'EFF-1', action: 'resume', expectedSeq: bound.seq, goal: 'keep high' }, ctx);
  assert.equal(rOmit.threadEffort, 'high');
  assert.equal(rOmit.effectiveEffort, 'high');
  const ts1 = mock.calls.filter((c) => c.method === 'turn/start').at(-1);
  assert.equal('effort' in ts1.params, false);

  // Resume with effort='inherit' -> MUST also omit effort field on turn/start!
  const rInherit = await service.taskRun({ task: 'EFF-1', action: 'resume', expectedSeq: rOmit.seq, effort: 'inherit', goal: 'explicit inherit' }, ctx);
  assert.equal(rInherit.threadEffort, 'high');
  assert.equal(rInherit.effectiveEffort, 'high');
  const ts2 = mock.calls.filter((c) => c.method === 'turn/start').at(-1);
  assert.equal('effort' in ts2.params, false);

  // Reject omitting effort -> inherits 'high'.
  const rRej = await service.taskReview({
    task: 'EFF-1',
    expectedSeq: rInherit.seq,
    verdict: 'reject',
    revision: rInherit.revision,
    turnId: rInherit.turnId,
    issues: [{ expected: 'a', actual: 'b' }],
  }, ctx);
  assert.equal(rRej.threadEffort, 'high');
  assert.equal(rRej.effectiveEffort, 'high');
  const ts3 = mock.calls.filter((c) => c.method === 'turn/start').at(-1);
  assert.equal('effort' in ts3.params, false);

  // Explicit override effort='xhigh' -> sends effort='xhigh' and updates thread effort!
  const rOver = await service.taskRun({ task: 'EFF-1', action: 'resume', expectedSeq: rRej.seq, effort: 'xhigh', goal: 'upgrade' }, ctx);
  assert.equal(rOver.threadEffort, 'high');
  assert.equal(rOver.effectiveEffort, 'xhigh');
  const ts4 = mock.calls.filter((c) => c.method === 'turn/start').at(-1);
  assert.equal(ts4.params.effort, 'xhigh');

  // 2. Progress-refreshing idle watchdog: continuous Codex progress events keep turn alive PAST idleTimeoutMs (220ms)!
  mock.behavior.completeTurn = false;
  const rActive = await service.taskRun({
    task: 'EFF-1',
    action: 'resume',
    expectedSeq: rOver.seq,
    waitSeconds: 0.04,
    goal: 'steady long build',
  }, ctx);
  assert.equal(rActive.status, 'running_timeout');
  assert.equal(typeof rActive.lastActivityAt, 'string');
  assert.equal(typeof rActive.idleSeconds, 'number');
  assert.equal(rActive.effectiveEffort, 'xhigh');

  // Stream real progress events every 70ms for ~350ms (> 220ms idleTimeoutMs!)
  const interruptsBefore = mock.calls.filter((c) => c.method === 'turn/interrupt').length;
  mock.emitNotification('item/started', {
    threadId: nativeId,
    item: { type: 'commandExecution', command: 'go test -race ./...' },
  });
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 75));
    mock.emitNotification('item/commandExecution/outputDelta', { threadId: nativeId, delta: `ok ${i}\n` });
  }
  const stLive = await service.taskStatus({ task: 'EFF-1' }, ctx);
  assert.equal(stLive.state, 'running');
  assert.equal(stLive.latestActivity, 'command output: go test -race ./...');
  assert.equal(stLive.activityCount >= 5, true);
  assert.equal(mock.calls.filter((c) => c.method === 'turn/interrupt').length, interruptsBefore);

  // Complete turn cleanly after refreshing idle timeout!
  const activeTurn = mock.turns.get(nativeId).at(-1);
  activeTurn.status = 'completed';
  mock.emitNotification('turn/completed', { threadId: nativeId, turn: activeTurn });
  const stDone = await service.taskStatus({ task: 'EFF-1', waitSeconds: 1 }, ctx);
  assert.equal(stDone.state, 'review');

  // 3. Truly stalled turn (zero progress, only global non-progress noise) triggers idle watchdog auto-interrupt!
  const rStalled = await service.taskRun({
    task: 'EFF-1',
    action: 'resume',
    expectedSeq: stDone.seq,
    waitSeconds: 0,
    goal: 'stalled turn',
  }, ctx);
  assert.equal(rStalled.status, 'running');
  const interruptsBeforeStall = mock.calls.filter((c) => c.method === 'turn/interrupt').length;
  // Emit global non-progress noise -> must NOT reset idle timer!
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 85));
    mock.emitNotification('account/rateLimits/updated', { remaining: 100 });
  }
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(mock.calls.filter((c) => c.method === 'turn/interrupt').length > interruptsBeforeStall, true);
  const stAfterStall = await service.taskStatus({ task: 'EFF-1' }, ctx);
  assert.equal(stAfterStall.state, 'paused');
  assert.equal(stAfterStall.writer, null);
  assert.equal(stAfterStall.turnStatus, 'interrupted');

  // 4. Max total turn duration safety ceiling interrupts even if deltas keep streaming!
  const cappedService = new CodeBatonService({
    dbPath,
    createClient: mock.makeClient,
    pollIntervalMs: 20,
    idleTimeoutMs: 5000,
    maxTurnDurationMs: 200,
  });
  t.after(() => cappedService.shutdown());
  const rCap = await cappedService.taskRun({
    task: 'EFF-1',
    action: 'resume',
    expectedSeq: stAfterStall.seq,
    waitSeconds: 0,
    goal: 'runaway infinite loop',
  }, ctx);
  assert.equal(rCap.status, 'running');
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 50));
    mock.emitNotification('item/agentMessage/delta', { threadId: nativeId, delta: '.' });
  }
  await new Promise((r) => setTimeout(r, 80));
  const stAfterCap = await cappedService.taskStatus({ task: 'EFF-1' }, ctx);
  assert.equal(stAfterCap.state, 'paused');
  assert.equal(stAfterCap.turnStatus, 'interrupted');
});

test('Feedback-3 P0-1, P0-2, P0-3: never-started crash guard, watchdog interrupt timeout/error convergence, and unhandled-rejection immunity', async (t) => {
  const repo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-fb3-p0-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const mock = createMockCodex();
  const ctx = { conversationId: randomUUID(), workspacePaths: [repo] };

  // 1. P0-1: Task has last_turn=T1 (completed), then seq=1 fix reserves running with turn_id=NULL and crashes before turnStart!
  const tid = randomUUID();
  const t1 = randomUUID();
  mock.threads.set(tid, { id: tid, cwd: repo, projectId: null, reasoningEffort: 'high', ephemeral: false });
  mock.turns.set(tid, [{ id: t1, status: 'completed', items: [{ type: 'agentMessage', id: 'm1', text: 'old turn' }] }]);

  const store = TaskStore.open(dbPath);
  const ws = inspectWorkspace(repo);
  store.createTask({
    repo: ws.repo,
    task: 'CRASH-1',
    title: 'Crash before turnStart',
    gemini_id: ctx.conversationId,
    thread_id: tid,
    worktree: ws.worktree,
    branch: ws.branch,
    base_sha: ws.headSha,
    state: 'review',
    last_turn: t1,
    revision: computeRevision(ws.worktree, ws.headSha).revision,
  });
  store.reserveRun({
    repo: ws.repo,
    task: 'CRASH-1',
    expectedSeq: 0,
    requestId: 'crash-fix-req',
    actor: 'codex',
    action: 'fix',
    writer: 'codex',
    nextState: 'running',
    patch: { fixes: 1 },
  });
  store.close();

  const freshSvc = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  const rec = await freshSvc.taskStatus({ task: 'CRASH-1' }, ctx);
  // MUST NOT falsely promote never-started seq=1 to 'review', and MUST roll back fixes 1 -> 0!
  assert.equal(rec.state, 'paused');
  assert.equal(rec.writer, null);
  assert.equal(rec.fixes, 0);
  assert.equal(rec.lastRunStatus, 'unverified');
  assert.match(rec.lastRunSummary, /turn\/start 完成前/);

  // 2. P0-2A: Watchdog triggers while turnInterrupt succeeds but turn stays stuck 'inProgress' past interruptTimeoutMs -> must still converge DB to paused!
  const svcTimeout = new CodeBatonService({
    dbPath,
    createClient: mock.makeClient,
    pollIntervalMs: 20,
    idleTimeoutMs: 120,
    interruptTimeoutMs: 90,
  });
  t.after(() => svcTimeout.shutdown());
  const cleared = await svcTimeout.taskPause({ task: 'CRASH-1', expectedSeq: rec.seq }, ctx);
  mock.behavior.completeTurn = false;
  mock.behavior.interruptClearsActive = false;
  const rStuck = await svcTimeout.taskRun({
    task: 'CRASH-1',
    action: 'resume',
    expectedSeq: cleared.seq,
    waitSeconds: 0,
    goal: 'refuses interrupt',
  }, ctx);
  assert.equal(rStuck.status, 'running');
  const stAfterForced = await svcTimeout.taskStatus({ task: 'CRASH-1', waitSeconds: 2 }, ctx);
  assert.equal(stAfterForced.state, 'paused');
  assert.equal(stAfterForced.writer, null);
  assert.equal(stAfterForced.lastRunStatus, 'interrupted');
  assert.match(stAfterForced.lastRunSummary, /看门狗已自动中断/);

  // 3. P0-2B: Watchdog triggers while turnInterrupt throws RPC pipe error -> must still forcibly converge DB and clean activeTurns!
  mock.turns.get(tid).at(-1).status = 'interrupted';
  mock.behavior.interruptError = 'RPC broken pipe';
  const rPipe = await svcTimeout.taskRun({
    task: 'CRASH-1',
    action: 'resume',
    expectedSeq: stAfterForced.seq,
    waitSeconds: 0,
    goal: 'interrupt rpc error',
  }, ctx);
  assert.equal(rPipe.status, 'running');
  assert.equal(rPipe.seq, stAfterForced.seq + 1);
  const stAfterPipe = await svcTimeout.taskStatus({ task: 'CRASH-1', waitSeconds: 2 }, ctx);
  assert.equal(stAfterPipe.state, 'paused');
  assert.equal(stAfterPipe.writer, null);
  assert.equal(stAfterPipe.lastRunStatus, 'interrupted');
  assert.match(stAfterPipe.lastRunSummary, /RPC broken pipe/);
  mock.behavior.interruptError = null;
  mock.behavior.interruptClearsActive = true;

  // 4. P0-3: Background finalization error inside donePromise MUST NOT cause UnhandledPromiseRejection!
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const badDbDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-p03-')));
  t.after(() => rmSync(badDbDir, { recursive: true, force: true }));
  const badDbPath = join(badDbDir, 'bridge.sqlite');
  const svcP03 = new CodeBatonService({ dbPath: badDbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  mock.behavior.completeTurn = false;
  const rBg = await svcP03.taskRun({ task: 'BG-ERR', action: 'analyze', waitSeconds: 0, goal: 'crash bg store' }, ctx);
  rmSync(badDbPath, { force: true });
  mkdirSync(badDbPath);
  const bgTurn = mock.turns.get(rBg.threadId).at(-1);
  bgTurn.status = 'completed';
  mock.emitNotification('turn/completed', { threadId: rBg.threadId, turn: bgTurn });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(unhandled, null);
});

test('Feedback-3 P1-1..P1-5, P1-7 & P2-1..P2-4: read-only status isolation, Desktop re-review, monorepo subdir, silent cmd watchdog, pre-turnStart rollback, sensitive path block & closed guard', async (t) => {
  const repo = initRepo(t);
  const subApp = join(repo, 'packages', 'app');
  mkdirSync(subApp, { recursive: true });
  writeFileSync(join(subApp, 'index.ts'), 'export const v = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'add monorepo subdir'], { cwd: repo });

  const sibling = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-fb3-p1-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const env = { ...process.env, CODEBATON_DATA_DIR: dataDir };
  const mock = createMockCodex();

  let clientSeq = 0;
  const clientReadClients = [];
  const createTrackedClient = () => {
    const cid = ++clientSeq;
    const base = mock.makeClient();
    return {
      ...base,
      async threadRead(p) {
        clientReadClients.push(cid);
        return base.threadRead(p);
      },
    };
  };

  // 1. P1-3: Monorepo subdirectory workspace -> sandbox stays scoped to subApp (NOT parent repo!), and taskStatus finds it!
  const subCtx = { conversationId: randomUUID(), workspacePaths: [subApp] };
  const svc = new CodeBatonService({
    dbPath,
    createClient: createTrackedClient,
    pollIntervalMs: 20,
    idleTimeoutMs: 140,
    commandIdleTimeoutMs: 420,
    maxTurnDurationMs: 2500,
  });
  t.after(() => svc.shutdown());

  // P1-7: Sensitive directory blacklist & missing path friendly error.
  await assert.rejects(svc.taskRun({ task: 'MONO-1', action: 'analyze', extraWritablePaths: ['/nonexistent-cb-path-xyz'] }, subCtx), /路径不存在/);
  await assert.rejects(svc.taskRun({ task: 'MONO-1', action: 'analyze', extraWritablePaths: [dataDir] }, subCtx), /状态库目录/);
  await assert.rejects(svc.taskRun({ task: 'MONO-1', action: 'analyze', extraWritablePaths: ['/etc'] }, subCtx), /系统配置目录/);

  const monoImpl = await svc.taskRun({ task: 'MONO-1', action: 'implement', goal: 'work in packages/app' }, subCtx);
  assert.equal(monoImpl.status, 'completed');
  assert.equal(monoImpl.state, 'review');
  assert.deepEqual(monoImpl.sandbox.writableRoots, [subApp]);
  assert.equal(monoImpl.sandbox.networkScope, 'none');
  assert.equal(mock.calls.find((c) => c.method === 'thread/start').params.cwd, subApp);

  const monoSt = await svc.taskStatus({ task: 'MONO-1' }, subCtx);
  assert.equal(monoSt.state, 'review');
  assert.equal(monoSt.threadId, monoImpl.threadId);

  // 2. P1-4 (silent long command + unknown future progress event) & P1-1 (independent read-only client during running).
  mock.behavior.completeTurn = false;
  clientReadClients.length = 0;
  const rCmd = await svc.taskRun({
    task: 'MONO-1',
    action: 'resume',
    expectedSeq: monoSt.seq,
    waitSeconds: 0.04,
    goal: 'run silent go test',
  }, subCtx);
  const writerClientId = clientSeq;
  assert.equal(rCmd.status, 'running_timeout');
  mock.emitNotification('item/started', { threadId: monoImpl.threadId, item: { type: 'commandExecution', command: 'go test -race ./...' } });
  await new Promise((r) => setTimeout(r, 200));
  const stMid = await svc.taskStatus({ task: 'MONO-1' }, subCtx);
  assert.equal(stMid.state, 'running');
  assert.equal(stMid.currentCommand, 'go test -race ./...');
  assert.equal(clientReadClients.some((id) => id !== writerClientId), true);
  const countBefore = stMid.activityCount;
  mock.emitNotification('item/webSearch/progress', { threadId: monoImpl.threadId, query: 'docs' });
  assert.equal((await svc.taskStatus({ task: 'MONO-1' }, subCtx)).activityCount > countBefore, true);

  const activeCmdTurn = mock.turns.get(monoImpl.threadId).at(-1);
  activeCmdTurn.status = 'completed';
  mock.emitNotification('turn/completed', { threadId: monoImpl.threadId, turn: activeCmdTurn });
  const stCmdDone = await svc.taskStatus({ task: 'MONO-1', waitSeconds: 1 }, subCtx);
  assert.equal(stCmdDone.state, 'review');

  // 3. P1-5 & P2-4: Pre-turnStart error on reject rolls back fixes & saves pendingIssues; intervening pause does NOT break replay; reject accepts extraWritablePaths & networkAccess!
  mock.behavior.completeTurn = true;
  mock.behavior.resumeError = 'transient RPC resume timeout';
  const savedIssues = [{ id: 'F-1', expected: 'fix edge', actual: 'broken' }];
  await assert.rejects(svc.taskReview({
    task: 'MONO-1',
    expectedSeq: stCmdDone.seq,
    verdict: 'reject',
    revision: stCmdDone.revision,
    turnId: stCmdDone.lastTurn,
    issues: savedIssues,
  }, subCtx), /transient RPC resume timeout/);
  const stAfterPreErr = await svc.taskStatus({ task: 'MONO-1' }, subCtx);
  assert.equal(stAfterPreErr.state, 'review');
  assert.equal(stAfterPreErr.fixes, 0);
  assert.equal(stAfterPreErr.lastRunStatus, 'failed');

  mock.behavior.resumeError = null;
  const pausedMid = await svc.taskPause({ task: 'MONO-1', expectedSeq: stAfterPreErr.seq, reason: 'intervening pause' }, subCtx);
  const replayed = await svc.taskReview({
    task: 'MONO-1',
    expectedSeq: pausedMid.seq,
    verdict: 'reject',
    revision: stCmdDone.revision,
    turnId: stCmdDone.lastTurn,
    extraWritablePaths: [sibling],
    networkAccess: true,
  }, subCtx);
  assert.equal(replayed.status, 'completed');
  assert.equal(replayed.fixes, 1);
  assert.equal(replayed.sandbox.networkScope, 'full');
  assert.equal(replayed.sandbox.writableRoots.includes(sibling), true);

  // 4. P1-2: User edits code & completes a new turn in Codex Desktop -> agy read-only re-review with new turnId + revision SUCCEEDS!
  writeFileSync(join(subApp, 'index.ts'), 'export const v = 2;\n');
  const desktopTurnId = randomUUID();
  mock.turns.get(monoImpl.threadId).push({
    id: desktopTurnId,
    status: 'completed',
    items: [{ type: 'agentMessage', id: 'dt1', text: 'fixed in desktop' }],
  });
  const stDesktop = await svc.taskStatus({ task: 'MONO-1' }, subCtx);
  assert.equal(stDesktop.lastTurn, desktopTurnId);
  assert.equal(stDesktop.revisionChanged, true);
  await assert.rejects(svc.taskReview({
    task: 'MONO-1',
    expectedSeq: replayed.seq,
    verdict: 'pass',
    revision: stDesktop.currentRevision,
    turnId: replayed.turnId,
  }, subCtx), /轮次已变化/);
  const desktopPassed = await svc.taskReview({
    task: 'MONO-1',
    expectedSeq: replayed.seq,
    verdict: 'pass',
    revision: stDesktop.currentRevision,
    turnId: desktopTurnId,
    reviewKind: 'independent',
    evidence: 'verified desktop fix',
  }, subCtx);
  assert.equal(desktopPassed.status, 'passed');
  assert.equal(desktopPassed.turnId, desktopTurnId);

  // 5. P2-1: CLI status/watch expose sandbox & threadEffort, CLI pause on Codex task includes honest note.
  const cliSt = runCli(['status', '--task', 'MONO-1', '--cwd', subApp], env);
  assert.equal(cliSt.sandbox.networkAccess, true);
  const cliWatch = await runWatch({ task: 'MONO-1', cwd: subApp, once: true, env, createClient: mock.makeClient, write: () => {} });
  assert.equal(cliWatch.threadEffort, 'high');
  assert.equal(cliWatch.sandbox.networkScope, 'full');
  const cliPause = runCli(['pause', '--task', 'MONO-1', '--actor', 'human', '--expected-seq', String(desktopPassed.seq), '--cwd', subApp], env);
  assert.match(cliPause.note, /不会向正在运行的 Codex/);

  // 6. P2-3: Closed task blocks subsequent taskPause and taskReview cleanly!
  const closed = await svc.taskReview({ task: 'MONO-1', expectedSeq: cliPause.seq, verdict: 'close' }, subCtx);
  assert.equal(closed.state, 'closed');
  await assert.rejects(svc.taskPause({ task: 'MONO-1', expectedSeq: closed.seq }, subCtx), /已关闭/);
  await assert.rejects(svc.taskReview({
    task: 'MONO-1',
    expectedSeq: closed.seq,
    verdict: 'pass',
    revision: stDesktop.currentRevision,
    turnId: desktopTurnId,
  }, subCtx), /已关闭/);
});

test('SQLite migration upgrades legacy CHECK (fixes BETWEEN 0 AND 2) constraint to 10 without data loss', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codebaton-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'bridge.sqlite');
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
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
      sandbox_config TEXT,
      PRIMARY KEY (repo, task)
    );
    INSERT INTO tasks (repo, task, title, worktree, branch, base_sha, state, seq, fixes)
    VALUES ('/tmp/r', 'T-MIG', 'Legacy task', '/tmp/r', 'main', 'abc', 'review', 5, 2);
  `);
  legacyDb.close();

  const store = TaskStore.open(dbPath);
  try {
    const reserved = store.reserveRun({
      repo: '/tmp/r',
      task: 'T-MIG',
      expectedSeq: 5,
      requestId: 'req-mig-3',
      actor: 'codex',
      action: 'fix',
      writer: 'codex',
      nextState: 'running',
      patch: { fixes: 3 },
    });
    assert.equal(reserved.task.fixes, 3);
    const done = store.finishRun({
      repo: '/tmp/r',
      task: 'T-MIG',
      seq: reserved.seq,
      status: 'completed',
      taskPatch: { state: 'review', writer: null, fixes: 10 },
    });
    assert.equal(done.task.fixes, 10);
  } finally {
    store.close();
  }
});

test('claim (idle & running cross-conversation handoff), reopen (unarchive + reset fixes), steer (mid-turn), model override, and annotated listCandidates', async (t) => {
  const repo = initRepo(t);
  const otherRepo = initRepo(t);
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codebaton-v12-')));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = join(dataDir, 'bridge.sqlite');
  const mock = createMockCodex();
  const svc = new CodeBatonService({ dbPath, createClient: mock.makeClient, pollIntervalMs: 20 });
  t.after(() => svc.shutdown());

  const ctxA = { conversationId: randomUUID(), workspacePaths: [repo] };
  const ctxB = { conversationId: randomUUID(), workspacePaths: [repo] };
  const ctxOther = { conversationId: randomUUID(), workspacePaths: [otherRepo] };

  // 1. Optional model override passed cleanly to turn/start!
  const first = await svc.taskRun({
    task: 'V12-1',
    title: 'Flexible handoff',
    action: 'implement',
    model: 'gpt-5.3-codex',
    effort: 'medium',
    goal: 'initial impl',
  }, ctxA);
  assert.equal(first.status, 'completed');
  const firstStart = mock.calls.find((c) => c.method === 'turn/start');
  assert.equal(firstStart.params.model, 'gpt-5.3-codex');
  assert.equal(firstStart.params.effort, 'medium');

  // 2. listCandidates returns boundTask & boundState annotations!
  const extraThreadId = randomUUID();
  mock.threads.set(extraThreadId, { id: extraThreadId, cwd: repo, name: 'Unbound work', projectId: null, ephemeral: false });
  const candsRes = await svc.taskStatus({ task: 'NEW-LOOK', listCandidates: true }, ctxA);
  const boundCand = candsRes.candidates.find((c) => c.threadId === first.threadId);
  const unboundCand = candsRes.candidates.find((c) => c.threadId === extraThreadId);
  assert.equal(boundCand?.boundTask, 'V12-1');
  assert.equal(boundCand?.boundState, 'review');
  assert.equal(unboundCand?.boundTask, null);
  assert.equal(unboundCand?.boundState, null);

  // 3. Cross-conversation access rejects with claim hint; claim from ctxB succeeds, claim from wrong workspace fails!
  await assert.rejects(svc.taskStatus({ task: 'V12-1' }, ctxB), /action="claim"/);
  await assert.rejects(svc.taskRun({ task: 'V12-1', action: 'claim' }, ctxOther), /未找到任务/);
  const claimedIdle = await svc.taskRun({ task: 'V12-1', action: 'claim' }, ctxB);
  assert.equal(claimedIdle.status, 'claimed');
  assert.equal(claimedIdle.conversationId, ctxB.conversationId);
  assert.equal(claimedIdle.previousConversationId, ctxA.conversationId);
  assert.equal(claimedIdle.seq, first.seq + 1);
  // Idempotent repeat claim by same conversation.
  const claimedAgain = await svc.taskRun({ task: 'V12-1', action: 'claim' }, ctxB);
  assert.equal(claimedAgain.alreadyBound, true);

  // 4. Reject passes optional model override + live mid-turn steer + claim while running!
  mock.behavior.completeTurn = false;
  const fixRunning = await svc.taskReview({
    task: 'V12-1',
    expectedSeq: claimedIdle.seq,
    verdict: 'reject',
    revision: first.revision,
    turnId: first.turnId,
    model: 'o4-mini',
    waitSeconds: 0,
    issues: [{ id: 'R-1', expected: 'a', actual: 'b' }],
  }, ctxB);
  assert.equal(fixRunning.status, 'running');
  assert.equal(fixRunning.fixes, 1);
  const fixStartCall = mock.calls.filter((c) => c.method === 'turn/start').at(-1);
  assert.equal(fixStartCall.params.model, 'o4-mini');

  // Mid-turn steer via task_run(action="steer") injects into active turn WITHOUT bumping seq!
  const steered = await svc.taskRun({
    task: 'V12-1',
    action: 'steer',
    prompt: 'Also add a regression test for edge case',
  }, ctxB);
  assert.equal(steered.status, 'steered');
  assert.equal(steered.seq, fixRunning.seq);
  assert.equal(mock.calls.some((c) => c.method === 'turn/steer' && c.params.expectedTurnId === fixRunning.turnId), true);

  // Claim while running rebinds gemini_id to ctxA WITHOUT bumping seq so background finishRun still converges!
  const claimedRunning = await svc.taskRun({ task: 'V12-1', action: 'claim' }, ctxA);
  assert.equal(claimedRunning.status, 'claimed');
  assert.equal(claimedRunning.seq, fixRunning.seq);
  assert.equal(claimedRunning.state, 'running');

  // Complete the running turn -> ctxA sees it cleanly converged to review!
  const activeTurn = mock.turns.get(first.threadId).at(-1);
  activeTurn.status = 'completed';
  mock.emitNotification('turn/completed', { threadId: first.threadId, turn: activeTurn });
  const converged = await svc.taskStatus({ task: 'V12-1', waitSeconds: 1 }, ctxA);
  assert.equal(converged.state, 'review');

  // 5. Close task -> claim rejects closed task with reopen hint -> reopen unarchives thread, resets fixes=0, binds ctxB!
  const closed = await svc.taskReview({ task: 'V12-1', expectedSeq: converged.seq, verdict: 'close' }, ctxA);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.archivedThread, true);
  await assert.rejects(svc.taskRun({ task: 'V12-1', action: 'claim' }, ctxB), /action="reopen"/);

  const reopened = await svc.taskRun({ task: 'V12-1', action: 'reopen' }, ctxB);
  assert.equal(reopened.status, 'reopened');
  assert.equal(reopened.state, 'ready');
  assert.equal(reopened.fixes, 0);
  assert.equal(reopened.unarchivedThread, true);
  assert.equal(reopened.conversationId, ctxB.conversationId);
  assert.equal(mock.calls.some((c) => c.method === 'thread/unarchive' && c.params.threadId === first.threadId), true);

  // Reopened task can immediately run a new turn in ctxB on the same thread!
  mock.behavior.completeTurn = true;
  const resumedAfterReopen = await svc.taskRun({
    task: 'V12-1',
    action: 'resume',
    expectedSeq: reopened.seq,
    goal: 'follow-up after reopen',
  }, ctxB);
  assert.equal(resumedAfterReopen.status, 'completed');
  assert.equal(resumedAfterReopen.threadId, first.threadId);
});

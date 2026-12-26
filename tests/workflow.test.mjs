import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, runDoctor } from '../dist/cli.js';
import { computeRevision, inspectWorkspace } from '../dist/git.js';
import { CodeBatonService } from '../dist/service.js';
import { status } from '../dist/status.js';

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
    archiveError: null,
    completeTurn: true,
    turnFinalStatus: 'completed',
    sendApprovalRequest: false,
    onTurnStart: null,
    interruptClearsActive: true,
  };

  function makeClient() {
    return {
      onNotification(h) { notifHandlers.add(h); return () => notifHandlers.delete(h); },
      onServerRequest(h) { reqHandlers.add(h); return () => reqHandlers.delete(h); },
      respondToServerRequest(id, result) { calls.push({ method: 'serverResponse', id, result }); },
      respondErrorToServerRequest(id, code, message) { calls.push({ method: 'serverError', id, code, message }); },
      markTurnActive() {},
      getServerInfo() { return { codexBin: 'mock', running: true }; },
      async close() {},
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
        const thread = { id: randomUUID(), cwd: params.cwd, projectId: params.projectId ?? null, ephemeral: Boolean(params.ephemeral) };
        threads.set(thread.id, thread);
        turns.set(thread.id, []);
        return { thread };
      },
      async threadResume(params) {
        calls.push({ method: 'thread/resume', params });
        if (behavior.resumeError) throw Error(behavior.resumeError);
        const thread = threads.get(params.threadId);
        if (!thread) throw Error('thread not found');
        return { thread };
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
          }, 15);
        }
        return { turn: { id: turnId, status: 'inProgress' } };
      },
      async turnSteer() { return {}; },
      async turnInterrupt({ threadId, turnId }) {
        calls.push({ method: 'turn/interrupt', threadId, turnId });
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

  return { projects, threads, turns, calls, behavior, makeClient };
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

test('dual-agent lifecycle: analyze -> implement -> 2 reworks -> 3rd rework blocked -> stale review rejected -> pass -> close', async (t) => {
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

  // 3. Rework #1 and #2 succeed on same thread; #3 is blocked!
  mock.behavior.onTurnStart = null;
  const rw1 = await service.taskReview({
    task: 'CTS-042',
    expectedSeq: impl.seq,
    verdict: 'reject',
    revision: impl.revision,
    turnId: impl.turnId,
    issues: [{ id: 'R1-01', expected: 'handle compound error', actual: 'masked real error' }],
  }, ctx);
  assert.equal(rw1.fixes, 1);
  assert.equal(rw1.threadId, threadId);

  const rw2 = await service.taskReview({
    task: 'CTS-042',
    expectedSeq: rw1.seq,
    verdict: 'reject',
    revision: rw1.revision,
    turnId: rw1.turnId,
    issues: [{ id: 'R2-01', expected: 'add test', actual: 'missing negative case' }],
  }, ctx);
  assert.equal(rw2.fixes, 2);
  assert.equal(rw2.threadId, threadId);

  await assert.rejects(service.taskReview({
    task: 'CTS-042',
    expectedSeq: rw2.seq,
    verdict: 'reject',
    revision: rw2.revision,
    turnId: rw2.turnId,
    issues: [{ id: 'R3-01', expected: 'x', actual: 'y' }],
  }, ctx), /最大自动返工次数/);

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

  // Active writer conflict on resume -> paused, no new thread created!
  mock.behavior.resumeError = `thread/resume: thread ${ok.threadId} already has an active writer`;
  const conflict = await service.taskRun({
    task: 'T-1',
    action: 'implement',
    expectedSeq: ok.seq,
    ackTurnId: manualTurnId,
    goal: 'updated without config',
  }, ctx);
  assert.equal(conflict.status, 'active_writer_conflict');
  assert.equal(conflict.state, 'paused');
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

  // Task B cannot occupy Task A's active worktree, but succeeds in its own worktree B.
  await assert.rejects(service.taskRun({ task: 'P-B', action: 'takeover', worktree: repo }, ctxB), /已被未关闭任务/);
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

  // Running timeout keeps task running without retrying turn/start.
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
  const zipPath = join(root, 'dist/codebaton-v0.1.0.zip');
  const entries = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' }).trim().split('\n');
  assert.equal(entries.includes('codebaton/plugin.json'), true);
  assert.equal(entries.includes('codebaton/install.sh'), true);
  assert.equal(entries.includes('codebaton/scripts/codebaton.mjs'), true);
  assert.equal(entries.includes('codebaton/scripts/codebaton-cli.mjs'), true);
  assert.equal(entries.some((e) => e.includes('node_modules') || e.includes('/src/') || e.includes('/tests/')), false);

  // Install from local directory into isolated destination.
  const destLocal = join(scratch, 'installed-local');
  execFileSync('bash', [join(root, 'install.sh'), '--dest', destLocal, '--no-doctor'], { cwd: root, stdio: 'pipe' });
  assert.equal(JSON.parse(readFileSync(join(destLocal, 'plugin.json'), 'utf8')).name, 'codebaton');
  assert.equal(readFileSync(join(destLocal, 'mcp_config.json'), 'utf8'), readFileSync(join(root, 'mcp_config.json'), 'utf8'));

  // Install from zip into isolated destination and run doctor --offline against installed CLI.
  const destZip = join(scratch, 'installed-zip');
  execFileSync('bash', [join(root, 'install.sh'), '--from', zipPath, '--dest', destZip, '--no-doctor'], { cwd: scratch, stdio: 'pipe' });
  const doc = JSON.parse(execFileSync(process.execPath, [join(destZip, 'scripts/codebaton-cli.mjs'), 'doctor', '--offline'], {
    env: { PATH: process.env.PATH, HOME: scratch },
    encoding: 'utf8',
  }));
  assert.equal(doc.ok, true);
});

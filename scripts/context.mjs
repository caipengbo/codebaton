// Native Antigravity PreToolUse. Never copy prompts, transcripts or arbitrary tool arguments.
import { readFileSync } from 'node:fs';
const TOOLS = new Set([
  'mcp_codebaton_rpc_task_status',
  'mcp_codebaton_rpc_task_run',
  'mcp_codebaton_rpc_task_pause',
  'mcp_codebaton_rpc_task_review',
  'mcp_codebaton_rpc_open_codex_panel',
]);
let response;
try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const rawRoot = typeof event.rootConversationId === 'string' && event.rootConversationId.trim()
    ? event.rootConversationId
    : event.conversationId;
  const roots = event.workspacePaths;
  if (event.hookEventName !== 'PreToolUse' || !TOOLS.has(event.toolCall?.name)) {
    response = {};
  } else if (typeof rawRoot !== 'string' || !rawRoot.trim() || !Array.isArray(roots) || !roots.length ||
             !roots.every(x => typeof x === 'string' && x.startsWith('/'))) {
    response = { decision: 'deny', reason: '缺少会话 ID 或工作目录。' };
  } else {
    response = { overwrite: { bridgeContext: { conversationId: rawRoot, workspacePaths: roots } } };
  }
} catch {
  response = { decision: 'deny', reason: '无法读取 Antigravity 事件。' };
}
console.log(JSON.stringify(response));

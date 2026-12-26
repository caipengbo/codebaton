import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CodexAppServerClient } from "./codex/app-server-client.js";
import { loadConfig, resolveDataDir } from "./config.js";
import { CodeBatonService } from "./service.js";
import { context, status } from "./status.js";

const server = new McpServer({ name: "codebaton", version: "0.1.0" });

function requireContext<T>(bridgeContext: T | undefined): T {
  if (!bridgeContext) throw Error("未收到 PreToolUse 会话上下文，请检查插件。");
  return bridgeContext;
}

function createService() {
  const dir = resolveDataDir();
  return {
    dbPath: join(dir, "bridge.sqlite"),
    service: new CodeBatonService({
      dbPath: join(dir, "bridge.sqlite"),
      createClient: () => new CodexAppServerClient(loadConfig()),
    }),
  };
}

function jsonReply(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

server.registerTool(
  "task_status",
  {
    description: "只读检查当前工作区已绑定的任务状态、最新 Codex 轮次和工作区版本；设 includeSummary=true 可查看最新轮次摘要与命令记录，未绑定时设 listCandidates=true 可只读列举本目录候选 Codex 线程供用户确认。bridgeContext 由 Antigravity Hook 填入。",
    inputSchema: {
      task: z.string().trim().min(1),
      waitSeconds: z.number().int().min(0).max(60).optional(),
      includeSummary: z.boolean().optional(),
      listCandidates: z.boolean().optional(),
      bridgeContext: context.optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  async ({ task, waitSeconds, includeSummary, listCandidates, bridgeContext }) => {
    const ctx = requireContext(bridgeContext);
    const dir = resolveDataDir();
    const holder: { client: CodexAppServerClient | null } = { client: null };
    try {
      const result = await status(
        () => {
          if (!holder.client) holder.client = new CodexAppServerClient(loadConfig());
          return holder.client;
        },
        join(dir, "bridge.sqlite"),
        task,
        ctx,
        { waitSeconds, includeSummary, listCandidates },
      );
      return jsonReply(result);
    } finally {
      if (holder.client) await holder.client.close();
    }
  },
);

server.registerTool(
  "task_run",
  {
    description: "绑定或续接任务，向 Codex 派发只读分析/实现/恢复轮次，使用 action=bind 零轮次绑定已有 Codex 线程进入待审，或在单端模式下由 Gemini 接管写入权。bridgeContext 由 Hook 填入。",
    inputSchema: {
      task: z.string().trim().min(1).optional(),
      title: z.string().trim().min(1).optional(),
      action: z.enum(["analyze", "implement", "resume", "takeover", "bind"]),
      goal: z.string().trim().min(1).optional(),
      scope: z.array(z.string().trim().min(1)).optional(),
      constraints: z.array(z.string().trim().min(1)).optional(),
      acceptance: z.array(z.string().trim().min(1)).optional(),
      prompt: z.string().trim().min(1).optional(),
      expectedSeq: z.number().int().min(0).optional(),
      requestId: z.string().trim().min(1).optional(),
      worktree: z.string().startsWith("/").optional(),
      projectId: z.string().uuid().optional(),
      bindThreadId: z.string().uuid().optional(),
      ackTurnId: z.string().uuid().optional(),
      effort: z.string().trim().min(1).optional(),
      waitSeconds: z.number().int().min(0).max(600).optional(),
      bridgeContext: context.optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  async ({ bridgeContext, ...args }) => {
    const ctx = requireContext(bridgeContext);
    const { service } = createService();
    return jsonReply(await service.taskRun(args, ctx));
  },
);

server.registerTool(
  "task_pause",
  {
    description: "先禁止新派发再中断指定 Codex 轮次并确认停止，保留未提交改动，用于人工接管或切换单端模式。bridgeContext 由 Hook 填入。",
    inputSchema: {
      task: z.string().trim().min(1),
      expectedSeq: z.number().int().min(0),
      turnId: z.string().uuid().optional(),
      reason: z.string().trim().min(1).optional(),
      requestId: z.string().trim().min(1).optional(),
      worktree: z.string().startsWith("/").optional(),
      bridgeContext: context.optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  async ({ bridgeContext, ...args }) => {
    const ctx = requireContext(bridgeContext);
    const { service } = createService();
    return jsonReply(await service.taskPause(args, ctx));
  },
);

const issueSchema = z.object({
  id: z.string().trim().min(1).optional(),
  location: z.string().trim().min(1).optional(),
  expected: z.string().trim().min(1),
  actual: z.string().trim().min(1),
  verify: z.string().trim().min(1).optional(),
});

server.registerTool(
  "task_review",
  {
    description: "按当前代码版本摘要和最新轮次提交 Review 结论（pass/reject/unverified/close）。退回时检查返工上限并在原线程派发修复。bridgeContext 由 Hook 填入。",
    inputSchema: {
      task: z.string().trim().min(1),
      expectedSeq: z.number().int().min(0),
      verdict: z.enum(["pass", "reject", "close", "unverified"]),
      revision: z.string().trim().min(1).optional(),
      turnId: z.string().uuid().optional(),
      reviewKind: z.enum(["independent", "self", "human"]).optional(),
      evidence: z.string().trim().min(1).optional(),
      issues: z.array(issueSchema).optional(),
      archiveThread: z.boolean().optional(),
      requestId: z.string().trim().min(1).optional(),
      worktree: z.string().startsWith("/").optional(),
      waitSeconds: z.number().int().min(0).max(600).optional(),
      bridgeContext: context.optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  async ({ bridgeContext, ...args }) => {
    const ctx = requireContext(bridgeContext);
    const { service } = createService();
    return jsonReply(await service.taskReview(args, ctx));
  },
);

await server.connect(new StdioServerTransport());

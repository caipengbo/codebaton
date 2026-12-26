import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CodexAppServerClient } from "./codex/app-server-client.js";
import { loadConfig, resolveDataDir } from "./config.js";
import { CodeBatonService } from "./service.js";
import { context } from "./status.js";

const server = new McpServer({ name: "codebaton", version: "0.1.1" });
const servicesByDb = new Map<string, CodeBatonService>();

function requireContext<T>(bridgeContext: T | undefined): T {
  if (!bridgeContext) throw Error("未收到 PreToolUse 会话上下文，请检查插件。");
  return bridgeContext;
}

function getService() {
  const dir = resolveDataDir();
  const dbPath = join(dir, "bridge.sqlite");
  let service = servicesByDb.get(dbPath);
  if (!service) {
    service = new CodeBatonService({
      dbPath,
      createClient: () => new CodexAppServerClient(loadConfig()),
    });
    servicesByDb.set(dbPath, service);
  }
  return { dbPath, service };
}

function jsonReply(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

server.registerTool(
  "task_status",
  {
    description: "只读检查当前工作区已绑定的任务状态、最新 Codex 轮次、原线程 effort（threadEffort/effectiveEffort）、沙箱能力边界、实时活跃进度（lastActivityAt/idleSeconds/latestActivity）与工作区版本（不获取写锁）；若后台轮次已结束将自动收敛 running 状态；设 includeSummary=true（可配 summaryTurns=1..10、includeBrief=false）查看核心结论与命令输出，未绑定时设 listCandidates=true 列举本目录候选 Codex 线程。bridgeContext 由 Antigravity Hook 填入。",
    inputSchema: {
      task: z.string().trim().min(1),
      waitSeconds: z.number().int().min(0).max(60).optional(),
      includeSummary: z.boolean().optional(),
      includeBrief: z.boolean().optional(),
      summaryTurns: z.number().int().min(1).max(10).optional(),
      listCandidates: z.boolean().optional(),
      bridgeContext: context.optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  async ({ bridgeContext, ...args }) => {
    const ctx = requireContext(bridgeContext);
    const { service } = getService();
    return jsonReply(await service.taskStatus(args, ctx));
  },
);

server.registerTool(
  "task_run",
  {
    description: "绑定或续接任务，向 Codex 派发只读分析/实现/恢复轮次（支持 extraWritablePaths 跨目录/相邻仓写入与版本哈希，支持 networkAccess 放行测试网络——注意当前 Codex 沙箱下 networkAccess=true 会开放完整网络访问且任务内持续生效，测完建议传 false 关闭；waitSeconds 上限 120s 超时不中断后台轮次），使用 action=bind 零轮次绑定已有 Codex 线程进入待审，或单端接管写入权。bridgeContext 由 Hook 填入。",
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
      extraWritablePaths: z
        .array(z.string().startsWith("/"))
        .optional()
        .describe("任务级附加可写目录（绝对路径，禁止敏感系统/凭据/状态库目录），一并纳入 Codex 沙箱可写根目录与 revision 摘要计算。"),
      networkAccess: z
        .boolean()
        .optional()
        .describe("是否开启 Codex workspaceWrite 网络访问（默认 false）。注意：当前 Codex 沙箱下 true 会开放完整出网能力（非仅 127.0.0.1 回环）且在任务内持续生效，本地网络单测完成后建议显式传 false 关闭。"),
      projectId: z.string().uuid().optional(),
      bindThreadId: z.string().uuid().optional(),
      ackTurnId: z.string().uuid().optional(),
      effort: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("推理强度覆盖值；省略或传 \"inherit\" 时默认复用原 Codex 线程既有 reasoningEffort，仅在确需升降档时传具体值（正常无需为赶超时而降档）。"),
      waitSeconds: z
        .number()
        .int()
        .min(0)
        .max(120)
        .optional()
        .describe("单次分段等待秒数（上限 120s，避开 MCP 超时）；到期绝不中断后台 Codex 轮次，可用 task_status 继续等待。"),
      idleTimeoutSeconds: z
        .number()
        .int()
        .min(30)
        .max(1800)
        .optional()
        .describe("后台进度看门狗空闲超时秒数（默认 240s）；持续收到 Codex 进度事件会自动续期，仅连续无进度超阈值才中断。"),
      maxTurnDurationSeconds: z
        .number()
        .int()
        .min(60)
        .max(7200)
        .optional()
        .describe("单轮后台执行总时长安全兜底上限（默认 1800s）。"),
      bridgeContext: context.optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  async ({ bridgeContext, ...args }) => {
    const ctx = requireContext(bridgeContext);
    const { service } = getService();
    return jsonReply(await service.taskRun(args, ctx));
  },
);

server.registerTool(
  "task_pause",
  {
    description: "先禁止新派发再中断指定 Codex 轮次并确认停止（若轮次已结束则幂等成功并清理待处理记录），保留未提交改动，用于人工接管或切换单端模式。bridgeContext 由 Hook 填入。",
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
    const { service } = getService();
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
    description: "按当前代码版本摘要和最新轮次提交 Review 结论（pass/reject/unverified/close）。退回时检查返工上限并在原线程派发修复；若遇写锁冲突将回滚返工计数并保留 issues 供释放锁后一键重试。bridgeContext 由 Hook 填入。",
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
      extraWritablePaths: z
        .array(z.string().startsWith("/"))
        .optional()
        .describe("退回返工时补充/更新任务级附加可写目录（如通过 action=bind 绑定的跨目录任务）。"),
      networkAccess: z
        .boolean()
        .optional()
        .describe("退回返工时开启/关闭 Codex 网络访问（true 会开放完整网络且任务内持续生效，默认沿用任务既有设置）。"),
      effort: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("返工轮次推理强度覆盖值；省略或传 \"inherit\" 时复用原 Codex 线程既有 reasoningEffort。"),
      waitSeconds: z
        .number()
        .int()
        .min(0)
        .max(120)
        .optional()
        .describe("单次分段等待秒数（上限 120s）；到期不中断后台 Codex 轮次。"),
      idleTimeoutSeconds: z.number().int().min(30).max(1800).optional(),
      maxTurnDurationSeconds: z.number().int().min(60).max(7200).optional(),
      bridgeContext: context.optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  async ({ bridgeContext, ...args }) => {
    const ctx = requireContext(bridgeContext);
    const { service } = getService();
    return jsonReply(await service.taskReview(args, ctx));
  },
);

const shutdownAll = () => {
  void Promise.all([...servicesByDb.values()].map((s) => s.shutdown())).finally(() => process.exit(0));
};
process.once("SIGINT", shutdownAll);
process.once("SIGTERM", shutdownAll);

await server.connect(new StdioServerTransport());

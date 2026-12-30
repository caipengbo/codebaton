import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CodexAppServerClient } from "./codex/app-server-client.js";
import { loadConfig, resolveDataDir } from "./config.js";
import { CodeBatonService } from "./service.js";
import { context } from "./status.js";

const PANEL_RESOURCE_URI = "ui://codebaton/panel.html";
const PANEL_MIME_TYPE = "text/html;profile=mcp-app";
const PANEL_RESOURCE_META = { ui: { prefersBorder: false } };
const APP_ONLY_META = { ui: { visibility: ["app"] } };

const server = new McpServer({ name: "codebaton", version: "0.2.0" });
const servicesByDb = new Map<string, CodeBatonService>();

function loadPanelHtml(): string {
  const envPath = process.env.CODEBATON_PANEL_HTML?.trim();
  if (envPath && existsSync(envPath)) {
    return readFileSync(envPath, "utf8");
  }
  const baseDir = dirname(fileURLToPath(import.meta.url));
  const candidate = resolve(baseDir, "..", "assets", "codex-panel.html");
  if (!existsSync(candidate)) {
    throw Error(`未找到 CodeBaton 面板 HTML 资源：${candidate}`);
  }
  return readFileSync(candidate, "utf8");
}

function summarizePanelForModel(detail: Awaited<ReturnType<CodeBatonService["getPanelDetail"]>>): string {
  if (detail.empty || !detail.selected) {
    return detail.hint ?? "当前暂无 CodeBaton 协同任务，已在右侧边栏打开 CodeBaton 面板。";
  }
  const s = detail.selected;
  const parts = [
    `已在右侧边栏打开/刷新 CodeBaton 面板：task=${s.task}`,
    `state=${s.state}`,
    `seq=${s.seq}`,
    `fixes=${s.fixes}/${s.maxFixes}`,
  ];
  if (s.effectiveEffort) parts.push(`effort=${s.effectiveEffort}`);
  if (s.turnStatus) parts.push(`turnStatus=${s.turnStatus}`);
  if (s.workspaceDiff?.files.length) {
    parts.push(`改动=${s.workspaceDiff.files.length}文件(+${s.workspaceDiff.totalAdded}/-${s.workspaceDiff.totalDeleted})`);
  }
  if (s.live) {
    parts.push(`实时活动=${s.live.latestActivity} (idle ${s.live.idleSeconds}s/${s.live.effectiveIdleTimeoutSeconds}s)`);
  }
  if (s.codexReadError) parts.push(`codexReadError=${s.codexReadError}`);
  return parts.join(" | ");
}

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

server.registerResource(
  "codex-panel",
  PANEL_RESOURCE_URI,
  {
    title: "CodeBaton",
    description: "在 Antigravity 右侧边栏实时只读查看双端接力进度、Codex 结论、代码改动与交接记录。",
    mimeType: PANEL_MIME_TYPE,
    _meta: PANEL_RESOURCE_META,
  },
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: PANEL_MIME_TYPE,
        text: loadPanelHtml(),
        _meta: PANEL_RESOURCE_META,
      },
    ],
  }),
);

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
    description: "绑定或续接任务，向 Codex 派发只读分析/实现/恢复轮次（支持 model/effort 覆盖、extraWritablePaths 跨目录/相邻仓写入与版本哈希、networkAccess 放行测试网络，waitSeconds 上限 120s 超时不中断后台轮次）；也支持 action=bind（零轮次绑定已有线程进入待审）、action=claim（将其他 Gemini 会话的任务换绑到当前对话）、action=reopen（重新开启已关闭任务并取消归档原线程）、action=steer（向运行中的 Codex 轮次中途注入补充指令）、action=takeover（单端接管）。bridgeContext 由 Hook 填入。",
    inputSchema: {
      task: z.string().trim().min(1).optional(),
      title: z.string().trim().min(1).optional(),
      action: z.enum(["analyze", "implement", "resume", "takeover", "bind", "claim", "reopen", "steer"]),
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
      model: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("可选模型覆盖值；省略或传 \"inherit\" 时复用原 Codex 线程/默认模型。"),
      effort: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("推理强度覆盖值；省略或传 \"inherit\" 时默认复用原 Codex 线程既有 reasoningEffort，仅在确需升降档时传具体值（正常无需为赶超时而降档）。"),
      unarchiveThread: z
        .boolean()
        .optional()
        .describe("action=reopen 时是否自动取消归档原 Codex 线程（默认 true）。"),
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
      model: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("返工轮次可选模型覆盖值；省略或传 \"inherit\" 时复用原 Codex 线程/默认模型。"),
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

server.registerTool(
  "open_codex_panel",
  {
    title: "CodeBaton",
    description:
      "在 Antigravity 右侧边栏打开或刷新 CodeBaton 监视与审阅面板（纯只读，永不抢占 Codex 桌面端写锁），实时展示双端接力进度、Codex 结论、改动文件差异、文件直达跳转与带时间的交接记录。所有参数均可选；在对话内调用时由 PreToolUse Hook 自动注入 bridgeContext 定位当前任务，从右侧边栏 + 菜单打开时默认聚焦活跃任务。",
    inputSchema: {
      task: z.string().trim().min(1).optional(),
      turns: z.number().int().min(1).max(10).optional(),
      bridgeContext: context.optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    _meta: {
      ui: { resourceUri: PANEL_RESOURCE_URI },
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "aux_pane", title: "CodeBaton" }],
      },
    },
  },
  async ({ bridgeContext, task, turns }) => {
    const { service } = getService();
    const detail = await service.getPanelDetail(
      { task, turns, includeDiff: true, compactForModel: true },
      bridgeContext,
    );
    return {
      content: [{ type: "text" as const, text: summarizePanelForModel(detail) }],
      structuredContent: detail as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "app_panel_tasks",
  {
    title: "CodeBaton 任务列表（面板专用）",
    description: "只读列举本地 CodeBaton 任务供右侧面板切换（仅 UI 面板调用）。",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false },
    _meta: APP_ONLY_META,
  },
  async () => {
    const { service } = getService();
    const data = service.listPanelTasks();
    return {
      content: [{ type: "text" as const, text: JSON.stringify(data) }],
      structuredContent: data as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "app_panel_detail",
  {
    title: "CodeBaton 任务详情（面板专用）",
    description: "只读拉取指定任务的实时流、计划、轮次、Git 差异与双端接力记录（仅 UI 面板调用，不触发 Codex 写锁）。",
    inputSchema: {
      repo: z.string().min(1).optional(),
      task: z.string().trim().min(1).optional(),
      turns: z.number().int().min(1).max(10).optional(),
      includeDiff: z.boolean().optional(),
      lightweight: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const { service } = getService();
    const detail = await service.getPanelDetail(args);
    return {
      content: [{ type: "text" as const, text: JSON.stringify(detail) }],
      structuredContent: detail as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "app_pause_task",
  {
    title: "暂停 Codex 轮次（面板专用）",
    description: "在右侧面板经用户二次确认后安全暂停当前运行中的 Codex 任务（仅 UI 面板调用）。",
    inputSchema: {
      repo: z.string().min(1),
      task: z.string().trim().min(1),
      expectedSeq: z.number().int().min(0),
      reason: z.string().trim().min(1).optional(),
      requestId: z.string().trim().min(1).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const { service } = getService();
    const res = await service.pausePanelTask(args);
    return {
      content: [{ type: "text" as const, text: JSON.stringify(res) }],
      structuredContent: res as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "app_steer_task",
  {
    title: "中途补充 Codex 指令（面板专用）",
    description: "向当前正在托管运行的 Codex 轮次注入一条中途补充指令（turn/steer），不中断当前执行（仅 UI 面板调用）。",
    inputSchema: {
      repo: z.string().min(1),
      task: z.string().trim().min(1),
      text: z.string().trim().min(1),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const { service } = getService();
    const res = await service.steerPanelTask(args);
    return {
      content: [{ type: "text" as const, text: JSON.stringify(res) }],
      structuredContent: res as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "app_close_task",
  {
    title: "关闭并归档任务（面板专用）",
    description: "在右侧面板经用户二次确认后安全关闭非运行中任务并默认归档 Codex 线程（仅 UI 面板调用）。",
    inputSchema: {
      repo: z.string().min(1),
      task: z.string().trim().min(1),
      expectedSeq: z.number().int().min(0),
      archiveThread: z.boolean().optional(),
      evidence: z.string().trim().min(1).optional(),
      requestId: z.string().trim().min(1).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const { service } = getService();
    const res = await service.closePanelTask(args);
    return {
      content: [{ type: "text" as const, text: JSON.stringify(res) }],
      structuredContent: res as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "app_reconcile_task",
  {
    title: "收敛已结束的运行状态（面板专用）",
    description: "当托管进程重启或脱离导致任务停留在 running 但 Codex 轮次已结束时，一键安全收敛状态（仅 UI 面板调用）。",
    inputSchema: {
      repo: z.string().min(1),
      task: z.string().trim().min(1),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const { service } = getService();
    const res = await service.reconcilePanelTask(args);
    return {
      content: [{ type: "text" as const, text: JSON.stringify(res) }],
      structuredContent: res as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "app_panel_file_diff",
  {
    title: "加载单文件完整 Diff（面板专用）",
    description: "只读按需读取任务授权范围内的单个文件完整 Git Diff 或非 Git 文本内容（仅 UI 面板调用）。",
    inputSchema: {
      repo: z.string().min(1),
      task: z.string().trim().min(1),
      absPath: z.string().startsWith("/"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const { service } = getService();
    const res = service.getPanelFileDiff(args);
    return {
      content: [{ type: "text" as const, text: JSON.stringify(res) }],
      structuredContent: res as Record<string, unknown>,
    };
  },
);

const shutdownAll = () => {
  void Promise.all([...servicesByDb.values()].map((s) => s.shutdown())).finally(() => process.exit(0));
};
process.once("SIGINT", shutdownAll);
process.once("SIGTERM", shutdownAll);

await server.connect(new StdioServerTransport());

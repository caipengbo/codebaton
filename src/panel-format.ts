/**
 * Pure, DOM-free UI formatting helpers shared by the CodeBaton right side pane (ui/panel.ts)
 * and Node unit tests (tests/panel.test.mjs).
 */

export function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface SplitDisplayPath {
  extraRoot: string | null;
  dir: string;
  name: string;
}

/**
 * Splits a display path (including optional "[extraRoot] a/b/file.ts" prefix)
 * so narrow side panes can keep the basename 100% visible while truncating the directory.
 */
export function splitDisplayPath(displayPath: string): SplitDisplayPath {
  let rest = displayPath.trim();
  let extraRoot: string | null = null;
  const extraMatch = /^\[([^\]]+)\]\s+(.+)$/.exec(rest);
  if (extraMatch) {
    extraRoot = extraMatch[1] ?? null;
    rest = extraMatch[2] ?? rest;
  }
  const slashIdx = rest.lastIndexOf("/");
  if (slashIdx < 0) {
    return { extraRoot, dir: "", name: rest };
  }
  return {
    extraRoot,
    dir: rest.slice(0, slashIdx + 1),
    name: rest.slice(slashIdx + 1) || rest,
  };
}

function formatInlineEmphasis(escapedText: string): string {
  // Bold (**text**), strikethrough (~~text~~), and italic (*text*) safely on already-escaped HTML.
  let text = escapedText.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/~~([^~\n]+?)~~/g, "<del>$1</del>");
  text = text.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>");
  return text;
}

function renderSafeInlineLink(escapedLabel: string, escapedHref: string): string {
  const labelHtml = formatInlineEmphasis(escapedLabel);
  const trimmed = escapedHref.trim();
  if (!trimmed || /[\s\u0000-\u001f]/.test(trimmed)) {
    return labelHtml;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return `<a class="md-link" href="${trimmed}" data-open-url="${trimmed}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`;
  }
  if ((trimmed.startsWith("/") && !trimmed.startsWith("//")) || /^file:\/\/\//i.test(trimmed)) {
    const cleanTarget = trimmed.replace(/#L\d+(?:-L?\d+)?$/i, "");
    return `<button type="button" class="md-link md-file-link" data-open-md-file="${cleanTarget}" title="${trimmed}">${labelHtml}</button>`;
  }
  return labelHtml;
}

function replaceMarkdownLinks(escapedText: string, onLink: (label: string, href: string) => string): string {
  let out = "";
  let i = 0;
  while (i < escapedText.length) {
    if (escapedText[i] !== "[") {
      out += escapedText[i++];
      continue;
    }
    const closeBracket = escapedText.indexOf("]", i + 1);
    if (closeBracket < 0 || escapedText[closeBracket + 1] !== "(") {
      out += escapedText[i++];
      continue;
    }
    const label = escapedText.slice(i + 1, closeBracket);
    if (!label || label.includes("\n")) {
      out += escapedText[i++];
      continue;
    }
    let j = closeBracket + 2;
    let depth = 1;
    while (j < escapedText.length && depth > 0 && escapedText[j] !== "\n") {
      if (escapedText[j] === "(") depth++;
      else if (escapedText[j] === ")") depth--;
      if (depth > 0) j++;
    }
    if (depth !== 0 || j <= closeBracket + 2) {
      out += escapedText[i++];
      continue;
    }
    const href = escapedText.slice(closeBracket + 2, j);
    out += onLink(label, href);
    i = j + 1;
  }
  return out;
}

function formatInlineMarkdown(escapedLine: string): string {
  // Preserve inline code spans first so **, ~~, or []() inside backticks aren't formatted.
  const placeholders: string[] = [];
  const stash = (html: string): string => `\u0000PH${placeholders.push(html) - 1}\u0000`;

  let text = escapedLine.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    stash(`<code class="md-code">${code}</code>`),
  );

  // Convert Markdown links [label](href) (supporting balanced parentheses inside href) into stashed safe nodes.
  text = replaceMarkdownLinks(text, (label, href) => stash(renderSafeInlineLink(label, href)));

  text = formatInlineEmphasis(text);

  // Restore placeholders (twice in case a link label contained a stashed inline code span).
  for (let pass = 0; pass < 2; pass++) {
    text = text.replace(/\u0000PH(\d+)\u0000/g, (_m, idxStr: string) => placeholders[Number(idxStr)] ?? "");
  }
  return text;
}

function splitMarkdownTableRow(rawLine: string): string[] | null {
  const trimmed = rawLine.trim();
  if (!trimmed || !trimmed.includes("|")) return null;
  let body = trimmed;
  const hasLeadingPipe = body.startsWith("|");
  if (hasLeadingPipe) body = body.slice(1);
  // Strip trailing unescaped pipe.
  if (body.endsWith("|") && !/(^|[^\\])(\\\\)*\\\|$/.test(body)) {
    body = body.slice(0, -1);
  }
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "\\" && i + 1 < body.length && body[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  if (!hasLeadingPipe && cells.length < 2) return null;
  return cells;
}

type TableAlign = "left" | "center" | "right";

function parseMarkdownTableSeparator(rawLine: string, expectedCols: number): TableAlign[] | null {
  const cells = splitMarkdownTableRow(rawLine);
  if (!cells || cells.length !== expectedCols || cells.length === 0) return null;
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : "left");
  }
  return aligns;
}

function tableAlignClass(align: TableAlign): string {
  return align === "right" ? ' class="md-ta-right"' : align === "center" ? ' class="md-ta-center"' : "";
}

/**
 * Strictly XSS-safe micro-Markdown renderer for Codex summaries & reasoning.
 * Escapes ALL HTML entities up front before applying safe structural formatting:
 * headings (#..####), GFM tables, blockquotes, horizontal rules, fenced code blocks (```),
 * bullet/numbered lists, safe links, bold, italic, strikethrough, inline code.
 */
export function renderSafeMarkdown(raw: string): string {
  if (!raw || !raw.trim()) return "";
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeLang = "";
  let codeLines: string[] = [];
  let listMode: "ul" | "ol" | null = null;
  let paraLines: string[] = [];
  let quoteLines: string[] = [];

  const flushPara = () => {
    if (!paraLines.length) return;
    out.push(`<p class="md-p">${paraLines.map((l) => formatInlineMarkdown(escapeHtml(l))).join("<br />")}</p>`);
    paraLines = [];
  };

  const flushList = () => {
    if (!listMode) return;
    out.push(`</${listMode}>`);
    listMode = null;
  };

  const flushQuote = () => {
    if (!quoteLines.length) return;
    out.push(`<blockquote class="md-quote">${quoteLines.map((l) => formatInlineMarkdown(escapeHtml(l))).join("<br />")}</blockquote>`);
    quoteLines = [];
  };

  const flushCode = () => {
    const langTag = codeLang ? `<span class="md-pre-lang">${escapeHtml(codeLang)}</span>` : "";
    out.push(`<div class="md-pre-wrap">${langTag}<pre class="md-pre"><code>${escapeHtml(codeLines.join("\n"))}</code></pre></div>`);
    inCode = false;
    codeLang = "";
    codeLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(line.trimEnd());
    if (fence) {
      if (inCode) {
        flushCode();
      } else {
        flushPara();
        flushList();
        flushQuote();
        inCode = true;
        codeLang = fence[1] ?? "";
        codeLines = [];
      }
      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      flushPara();
      flushList();
      flushQuote();
      continue;
    }

    // GFM Markdown table: header line followed by |---|---| separator line.
    if (trimmed.includes("|") && i + 1 < lines.length) {
      const headerCells = splitMarkdownTableRow(line);
      const aligns = headerCells ? parseMarkdownTableSeparator(lines[i + 1]!, headerCells.length) : null;
      if (headerCells && aligns) {
        flushPara();
        flushList();
        flushQuote();
        i += 2;
        const bodyRows: string[][] = [];
        while (i < lines.length) {
          const rowLine = lines[i]!;
          const rowTrimmed = rowLine.trim();
          if (!rowTrimmed || !rowTrimmed.includes("|") || /^```/.test(rowTrimmed) || /^#{1,4}\s+/.test(rowTrimmed)) {
            break;
          }
          const cells = splitMarkdownTableRow(rowLine);
          if (!cells) break;
          bodyRows.push(cells);
          i++;
        }
        i--; // compensate for loop i++
        const theadHtml = `<thead><tr>${headerCells
          .map((cell, idx) => `<th${tableAlignClass(aligns[idx] ?? "left")}>${formatInlineMarkdown(escapeHtml(cell))}</th>`)
          .join("")}</tr></thead>`;
        const tbodyHtml = bodyRows.length
          ? `<tbody>${bodyRows
              .map(
                (row) =>
                  `<tr>${headerCells
                    .map((_, idx) => `<td${tableAlignClass(aligns[idx] ?? "left")}>${formatInlineMarkdown(escapeHtml(row[idx] ?? ""))}</td>`)
                    .join("")}</tr>`,
              )
              .join("")}</tbody>`
          : "";
        out.push(`<div class="md-table-wrap"><table class="md-table">${theadHtml}${tbodyHtml}</table></div>`);
        continue;
      }
    }

    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      flushPara();
      flushList();
      flushQuote();
      out.push('<hr class="md-hr" />');
      continue;
    }

    const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
    if (quoteMatch) {
      flushPara();
      flushList();
      quoteLines.push(quoteMatch[1] ?? "");
      continue;
    }
    flushQuote();

    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      flushPara();
      flushList();
      const level = Math.min(4, Math.max(1, heading[1]!.length));
      out.push(`<div class="md-h md-h${level}">${formatInlineMarkdown(escapeHtml(heading[2]!))}</div>`);
      continue;
    }

    const ulMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
    if (ulMatch) {
      flushPara();
      if (listMode !== "ul") {
        flushList();
        listMode = "ul";
        out.push('<ul class="md-list">');
      }
      out.push(`<li>${formatInlineMarkdown(escapeHtml(ulMatch[1]!))}</li>`);
      continue;
    }

    const olMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
    if (olMatch) {
      flushPara();
      if (listMode !== "ol") {
        flushList();
        listMode = "ol";
        out.push('<ol class="md-list md-list-ol">');
      }
      out.push(`<li>${formatInlineMarkdown(escapeHtml(olMatch[1]!))}</li>`);
      continue;
    }

    flushList();
    paraLines.push(line);
  }

  if (inCode) flushCode();
  flushPara();
  flushList();
  flushQuote();

  return out.join("");
}

/**
 * Computes a deterministic fingerprint of a panel payload ignoring volatile `generatedAt`
 * and smooth local-tick seconds (`elapsedSeconds`/`idleSeconds`), so unchanged 2s polls
 * skip full DOM replacement completely.
 */
export function computePayloadFingerprint(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  return JSON.stringify(payload, (key, value) => {
    if (key === "generatedAt" || key === "elapsedSeconds" || key === "idleSeconds") {
      return undefined;
    }
    return value;
  });
}

export interface BatonRunDisplay {
  actorLabel: string;
  title: string;
  statusLabel: string;
  statusTone: "ok" | "info" | "warn" | "err";
  detail: string | null;
}

/**
 * Translates raw internal DB run enums (actor/action/status/summary) into clear Chinese
 * labels for the CodeBaton side pane timeline.
 */
export function describeBatonRun(run: {
  actor: string;
  action: string;
  status: string;
  summary: string | null;
  pendingIssuesCount?: number;
}): BatonRunDisplay {
  const actorLabel =
    run.actor === "codex" ? "Codex"
      : run.actor === "gemini" ? "Gemini"
        : run.actor === "human" ? "我"
          : run.actor;

  const statusMap: Record<string, { label: string; tone: "ok" | "info" | "warn" | "err" }> = {
    completed: { label: "已完成", tone: "ok" },
    running: { label: "执行中", tone: "info" },
    pending: { label: "准备中", tone: "info" },
    blocked: { label: "被阻塞", tone: "err" },
    failed: { label: "失败", tone: "err" },
    interrupted: { label: "已中断", tone: "warn" },
    unverified: { label: "待核实", tone: "warn" },
  };
  const st = statusMap[run.status] ?? { label: run.status, tone: "warn" as const };

  let title = `${actorLabel} · ${run.action}`;
  let detail = run.summary?.trim() || null;

  if (run.action === "bind") {
    title = "绑定已有 Codex 会话进入待审";
    if (detail === "绑定已有 Codex 线程进入待审状态") detail = null;
  } else if (run.action === "analyze") {
    title = "Codex 只读分析方案";
  } else if (run.action === "implement") {
    title = "Codex 编写实现并自测";
  } else if (run.action === "resume") {
    title = "Codex 续接执行";
  } else if (run.action === "fix") {
    title = run.status === "blocked" ? "评审修改暂未派发（已保留问题）" : "Codex 按评审意见修改";
  } else if (run.action === "takeover") {
    title = `${actorLabel} 单端接管`;
    if (detail === "Gemini 单端接管写入权") detail = null;
  } else if (run.action === "pause") {
    title = `${actorLabel} 暂停协同`;
    if (detail === "已暂停并确认停止") detail = null;
  } else if (run.action === "checkpoint") {
    title = `${actorLabel} 记录代码检查点`;
  } else if (run.action === "claim") {
    title = "换绑到新对话继续处理";
  } else if (run.action === "reopen") {
    title = "重新开启已关闭任务";
  } else if (run.action === "steer") {
    title = `${actorLabel} 中途补充指令`;
  } else if (run.action === "review") {
    if (detail?.startsWith("pass:")) {
      const kind = detail.split(":")[1];
      const kindLabel =
        kind === "independent" ? "独立评审"
          : kind === "self" ? "自审"
            : kind === "human" ? "人工复核"
              : "评审";
      title = `${actorLabel} ${kindLabel}通过`;
      detail = null;
    } else if (detail?.startsWith("close:")) {
      title = "关闭任务并归档";
      const rest = detail.slice("close:".length).trim();
      detail = rest || null;
    } else if (detail?.startsWith("unverified:")) {
      title = "标记为未完成验证";
      const rest = detail.slice("unverified:".length).trim();
      detail = rest || null;
    } else {
      title = `${actorLabel} 提交评审`;
    }
  }

  return {
    actorLabel,
    title,
    statusLabel: st.label,
    statusTone: st.tone,
    detail,
  };
}

/**
 * Normalizes a numeric Unix timestamp (seconds or milliseconds) into epoch milliseconds.
 */
export function normalizeEpochMs(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
  return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
}

/**
 * Formats an ISO-8601 string or numeric Unix timestamp (seconds/ms) into concise local time
 * (`HH:mm:ss` for today, `MM-DD HH:mm` otherwise).
 */
export function formatRunTimestamp(value: string | number | null | undefined, nowMs = Date.now()): string {
  if (value === null || value === undefined || value === "") return "";
  let d: Date;
  if (typeof value === "number") {
    const ms = normalizeEpochMs(value);
    if (ms === null) return "";
    d = new Date(ms);
  } else {
    d = new Date(value);
  }
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

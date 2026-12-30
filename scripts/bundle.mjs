#!/usr/bin/env node
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 1. Bundle self-contained MCP App HTML for the right side pane (aux_pane).
const panelBuild = await build({
  entryPoints: [path.join(rootDir, "ui", "panel.ts")],
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  target: ["es2022", "chrome120", "safari17"],
  minify: true,
  sourcemap: false,
});
const panelJs = panelBuild.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const panelTemplate = fs.readFileSync(path.join(rootDir, "ui", "panel.html"), "utf8");
if (!panelTemplate.includes("/*__CODEBATON_PANEL_JS__*/")) {
  throw Error("ui/panel.html 缺少 /*__CODEBATON_PANEL_JS__*/ 占位符。");
}
const panelHtml = panelTemplate.replace("/*__CODEBATON_PANEL_JS__*/", () => panelJs);
const panelOut = path.join(rootDir, "assets", "codex-panel.html");
fs.mkdirSync(path.dirname(panelOut), { recursive: true });
fs.writeFileSync(panelOut, panelHtml, "utf8");
console.log(
  `[bundle] Built CodeBaton aux_pane UI -> ${path.relative(rootDir, panelOut)} (${(Buffer.byteLength(panelHtml, "utf8") / 1024).toFixed(1)} KB)`,
);

// 2. Bundle Node MCP server and standalone local CLI.
const targets = [
  { entry: path.join(rootDir, "src", "index.ts"), out: path.join(rootDir, "scripts", "codebaton.mjs"), label: "MCP server" },
  { entry: path.join(rootDir, "src", "cli.ts"), out: path.join(rootDir, "scripts", "codebaton-cli.mjs"), label: "local CLI" },
];

for (const t of targets) {
  await build({
    entryPoints: [t.entry],
    outfile: t.out,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: false,
    sourcemap: false,
    external: ["node:*"],
    banner: {
      js: [
        'import { createRequire as __agyCreateRequire } from "node:module";',
        "const require = __agyCreateRequire(import.meta.url);",
      ].join("\n"),
    },
  });
  fs.chmodSync(t.out, 0o755);
  console.log(`[bundle] Built CodeBaton ${t.label} -> ${path.relative(rootDir, t.out)}`);
}

#!/usr/bin/env node
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

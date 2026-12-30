import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export function resolveDataDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const shared = env.CODEBATON_DATA_DIR?.trim();
  if (shared) {
    if (!isAbsolute(shared)) throw Error("插件数据目录必须是绝对路径。");
    return shared;
  }
  const explicit = env.PLUGIN_DATA?.trim();
  if (explicit) {
    if (!isAbsolute(explicit)) throw Error("插件数据目录必须是绝对路径。");
    return explicit;
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg && isAbsolute(xdg)) return join(xdg, "codebaton");
  if (!home || !isAbsolute(home)) throw Error("缺少插件数据目录。");

  const xdgDefault = join(home, ".local", "share", "codebaton");
  const globalPluginManifest = join(home, ".gemini", "config", "plugins", "codebaton", "plugin.json");
  const globalPluginData = join(home, ".gemini", "antigravity", "plugin_data", "codebaton");
  if (!existsSync(join(xdgDefault, "bridge.sqlite")) &&
      (existsSync(join(globalPluginData, "bridge.sqlite")) || existsSync(globalPluginManifest))) {
    return globalPluginData;
  }
  return xdgDefault;
}

export function loadConfig() {
  const paths = ["ChatGPT","Codex"].map(name =>
    "/Applications/" + name + ".app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
  return {
    codexBin: process.env.AGY_CODEX_BIN?.trim() || paths.find(p => existsSync(p)) || "codex",
    clientName: "codebaton", clientTitle: "CodeBaton", clientVersion: "0.2.0",
    idleTtlMs: 30_000, rpcTimeoutMs: 20_000,
  };
}
export type BridgeConfig = ReturnType<typeof loadConfig>;

#!/usr/bin/env bash
set -euo pipefail

VERSION="0.2.0"
REPO="${CODEBATON_REPO:-caipengbo/codebaton}"
DEST="${CODEBATON_PLUGIN_DIR:-$HOME/.gemini/config/plugins/codebaton}"
FROM_SOURCE=""
RUN_DOCTOR=1

while [ $# -gt 0 ]; do
  case "$1" in
    --from)
      FROM_SOURCE="${2:-}"
      shift 2
      ;;
    --dest)
      DEST="${2:-}"
      shift 2
      ;;
    --no-doctor)
      RUN_DOCTOR=0
      shift
      ;;
    -h|--help)
      echo "Usage: ./install.sh [--from <dir-or-zip>] [--dest <plugin-dir>] [--no-doctor]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "[warn] CodeBaton 当前仅针对 macOS 适配与验证。" >&2
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[error] 未检测到 Node.js，请先安装 Node.js 22.18+。" >&2
  exit 1
fi

TMP_WORK="$(mktemp -d)"
cleanup() { rm -rf "$TMP_WORK"; }
trap cleanup EXIT

find_payload_dir() {
  local base="$1"
  if [ -f "$base/plugin.json" ] && [ -f "$base/scripts/codebaton.mjs" ]; then
    printf '%s\n' "$base"
    return 0
  fi
  if [ -f "$base/codebaton/plugin.json" ] && [ -f "$base/codebaton/scripts/codebaton.mjs" ]; then
    printf '%s\n' "$base/codebaton"
    return 0
  fi
  return 1
}

SRC_DIR=""

if [ -n "$FROM_SOURCE" ]; then
  if [ -d "$FROM_SOURCE" ]; then
    SRC_DIR="$(find_payload_dir "$FROM_SOURCE" || true)"
  elif [ -f "$FROM_SOURCE" ]; then
    unzip -q "$FROM_SOURCE" -d "$TMP_WORK/unzipped"
    SRC_DIR="$(find_payload_dir "$TMP_WORK/unzipped" || true)"
  fi
  if [ -z "$SRC_DIR" ]; then
    echo "[error] 指定的源不包含有效 CodeBaton 运行文件：$FROM_SOURCE" >&2
    exit 1
  fi
else
  SCRIPT_PATH="${BASH_SOURCE[0]:-}"
  if [ -n "$SCRIPT_PATH" ] && [ -f "$SCRIPT_PATH" ]; then
    SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
    SRC_DIR="$(find_payload_dir "$SCRIPT_DIR" || true)"
  fi
  if [ -z "$SRC_DIR" ] && find_payload_dir "$PWD" >/dev/null 2>&1; then
    SRC_DIR="$(find_payload_dir "$PWD")"
  fi
fi

if [ -z "$SRC_DIR" ]; then
  ZIP_FILE="$TMP_WORK/codebaton-v${VERSION}.zip"
  RELEASE_URL="https://github.com/${REPO}/releases/download/v${VERSION}/codebaton-v${VERSION}.zip"
  echo "[info] Downloading CodeBaton v${VERSION} from ${REPO}..."
  if command -v gh >/dev/null 2>&1 && gh release download "v${VERSION}" -R "$REPO" --pattern "codebaton-v${VERSION}.zip" --dir "$TMP_WORK" >/dev/null 2>&1; then
    :
  elif curl -fsSL "$RELEASE_URL" -o "$ZIP_FILE"; then
    :
  else
    echo "[error] 下载 Release 包失败。若仓库为私有，请先登录 gh CLI，或克隆仓库后在本地执行 ./install.sh。" >&2
    exit 1
  fi
  unzip -q "$ZIP_FILE" -d "$TMP_WORK/unzipped"
  SRC_DIR="$(find_payload_dir "$TMP_WORK/unzipped" || true)"
  if [ -z "$SRC_DIR" ]; then
    echo "[error] Release 压缩包结构异常，缺少 plugin.json 或 scripts/codebaton.mjs。" >&2
    exit 1
  fi
fi

STAGE="$TMP_WORK/stage"
mkdir -p "$STAGE/assets" "$STAGE/rules" "$STAGE/scripts"
cp "$SRC_DIR/plugin.json" "$SRC_DIR/mcp_config.json" "$SRC_DIR/hooks.json" "$STAGE/"
for extra in README.md LICENSE THIRD-PARTY-NOTICES.txt; do
  [ -f "$SRC_DIR/$extra" ] && cp "$SRC_DIR/$extra" "$STAGE/"
done
cp "$SRC_DIR/assets/logo.svg" "$STAGE/assets/"
[ -f "$SRC_DIR/assets/codex-panel.html" ] && cp "$SRC_DIR/assets/codex-panel.html" "$STAGE/assets/"
cp "$SRC_DIR/rules/AGENTS.md" "$STAGE/rules/"
cp "$SRC_DIR/scripts/context.mjs" "$SRC_DIR/scripts/codebaton.mjs" "$SRC_DIR/scripts/codebaton-cli.mjs" "$STAGE/scripts/"
chmod +x "$STAGE/scripts/codebaton.mjs" "$STAGE/scripts/codebaton-cli.mjs"

mkdir -p "$(dirname "$DEST")"
rm -rf "$DEST"
mv "$STAGE" "$DEST"

echo "[ok] Installed CodeBaton v${VERSION} -> $DEST"
if [ "$RUN_DOCTOR" -eq 1 ]; then
  echo "[info] Running environment check (doctor)..."
  node "$DEST/scripts/codebaton-cli.mjs" doctor || true
fi
echo "[next] 重启 Antigravity 桌面端后，即可在所有仓库中使用 CodeBaton（左侧 Plugins -> Installed 查看）。"

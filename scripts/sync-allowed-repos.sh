#!/usr/bin/env bash
#
# 从 songloft-plugin-market 聚合源递归解析所有引用的 GitHub 仓库，
# 生成 owner/* 通配白名单，直接更新 wrangler.toml 中的 ALLOWED_REPOS。
#
# 用法：
#   ./scripts/sync-allowed-repos.sh          # 更新 wrangler.toml
#   ./scripts/sync-allowed-repos.sh --dry-run  # 仅打印，不修改文件

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REGISTRY_URL="https://raw.githubusercontent.com/deerwan/songloft-plugin-market/main/registry.json"
DRY_RUN=false

[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=true

# ---------- 依赖检查 ----------
for cmd in curl jq sort sed; do
  command -v "$cmd" &>/dev/null || { echo "错误：需要 $cmd，请先安装"; exit 1; }
done

# ---------- 递归抓取所有 registry URL 中引用的仓库 ----------
declare -A VISITED_URLS

fetch_repos_from_url() {
  local url="$1"
  [[ -n "${VISITED_URLS[$url]:-}" ]] && return
  VISITED_URLS["$url"]=1

  local json
  json=$(curl -sSfL "$url" 2>/dev/null) || { echo "警告：无法获取 $url" >&2; return; }

  local includes
  includes=$(echo "$json" | jq -r '.includes[]? // empty' 2>/dev/null)
  local plugins
  plugins=$(echo "$json" | jq -r '.plugins[]? // empty' 2>/dev/null)

  for u in $includes $plugins; do
    if [[ "$u" =~ raw\.githubusercontent\.com/([^/]+)/([^/]+) ]]; then
      echo "${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
    fi
  done

  # 递归处理 includes
  for u in $includes; do
    fetch_repos_from_url "$u"
  done
}

echo "正在从聚合源递归解析仓库列表..." >&2

ALL_REPOS=$(
  echo "deerwan/songloft-plugin-market"
  fetch_repos_from_url "$REGISTRY_URL"
)

OWNERS=$(echo "$ALL_REPOS" | cut -d'/' -f1 | sort -uf)
ALLOWED_REPOS=$(echo "$OWNERS" | sed 's|$|/*|' | paste -sd',' - | sed 's/,/, /g')

echo "解析完成，共 $(echo "$OWNERS" | wc -l | tr -d ' ') 个 owner：" >&2
echo "$OWNERS" | sed 's/^/  /' >&2
echo "" >&2
echo "ALLOWED_REPOS = \"$ALLOWED_REPOS\"" >&2

if $DRY_RUN; then
  echo "" >&2
  echo "[dry-run] 不会修改文件。" >&2
  exit 0
fi

# ---------- 更新 wrangler.toml ----------
TOML="$PROJECT_DIR/wrangler.toml"

if [[ ! -f "$TOML" ]]; then
  echo "错误：找不到 $TOML" >&2
  exit 1
fi

# 替换 ALLOWED_REPOS = "..." 这一行
sed -i "s|^ALLOWED_REPOS = \".*\"|ALLOWED_REPOS = \"$ALLOWED_REPOS\"|" "$TOML"

echo "✓ 已更新 $TOML" >&2

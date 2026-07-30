#!/usr/bin/env bash
#
# 从 songloft-plugin-market 聚合源递归解析所有引用的 GitHub 仓库，
# 生成 owner/* 通配白名单，通过 Cloudflare API 更新 Worker 环境变量。
#
# 需要的环境变量（可写在 .env 或 CI secrets 中）：
#   CF_ACCOUNT_ID   - Cloudflare Account ID
#   CF_API_TOKEN    - 拥有 "Workers Scripts: Edit" 权限的 API Token
#   CF_WORKER_NAME  - Worker 名称（默认 cloudflare-github-proxy）
#
# 用法：
#   ./scripts/sync-allowed-repos.sh          # 正常运行
#   ./scripts/sync-allowed-repos.sh --dry-run  # 仅打印，不推送

set -euo pipefail

REGISTRY_URL="https://raw.githubusercontent.com/deerwan/songloft-plugin-market/main/registry.json"
WORKER_NAME="${CF_WORKER_NAME:-cloudflare-github-proxy}"
DRY_RUN=false

[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=true

# ---------- 依赖检查 ----------
for cmd in curl jq sort; do
  command -v "$cmd" &>/dev/null || { echo "错误：需要 $cmd，请先安装"; exit 1; }
done

# ---------- 递归抓取所有 registry URL 中引用的仓库 ----------
declare -A VISITED_URLS  # 防止循环引用

fetch_repos_from_url() {
  local url="$1"
  [[ -n "${VISITED_URLS[$url]:-}" ]] && return
  VISITED_URLS["$url"]=1

  local json
  json=$(curl -sSfL "$url" 2>/dev/null) || { echo "警告：无法获取 $url" >&2; return; }

  # 提取 includes 中的 URL（子 registry）
  local includes
  includes=$(echo "$json" | jq -r '.includes[]? // empty' 2>/dev/null)
  # 提取 plugins 中的 URL
  local plugins
  plugins=$(echo "$json" | jq -r '.plugins[]? // empty' 2>/dev/null)

  # 从所有 URL 中提取 owner/repo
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

# 聚合源自身的仓库也要加入
ALL_REPOS=$(
  echo "deerwan/songloft-plugin-market"
  fetch_repos_from_url "$REGISTRY_URL"
)

# 提取唯一 owner，生成 owner/* 列表
OWNERS=$(echo "$ALL_REPOS" | cut -d'/' -f1 | sort -uf)
ALLOWED_REPOS=$(echo "$OWNERS" | sed 's|$|/*|' | paste -sd',' - | sed 's/,/, /g')

echo "解析完成，共 $(echo "$OWNERS" | wc -l | tr -d ' ') 个 owner：" >&2
echo "$OWNERS" | sed 's/^/  /' >&2
echo "" >&2
echo "ALLOWED_REPOS = \"$ALLOWED_REPOS\"" >&2

if $DRY_RUN; then
  echo "" >&2
  echo "[dry-run] 不会推送到 Cloudflare。" >&2
  exit 0
fi

# ---------- 推送到 Cloudflare ----------
if [[ -z "${CF_ACCOUNT_ID:-}" || -z "${CF_API_TOKEN:-}" ]]; then
  echo "错误：需要设置 CF_ACCOUNT_ID 和 CF_API_TOKEN 环境变量" >&2
  echo "获取方式：" >&2
  echo "  CF_ACCOUNT_ID: Cloudflare Dashboard → Workers → 右侧 Account ID" >&2
  echo "  CF_API_TOKEN:  Cloudflare Dashboard → My Profile → API Tokens → Create Token" >&2
  echo "               选择 'Edit Cloudflare Workers' 模板" >&2
  exit 1
fi

API_BASE="https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/workers/scripts/${WORKER_NAME}/settings"

echo "正在更新 Cloudflare Worker 环境变量..." >&2

# 先获取当前 settings，保留其他变量不变
CURRENT=$(curl -sSf "$API_BASE" \
  -H "Authorization: Bearer ${CF_API_TOKEN}" \
  -H "Content-Type: application/json") || {
  echo "错误：无法获取当前 Worker 设置，请检查 CF_ACCOUNT_ID / CF_API_TOKEN / CF_WORKER_NAME" >&2
  exit 1
}

# 构造 PATCH 请求：只更新 ALLOWED_REPOS
PATCH_BODY=$(jq -n --arg val "$ALLOWED_REPOS" '{
  settings: {
    bindings: [
      {
        type: "plain_text",
        name: "ALLOWED_REPOS",
        text: $val
      }
    ]
  }
}')

RESPONSE=$(curl -sSf -X PATCH "$API_BASE" \
  -H "Authorization: Bearer ${CF_API_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "$PATCH_BODY" 2>&1) || {
  echo "错误：API 调用失败" >&2
  echo "$RESPONSE" >&2
  exit 1
}

SUCCESS=$(echo "$RESPONSE" | jq -r '.success // false')
if [[ "$SUCCESS" == "true" ]]; then
  echo "✓ 已成功更新 ALLOWED_REPOS，立即生效（无需重新部署）。" >&2
else
  echo "错误：Cloudflare API 返回失败" >&2
  echo "$RESPONSE" | jq '.errors' >&2
  exit 1
fi

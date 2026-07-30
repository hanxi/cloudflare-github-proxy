/**
 * cloudflare-github-proxy
 *
 * 把 /<完整 GitHub URL> 转发到 GitHub，并把可访问范围限制在白名单仓库内。
 * 支持 release / raw / archive 下载、git clone/fetch、api.github.com。
 */

const DEFAULT_UA = 'cloudflare-github-proxy'
const MAX_REDIRECTS = 5

/**
 * 不当作代理目标的保留路径。
 *
 * 根路径本身就是代理入口，浏览器和爬虫的自动请求会全部落进 handleProxy ——
 * /favicon.ico 含点，会被解析成 hostname=favicon.ico 然后拿到一个语义莫名的
 * HOST_NOT_ALLOWED。这里提前拦成 404。
 *
 * 注意这只是让错误码准确：请求已经进到 Worker，请求配额照扣。要真拦在 Worker
 * 之前只能靠 zone 上的 WAF / Rate Limiting 规则。
 */
const RESERVED_PATHS = new Set([
  '/favicon.ico',
  '/apple-touch-icon.png',
  '/apple-touch-icon-precomposed.png',
  '/sitemap.xml',
  '/ads.txt',
  '/security.txt',
  '/manifest.json',
])

// ---------------------------------------------------------------- 主机白名单

/**
 * 允许用户直接请求的主机。
 * 只用 Set.has() 精确匹配 —— endsWith('github.com') 会放过 evil-github.com。
 */
const DIRECT_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'api.github.com',
  'gist.github.com',
  'gist.githubusercontent.com',
])

/**
 * 只允许作为重定向落点被内部访问的主机，不接受用户直接请求。
 *
 * 这些主机的路径里不含 owner/repo（release 资源形如
 * /github-production-release-asset/212613049/<uuid>?sig=...&jwt=...），
 * 没法做仓库校验；直接开放就等于开放整个 GitHub 对象存储，白名单形同虚设。
 * 用户必须从 github.com/<owner>/<repo>/releases/download/... 进来，
 * 校验通过后由 fetchFollowing 在 Worker 内部跟随 302。
 */
const REDIRECT_HOSTS = new Set([
  'release-assets.githubusercontent.com', // 2025 起 release 资源的真实落点
  'objects.githubusercontent.com', // 旧落点，存量资源仍在用
  'objects-origin.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'github-cloud.githubusercontent.com',
  'media.githubusercontent.com', // Git LFS
  'user-images.githubusercontent.com',
  'private-user-images.githubusercontent.com',
  'avatars.githubusercontent.com',
  'raw.githubusercontent.com', // /blob/ → /raw/ 链上会出现
  'codeload.github.com', // /archive/ → codeload 链上会出现
  'github.com',
])

/**
 * 落点主机名里带可变哈希、只能用正则匹配的情况。
 *
 * issue/PR 附件（/user-attachments/assets/<uuid> 与旧的 /{owner}/{repo}/assets/...）
 * 最终都 302 到 github-production-user-asset-<hash>.s3.amazonaws.com，子域名里那段
 * 哈希会随 GitHub 环境变，写死进 Set 早晚失效。
 *
 * 正则必须同时锚定 ^ 和 $ —— 少了 $ 就会放过
 * github-production-user-asset-a.s3.amazonaws.com.attacker.io，
 * 那和被明令禁止的 endsWith 匹配是同一个漏洞。
 */
const REDIRECT_HOST_PATTERNS = [/^github-production-user-asset-[0-9a-f]+\.s3\.amazonaws\.com$/]

function isRedirectTargetAllowed(hostname) {
  if (DIRECT_HOSTS.has(hostname) || REDIRECT_HOSTS.has(hostname)) return true
  return REDIRECT_HOST_PATTERNS.some((re) => re.test(hostname))
}

// ---------------------------------------------------------------- 请求头清理

/** 转发给 GitHub 之前必须删掉的请求头 */
const STRIP_REQUEST_HEADERS = [
  // 访客凭据：属于代理域名，与 GitHub 无关，转发过去纯泄露
  'cookie',
  'cookie2',
  // 会指向错误的主机 / 泄露代理自身拓扑
  'host',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-for',
  'x-forwarded-ssl',
  'x-real-ip',
  'forwarded',
  'via',
  'referer',
  'origin',
  // CF 加在入站请求上的，会泄露访客真实 IP 和地理位置
  'cf-connecting-ip',
  'cf-connecting-ipv6',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'cf-worker',
  'cf-ew-via',
  'cdn-loop',
  'true-client-ip',
  // 逐跳头 / 由 runtime 接管，手工带上会算错或被拒
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-authenticate',
  'content-length',
]

/** 返回给访客之前必须删掉的响应头 */
const STRIP_RESPONSE_HEADERS = [
  // 不该以代理域名的名义给访客种 cookie；且带 Set-Cookie 的响应 CF 永不缓存
  'set-cookie',
  'set-cookie2',
  'clear-site-data',
  // 上报端点指向 GitHub，对访客无意义
  'report-to',
  'nel',
  // 上游的 HSTS / 证书固定策略不该套到代理域名上
  'strict-transport-security',
  'public-key-pins',
  'expect-ct',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
]

// ---------------------------------------------------------------- 配置

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback
  return /^(1|true|yes|on)$/i.test(String(value).trim())
}

/** 白名单模式串 → 归一化数组。空数组表示允许全部。 */
export function parseRepoPatterns(raw) {
  return String(raw || '')
    .split(',')
    .map((s) =>
      s
        .trim()
        .toLowerCase()
        .replace(/^\/+|\/+$/g, '')
    )
    .filter(Boolean)
}

function readConfig(env = {}) {
  const maxBytes = Number(env.CACHE_MAX_BYTES)
  return {
    allowedRepos: parseRepoPatterns(env.ALLOWED_REPOS),
    forwardAuthorization: parseBool(env.FORWARD_AUTHORIZATION, false),
    // 只作用于 api.github.com，不受 FORWARD_AUTHORIZATION 影响：私有仓库场景下
    // 访客/下游服务（如 mimusic）需要用自己的 PAT 调 GitHub REST API，
    // github.com/raw/codeload 这些高频匿名路径完全不受此开关影响。
    forwardAuthorizationApi: parseBool(env.FORWARD_AUTHORIZATION_API, false),
    // 运营者自己的 PAT，用于给 api.github.com 的匿名请求兜底提额度
    // （60/小时 -> 5000/小时）。只在访客没有自带 authorization 时才会用上。
    githubToken: env.GITHUB_TOKEN || '',
    allowApiNonRepo: parseBool(env.ALLOW_API_NON_REPO, false),
    allowUserAttachments: parseBool(env.ALLOW_USER_ATTACHMENTS, true),
    cacheEnabled: parseBool(env.CACHE_ENABLED, true),
    cacheApiResponses: parseBool(env.CACHE_API_RESPONSES, false),
    cacheMaxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 50 * 1024 * 1024,
  }
}

// ---------------------------------------------------------------- URL 解析

/**
 * 从 /<rest> 还原目标 URL。
 *
 * 用 href 切片而不是读 pathname：query string 会自动跟着走（不会像旧实现那样丢掉），
 * 也绕开了 pathname 的二次编解码。
 *
 * rest 有三种形态都要吃下：
 *   https://github.com/...   wrangler dev 本地（不折叠斜杠）
 *   https:/github.com/...    线上 —— CF 边缘的 baseline normalization 会把连续斜杠
 *                            合并成一个，且不可关闭。本地能跑线上 400 就是这个原因。
 *   github.com/...           用户省略了协议
 */
export function parseTarget(requestUrl) {
  const url = new URL(requestUrl)

  // +1 是开头那个 '/'
  let rest = url.href.slice(url.origin.length + 1)
  if (!rest) return { code: 'EMPTY_TARGET' }

  const hadScheme = /^https?:\/+/i.test(rest)
  rest = rest.replace(/^(https?):\/+/i, '$1://')
  if (!hadScheme) rest = 'https://' + rest.replace(/^\/+/, '')

  let target
  try {
    target = new URL(rest)
  } catch {
    return { code: 'BAD_TARGET_URL' }
  }

  if (!target.hostname) return { code: 'BAD_TARGET_URL' }
  // 省略协议时第一段必须是主机名。没有这一条，/cli/cli 会被解析成 https://cli/cli，
  // 用户拿到的是 "HOST_NOT_ALLOWED: cli" —— 真实原因是他忘了写 github.com。
  if (!hadScheme && !target.hostname.includes('.')) {
    return {
      code: 'MISSING_HOST',
      detail: `目标 URL 要以主机名开头，如 github.com/<owner>/<repo>/...（当前解析出 "${target.hostname}"）`,
    }
  }
  // 防凭据走私
  if (target.username || target.password) return { code: 'CREDENTIALS_IN_URL' }
  // 防打回自己造成递归
  if (target.hostname === url.hostname) return { code: 'SELF_REFERENCE' }

  target.protocol = 'https:' // 不做明文回源
  target.hash = '' // fragment 不发给上游
  return { target }
}

// ---------------------------------------------------------------- 仓库白名单

/** 该路径本身不绑定任何仓库（如 api.github.com/rate_limit） */
export const NO_REPO = Symbol('no-repo')

const stripGit = (s) => s.replace(/\.git$/i, '')

/**
 * 从目标 URL 提取 owner/repo。
 * 返回 'owner/repo' | NO_REPO（路径不绑定仓库）| null（路径结构非法）
 */
export function extractRepo(hostname, pathname) {
  const seg = pathname.split('/').filter(Boolean)

  switch (hostname) {
    // github.com/{owner}/{repo}/releases/download/... | /archive/... | /{repo}.git/info/refs
    case 'github.com':
      // /user-attachments/assets/<uuid> 是 issue/PR 里上传的图片和视频，uuid 全局
      // 唯一、路径不含 owner/repo。不特判会被当成仓库 "user-attachments/assets" ——
      // 那是个假仓库名，白名单里写上它就能绕过 ALLOW_USER_ATTACHMENTS 开关。
      if (seg[0] === 'user-attachments') return NO_REPO
      return seg.length >= 2 ? `${seg[0]}/${stripGit(seg[1])}` : null

    // codeload.github.com/{owner}/{repo}/tar.gz/refs/tags/v1
    // raw.githubusercontent.com/{owner}/{repo}/{ref}/{path...}
    case 'codeload.github.com':
    case 'raw.githubusercontent.com':
      return seg.length >= 2 ? `${seg[0]}/${stripGit(seg[1])}` : null

    case 'api.github.com':
      if (seg[0] === 'repos' && seg.length >= 3) return `${seg[1]}/${stripGit(seg[2])}`
      // /users/x、/rate_limit、/search、/repositories/{id} 等映射不到具体仓库
      return NO_REPO

    // gist 路径是 /{owner}/{gistId}/raw/...，第二段是 gist id 不是仓库名，
    // 只能退化成按 owner 校验，用 owner/* 表达这个粒度。
    case 'gist.github.com':
    case 'gist.githubusercontent.com':
      return seg.length >= 1 ? `${seg[0]}/*` : null

    default:
      return null
  }
}

/**
 * repo 是否命中白名单。patterns 为空表示允许全部。
 * 大小写不敏感 —— GitHub 的 owner/repo 名本身就不区分大小写。
 */
export function isRepoAllowed(repo, patterns) {
  if (patterns.length === 0) return true
  if (typeof repo !== 'string') return false

  const [owner, name] = repo.toLowerCase().split('/')
  for (const p of patterns) {
    if (p === '*' || p === '*/*') return true
    const [pOwner, pName] = p.split('/')
    if (pOwner !== owner) continue
    if (pName === undefined || pName === '*') return true // "owner" 与 "owner/*" 等价
    // 目标粒度只到 owner（gist），精确到仓库的规则不足以放行它
    if (name === '*') continue
    if (pName === name) return true
  }
  return false
}

// ---------------------------------------------------------------- method 判定

const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'POST'])

/** git 智能 HTTP：ref 协商必须实时，不能缓存 */
function isGitSmartHttp(target) {
  return (
    target.hostname === 'github.com' &&
    (/\/git-upload-pack$/.test(target.pathname) || /\/info\/refs$/.test(target.pathname))
  )
}

/**
 * POST 只开给 git 的只读协商。
 * git-receive-pack（push）不放行 —— 它必然要求转发凭据，风险收益不成立。
 */
function isAllowedPost(target) {
  return target.hostname === 'github.com' && /\/git-upload-pack$/.test(target.pathname)
}

// ---------------------------------------------------------------- 响应头

function applyCacheControl(headers, target) {
  const p = target.pathname
  const isImmutable =
    /\/releases\/download\//.test(p) ||
    target.hostname === 'codeload.github.com' ||
    /\/archive\//.test(p) ||
    // issue/PR 附件按 uuid 寻址，内容永不变。这里的长缓存比 release 更要紧 ——
    // S3 签名只有 X-Amz-Expires=300，缓存一失效就得重新回源换签名。
    // 限定 github.com：raw 上的 /assets/ 是仓库里的目录，跟着分支变。
    (target.hostname === 'github.com' &&
      /^\/(?:user-attachments\/assets|[^/]+\/[^/]+\/assets)\//.test(p)) ||
    // raw + 40 位 commit SHA：内容永不变
    (target.hostname === 'raw.githubusercontent.com' && /^\/[^/]+\/[^/]+\/[0-9a-f]{40}\//i.test(p))

  if (isGitSmartHttp(target)) {
    headers.set('cache-control', 'no-store')
  } else if (isImmutable) {
    headers.set('cache-control', 'public, max-age=2592000, immutable')
  } else if (target.hostname === 'api.github.com') {
    if (!headers.has('cache-control')) headers.set('cache-control', 'public, max-age=60')
  } else if (!headers.has('cache-control')) {
    // raw 的分支引用等，对齐 GitHub 自己的 300s
    headers.set('cache-control', 'public, max-age=300')
  }
}

function buildResponseHeaders(upstream, target) {
  // fetch() 返回的 headers 是 immutable，复制一份才能改
  const headers = new Headers(upstream.headers)
  for (const k of STRIP_RESPONSE_HEADERS) headers.delete(k)

  headers.set('access-control-allow-origin', '*')
  headers.set('access-control-expose-headers', '*')
  headers.set('access-control-allow-methods', 'GET, HEAD, POST, OPTIONS')
  headers.set('timing-allow-origin', '*')

  headers.set('x-content-type-options', 'nosniff')
  // CSP 要保留而不是删除：raw.githubusercontent.com 返回的 default-src 'none'; sandbox
  // 正是阻止代理来的 evil.html 在代理域名下变成存储型 XSS 的东西。上游没给才补。
  if (!headers.has('content-security-policy')) {
    headers.set('content-security-policy', "default-src 'none'; sandbox")
  }

  applyCacheControl(headers, target)
  headers.set('x-proxy-by', DEFAULT_UA)
  return headers
}

// ---------------------------------------------------------------- 错误响应

function deny(status, code, detail) {
  return new Response(`${code}${detail ? ': ' + detail : ''}\n`, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      // 错误响应也要带 CORS，否则浏览器 fetch 只能看到无信息的 network error
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
      'x-proxy-error': code,
    },
  })
}

// ---------------------------------------------------------------- 重定向跟随

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

/**
 * 手动跟随重定向。相比 redirect:'follow' 的三个必要收益：
 *  1. follow 会把 Authorization/Cookie 转发到不同主机（CF 文档明确警告），
 *     而 release 落点是 Azure 签名 URL，多带一个 Authorization 会直接 400。
 *  2. 可以逐跳校验落点主机，否则 github.com 就成了打向任意主机的 SSRF 跳板。
 *  3. 可以限制跳数 —— 每一跳都算一个 subrequest（免费版 50/请求）。
 */
async function fetchFollowing(target, init) {
  let current = target
  let cur = { ...init, redirect: 'manual' }

  for (let hop = 0; ; hop++) {
    const res = await fetch(current.href, cur)
    if (!REDIRECT_STATUS.has(res.status)) return { res, finalUrl: current }

    const loc = res.headers.get('location')
    if (!loc) return { res, finalUrl: current }
    if (hop >= MAX_REDIRECTS) return { code: 'TOO_MANY_REDIRECTS' }
    // request.body 是不可重放的 stream，没法重发，原样把重定向交给客户端
    if (cur.body) return { res, finalUrl: current }

    let next
    try {
      next = new URL(loc, current)
    } catch {
      return { code: 'BAD_REDIRECT' }
    }
    if (next.protocol !== 'https:' && next.protocol !== 'http:') return { code: 'BAD_REDIRECT' }
    if (!isRedirectTargetAllowed(next.hostname)) {
      // 跳出并集通常意味着 GitHub 又换了落点，把主机名带出去便于排查
      return { code: 'REDIRECT_OFF_ALLOWLIST', detail: next.hostname }
    }

    if (next.hostname !== current.hostname) {
      const h = new Headers(cur.headers)
      h.delete('authorization') // 跨主机丢弃凭据：既是安全修复也是功能修复
      h.delete('cookie')
      cur = { ...cur, headers: h }
    }
    if (
      res.status === 303 ||
      ((res.status === 301 || res.status === 302) && cur.method === 'POST')
    ) {
      cur = { ...cur, method: 'GET', body: undefined }
    }
    current = next
  }
}

// ---------------------------------------------------------------- 缓存

/**
 * cache key 用「重定向之前」的规范化目标 URL。
 * release 的最终 URL 带每次都变、约 1 小时过期的 sig/jwt/se 参数，
 * 拿它当 key 永远不会命中。
 *
 * 整个目标 URL 用 encodeURIComponent 塞进单个路径段，避免 ?/#/% 造成歧义；
 * 顺带把 /github.com/x 和 /https://github.com/x 归并到同一条缓存。
 */
function buildCacheKey(requestUrl, target, range) {
  const key = new URL(requestUrl)
  key.search = ''
  key.hash = ''
  key.pathname = '/' + encodeURIComponent(target.href)

  const headers = new Headers()
  // 带 range 时 Cache API 能从整份缓存对象里合成 206
  if (range) headers.set('range', range)
  return new Request(key.toString(), { method: 'GET', headers })
}

function isCacheableTarget(target, cfg) {
  if (isGitSmartHttp(target)) return false
  if (target.hostname === 'api.github.com') return cfg.cacheApiResponses
  return true
}

// ---------------------------------------------------------------- 静态页面

function homepage(request) {
  const { origin } = new URL(request.url)
  const html = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>GitHub Proxy</title>
<style>
  body{max-width:52rem;margin:3rem auto;padding:0 1.2rem;
       font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1f2328}
  h1{font-size:1.5rem;margin-bottom:.2rem}
  p.sub{color:#656d76;margin-top:0}
  pre{background:#f6f8fa;padding:.9rem 1rem;border-radius:6px;overflow-x:auto;font-size:13px}
  code{background:#f6f8fa;padding:.15em .4em;border-radius:4px;font-size:.9em}
  h2{font-size:1.05rem;margin-top:2rem}
</style>
<h1>GitHub Proxy</h1>
<p class="sub">在地址前面加上 <code>${origin}/</code> 即可。</p>

<h2>用法</h2>
<pre>${origin}/https://github.com/cli/cli/releases/download/v2.62.0/gh_2.62.0_linux_amd64.tar.gz
${origin}/https://raw.githubusercontent.com/cli/cli/trunk/README.md
${origin}/https://github.com/cli/cli/archive/refs/heads/trunk.tar.gz
${origin}/https://api.github.com/repos/cli/cli/releases/latest</pre>

<h2>git clone</h2>
<pre>git clone ${origin}/https://github.com/cli/cli.git</pre>

<p class="sub">协议可以省略，但主机名不能省：<code>${origin}/github.com/cli/cli</code><br>
仅代理白名单内的仓库，只支持读取（GET/HEAD/POST 限 git 协商）。</p>
</html>
`
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    },
  })
}

function preflight(request) {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
      'access-control-allow-headers': request.headers.get('access-control-request-headers') || '*',
      'access-control-max-age': '86400',
    },
  })
}

// ---------------------------------------------------------------- 主流程

/** api.github.com 上不绑定仓库的路径：只读、无滥用价值的少数几个放行 */
const SAFE_NON_REPO_PATHS = new Set(['rate_limit', 'meta', 'zen'])

/** issue/PR 附件。新形态全局寻址，旧形态虽带 owner/repo 但落点相同 */
function isUserAttachment(target) {
  return target.hostname === 'github.com' && target.pathname.startsWith('/user-attachments/')
}

function checkAccess(target, cfg) {
  if (!DIRECT_HOSTS.has(target.hostname)) {
    if (REDIRECT_HOSTS.has(target.hostname)) {
      return deny(
        403,
        'REDIRECT_ONLY_HOST',
        `${target.hostname} 的路径不含 owner/repo，无法校验白名单；请从 github.com/<owner>/<repo>/... 访问`
      )
    }
    return deny(403, 'HOST_NOT_ALLOWED', target.hostname)
  }

  // 必须在 NO_REPO 分支之前：附件路径不绑定仓库，归属只能靠开关而不是白名单，
  // 否则会被 ALLOW_API_NON_REPO（那是给 api.github.com 用的）顺带放行
  if (isUserAttachment(target)) {
    if (cfg.allowUserAttachments) return null
    return deny(
      403,
      'ATTACHMENTS_NOT_ALLOWED',
      'issue 附件路径不绑定仓库，如需放行请设置 ALLOW_USER_ATTACHMENTS=true'
    )
  }

  const repo = extractRepo(target.hostname, target.pathname)

  if (repo === NO_REPO) {
    const first = target.pathname.split('/').filter(Boolean)[0] || ''
    if (SAFE_NON_REPO_PATHS.has(first)) return null
    // 白名单一旦生效就默认拒绝，否则 /search/code、/users/x 会把这里变成
    // 通用 GitHub API 中继，白名单被整体绕过
    if (cfg.allowedRepos.length === 0 || cfg.allowApiNonRepo) return null
    return deny(
      403,
      'REPO_NOT_ALLOWED',
      '该 API 路径不绑定仓库，如需放行请设置 ALLOW_API_NON_REPO=true'
    )
  }

  if (repo === null) {
    if (cfg.allowedRepos.length === 0) return null
    return deny(403, 'PATH_NOT_REPO_SCOPED', target.pathname)
  }

  if (!isRepoAllowed(repo, cfg.allowedRepos)) {
    return deny(403, 'REPO_NOT_ALLOWED', repo)
  }
  return null
}

function buildUpstreamHeaders(request, cfg, target) {
  const headers = new Headers(request.headers)
  for (const k of STRIP_REQUEST_HEADERS) headers.delete(k)

  const isApi = target.hostname === 'api.github.com'
  const forwardAuth = cfg.forwardAuthorization || (isApi && cfg.forwardAuthorizationApi)
  if (!forwardAuth) headers.delete('authorization')

  // 访客没带（或没被放行转发）时，用运营者自己的 token 兜底提额度；
  // 只对 api.github.com 生效，且绝不覆盖访客自己的凭据。
  if (!headers.has('authorization') && cfg.githubToken && isApi) {
    headers.set('authorization', `Bearer ${cfg.githubToken}`)
  }

  // 绝对不能删：api.github.com 缺 UA 直接 403，git 智能 HTTP 也依赖它
  if (!headers.has('user-agent')) headers.set('user-agent', DEFAULT_UA)

  return headers
}

async function handleProxy(request, cfg, ctx) {
  const method = request.method.toUpperCase()

  if (!ALLOWED_METHODS.has(method)) {
    const res = deny(405, 'METHOD_NOT_ALLOWED', method)
    res.headers.set('allow', 'GET, HEAD, POST, OPTIONS')
    return res
  }

  const parsed = parseTarget(request.url)
  if (parsed.code) {
    return deny(400, parsed.code, parsed.detail)
  }
  const { target } = parsed

  const denied = checkAccess(target, cfg)
  if (denied) return denied

  if (method === 'POST' && !isAllowedPost(target)) {
    const res = deny(405, 'POST_NOT_ALLOWED', '仅 git-upload-pack 允许 POST')
    res.headers.set('allow', 'GET, HEAD, OPTIONS')
    return res
  }

  const upstreamHeaders = buildUpstreamHeaders(request, cfg, target)
  const hasBody = !(method === 'GET' || method === 'HEAD')

  // 带凭据的请求绝不能进公共缓存 —— 私有内容会落到公共 key 上跨用户泄露。
  // 只看「访客自己的凭据是否被放行转发」，不看最终请求头里有没有 authorization —
  // 否则运营者自己注入的 GITHUB_TOKEN（对所有人返回同一份公共数据，本该可缓存）
  // 会被误判成"带凭据"，白白关掉 CACHE_API_RESPONSES。
  const isApi = target.hostname === 'api.github.com'
  const visitorForwardedAuth =
    (cfg.forwardAuthorization || (isApi && cfg.forwardAuthorizationApi)) &&
    request.headers.has('authorization')
  const hasCredentials = visitorForwardedAuth || upstreamHeaders.has('cookie')
  const cacheable =
    cfg.cacheEnabled && method === 'GET' && !hasCredentials && isCacheableTarget(target, cfg)

  const cache = caches.default
  let cacheKey
  if (cacheable) {
    cacheKey = buildCacheKey(request.url, target, request.headers.get('range'))
    const hit = await cache.match(cacheKey)
    if (hit) {
      const headers = new Headers(hit.headers)
      headers.set('x-proxy-cache', 'HIT')
      return new Response(hit.body, {
        status: hit.status,
        statusText: hit.statusText,
        headers,
      })
    }
  }

  let upstream
  try {
    upstream = await fetchFollowing(target, {
      method,
      headers: upstreamHeaders,
      body: hasBody ? request.body : undefined,
    })
  } catch (err) {
    return deny(502, 'UPSTREAM_FETCH_FAILED', err && err.message)
  }
  if (upstream.code) {
    return deny(502, upstream.code, upstream.detail)
  }

  const { res } = upstream
  const headers = buildResponseHeaders(res, target)
  headers.set('x-proxy-cache', cacheable ? 'MISS' : 'BYPASS')

  const out = new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })

  if (cacheable && res.status === 200) {
    // 只看 content-length 判大小，不必缓冲 body。
    // 缺失（chunked）时放弃缓存 —— 大小未知，put() 还会阻塞后续 put()。
    const len = Number(res.headers.get('content-length'))
    if (Number.isFinite(len) && len > 0 && len <= cfg.cacheMaxBytes) {
      // clone() 必须在返回前调用；缓存的是已经清理过头的那一份
      ctx.waitUntil(cache.put(cacheKey, out.clone()))
    }
  }

  return out
}

export default {
  async fetch(request, env, ctx) {
    try {
      if (request.method.toUpperCase() === 'OPTIONS') return preflight(request)

      const { pathname } = new URL(request.url)

      if (pathname === '/' || pathname === '') return homepage(request)
      if (pathname === '/robots.txt') {
        // 别让爬虫把一个开放代理当免费 CDN 挖
        return new Response('User-agent: *\nDisallow: /\n', {
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        })
      }
      if (pathname === '/healthz') {
        return new Response('ok\n', {
          headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
        })
      }
      // 保留路径必须在 handleProxy 之前判掉：根路径就是代理入口，
      // 否则 /favicon.ico、/.well-known/... 会被当成目标主机名去解析
      if (RESERVED_PATHS.has(pathname) || pathname.startsWith('/.well-known/')) {
        return deny(404, 'NOT_FOUND', pathname)
      }

      return await handleProxy(request, readConfig(env), ctx)
    } catch (err) {
      // 兜住未捕获异常，否则访客会看到 CF 的 1101 错误页
      return deny(502, 'INTERNAL_ERROR', err && err.message)
    }
  },
}

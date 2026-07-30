/**
 * 驱动 worker 的 fetch handler 走完整流程。
 *
 * 本该用 `wrangler dev` + curl 做这层验证，但 workerd 的 V8 沙箱要预留约 1TB
 * 虚拟地址空间，在受 `ulimit -v` 限制的环境里起不来。改成 mock 掉 fetch 和
 * caches 在 node 里跑 —— 覆盖面反而更广，且可重复、能进 CI。
 */
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import worker from '../src/index.js'

const PROXY = 'https://gh.example.com'

/** 记录每一次上游请求，便于断言请求头清理和跳转行为 */
let calls
/** url 前缀 → 预设响应的工厂 */
let routes

function mockFetch(url, init = {}) {
  calls.push({ url, method: init.method, headers: new Headers(init.headers), body: init.body })
  for (const [prefix, make] of routes) {
    if (url.startsWith(prefix)) return Promise.resolve(make(url))
  }
  return Promise.resolve(new Response('not stubbed: ' + url, { status: 599 }))
}

function makeCache() {
  const store = new Map()
  return {
    store,
    async match(request) {
      const hit = store.get(request.url)
      return hit ? hit.clone() : undefined
    },
    async put(request, response) {
      store.set(request.url, response.clone())
    },
  }
}

let cache
let waited

function ctx() {
  return { waitUntil: (p) => waited.push(p) }
}

beforeEach(() => {
  calls = []
  routes = []
  waited = []
  cache = makeCache()
  globalThis.fetch = mockFetch
  globalThis.caches = { default: cache }
})

const env = (over = {}) => ({ ALLOWED_REPOS: 'cli/*', ...over })
const get = (rest, init) => new Request(`${PROXY}/${rest}`, init)
const run = (request, e = env()) => worker.fetch(request, e, ctx())

// ------------------------------------------------------------------ 路由

describe('路由', () => {
  test('根路径返回使用说明，示例用实际域名', async () => {
    const res = await run(new Request(`${PROXY}/`))
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.match(html, /gh\.example\.com\/https:\/\/github\.com/)
    assert.match(res.headers.get('content-type'), /text\/html/)
  })

  test('robots.txt 与 healthz 不被当成代理目标', async () => {
    const robots = await run(new Request(`${PROXY}/robots.txt`))
    assert.match(await robots.text(), /Disallow: \//)
    assert.equal((await run(new Request(`${PROXY}/healthz`))).status, 200)
    assert.equal(calls.length, 0)
  })

  test('保留路径 404，不去解析成目标主机', async () => {
    // 无前缀入口下 /favicon.ico 会被解析成 hostname=favicon.ico，
    // 拿到语义莫名的 HOST_NOT_ALLOWED；这些浏览器自动请求要提前拦掉
    for (const p of ['/favicon.ico', '/sitemap.xml', '/.well-known/acme-challenge/x']) {
      const res = await run(new Request(`${PROXY}${p}`))
      assert.equal(res.status, 404, p)
      assert.equal(res.headers.get('x-proxy-error'), 'NOT_FOUND', p)
    }
    assert.equal(calls.length, 0)
  })

  test('缺主机名的路径报 MISSING_HOST 而不是含糊的 403', async () => {
    const res = await run(new Request(`${PROXY}/cli/cli`))
    assert.equal(res.status, 400)
    assert.equal(res.headers.get('x-proxy-error'), 'MISSING_HOST')
    assert.match(await res.text(), /github\.com/, '错误信息要告诉用户正确写法')
    assert.equal(calls.length, 0)
  })

  test('OPTIONS 本地应答预检，不打上游', async () => {
    const res = await run(new Request(`${PROXY}/https://github.com/cli/cli`, { method: 'OPTIONS' }))
    assert.equal(res.status, 204)
    assert.equal(res.headers.get('access-control-allow-origin'), '*')
    assert.equal(calls.length, 0)
  })
})

// ------------------------------------------------------------------ 访问控制

describe('访问控制', () => {
  test('白名单内的仓库放行', async () => {
    routes.push(['https://raw.githubusercontent.com/', () => new Response('# hi', { status: 200 })])
    const res = await run(get('https://raw.githubusercontent.com/cli/cli/trunk/README.md'))
    assert.equal(res.status, 200)
    assert.equal(await res.text(), '# hi')
  })

  test('线上折叠斜杠形态走完整流程 —— 这是真实到达 Worker 的样子', async () => {
    // CF 边缘把 /https://github.com/... 折叠成 /https:/github.com/...，不可关闭。
    // 纯函数层有等价性测试，但整条链（含 cache key）也得跑得通。
    routes.push(['https://raw.githubusercontent.com/', () => new Response('# hi', { status: 200 })])
    const res = await run(get('https:/raw.githubusercontent.com/cli/cli/trunk/README.md'))
    assert.equal(res.status, 200)
    assert.equal(calls[0].url, 'https://raw.githubusercontent.com/cli/cli/trunk/README.md')
  })

  test('白名单外的仓库 403，且完全不打上游', async () => {
    const res = await run(get('https://github.com/torvalds/linux/archive/master.tar.gz'))
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('x-proxy-error'), 'REPO_NOT_ALLOWED')
    assert.equal(calls.length, 0, '被拒的请求不应产生上游流量')
  })

  test('后缀伪造的主机 403', async () => {
    for (const host of ['evil-github.com', 'github.com.evil.io']) {
      const res = await run(get(`https://${host}/cli/cli`))
      assert.equal(res.status, 403, host)
      assert.equal(res.headers.get('x-proxy-error'), 'HOST_NOT_ALLOWED')
    }
    assert.equal(calls.length, 0)
  })

  test('直接请求仅限跳转落点的主机被拒', async () => {
    const res = await run(get('https://release-assets.githubusercontent.com/x/y'))
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('x-proxy-error'), 'REDIRECT_ONLY_HOST')
  })

  test('错误响应也带 CORS 头', async () => {
    // 否则浏览器 fetch 读不到状态码，只会看到无信息的 network error
    const res = await run(get('https://github.com/torvalds/linux'))
    assert.equal(res.headers.get('access-control-allow-origin'), '*')
  })

  test('空白名单放行任意仓库', async () => {
    routes.push(['https://github.com/', () => new Response('ok', { status: 200 })])
    const res = await run(get('https://github.com/torvalds/linux'), env({ ALLOWED_REPOS: '' }))
    assert.equal(res.status, 200)
  })

  test('白名单生效时 api.github.com 的非仓库路径被拒', async () => {
    const res = await run(get('https://api.github.com/search/code?q=x'))
    assert.equal(res.status, 403)
  })

  test('ALLOW_API_NON_REPO=true 时放行', async () => {
    routes.push(['https://api.github.com/', () => new Response('[]', { status: 200 })])
    const res = await run(
      get('https://api.github.com/search/code?q=x'),
      env({ ALLOW_API_NON_REPO: 'true' })
    )
    assert.equal(res.status, 200)
  })

  test('/rate_limit 始终放行', async () => {
    routes.push(['https://api.github.com/', () => new Response('{}', { status: 200 })])
    assert.equal((await run(get('https://api.github.com/rate_limit'))).status, 200)
  })
})

// ------------------------------------------------------------------ issue 附件

describe('issue/PR 附件', () => {
  /** 真实链路：github.com 302 到带 AWS 签名的 S3，签名 5 分钟过期 */
  function stubAttachment(prefix) {
    routes.push([
      prefix,
      () =>
        new Response(null, {
          status: 302,
          headers: {
            location:
              'https://github-production-user-asset-6210df.s3.amazonaws.com/1/2.png' +
              '?X-Amz-Signature=deadbeef&X-Amz-Expires=300',
          },
        }),
    ])
    routes.push([
      'https://github-production-user-asset-6210df.s3.amazonaws.com/',
      () =>
        new Response('PNG', {
          status: 200,
          headers: { 'content-length': '3', 'content-type': 'image/png' },
        }),
    ])
  }

  test('新形态默认放行，且内部跟随到 S3 落点', async () => {
    // 落点子域名带可变哈希，Set.has() 匹配不到，靠 REDIRECT_HOST_PATTERNS
    stubAttachment('https://github.com/user-attachments/')
    const res = await run(get('https://github.com/user-attachments/assets/2cf4f67e-2e40-435b'))
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'PNG')
    assert.match(calls[1].url, /github-production-user-asset-6210df\.s3\.amazonaws\.com/)
  })

  test('旧形态带 owner/repo，仍受白名单约束', async () => {
    stubAttachment('https://github.com/cli/cli/assets/')
    const ok = await run(get('https://github.com/cli/cli/assets/1502855/04f7ee72'))
    assert.equal(ok.status, 200)

    // 白名单是 cli/*，别人的仓库照样拒 —— 开关只管不绑定仓库的新形态
    const denied = await run(get('https://github.com/torvalds/linux/assets/1/abc'))
    assert.equal(denied.status, 403)
    assert.equal(denied.headers.get('x-proxy-error'), 'REPO_NOT_ALLOWED')
  })

  test('ALLOW_USER_ATTACHMENTS=false 时拒绝新形态', async () => {
    const res = await run(
      get('https://github.com/user-attachments/assets/2cf4f67e'),
      env({ ALLOW_USER_ATTACHMENTS: 'false' })
    )
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('x-proxy-error'), 'ATTACHMENTS_NOT_ALLOWED')
    assert.equal(calls.length, 0)
  })

  test('关闭开关后不能靠 ALLOW_API_NON_REPO 绕开', async () => {
    // 两者都走 NO_REPO，共用一个分支就会互相放行
    const res = await run(
      get('https://github.com/user-attachments/assets/2cf4f67e'),
      env({ ALLOW_USER_ATTACHMENTS: 'false', ALLOW_API_NON_REPO: 'true' })
    )
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('x-proxy-error'), 'ATTACHMENTS_NOT_ALLOWED')
  })

  test('关闭开关后不能靠白名单写假仓库名绕开', async () => {
    const res = await run(
      get('https://github.com/user-attachments/assets/2cf4f67e'),
      env({ ALLOW_USER_ATTACHMENTS: 'false', ALLOWED_REPOS: 'user-attachments/assets' })
    )
    assert.equal(res.status, 403)
    assert.equal(calls.length, 0)
  })

  test('S3 落点只认锚定的完整主机名', async () => {
    // 少个 $ 锚点就会放过 ...s3.amazonaws.com.attacker.io
    routes.push([
      'https://github.com/user-attachments/',
      () =>
        new Response(null, {
          status: 302,
          headers: {
            location:
              'https://github-production-user-asset-6210df.s3.amazonaws.com.attacker.io/x.png',
          },
        }),
    ])
    const res = await run(get('https://github.com/user-attachments/assets/2cf4f67e'))
    assert.equal(res.status, 502)
    assert.equal(res.headers.get('x-proxy-error'), 'REDIRECT_OFF_ALLOWLIST')
    assert.match(await res.text(), /attacker\.io/)
  })

  test('附件按 immutable 长缓存 —— S3 签名只有 300 秒', async () => {
    stubAttachment('https://github.com/user-attachments/')
    const res = await run(get('https://github.com/user-attachments/assets/2cf4f67e'))
    assert.match(res.headers.get('cache-control'), /immutable/)
  })

  test('raw 上的 /assets/ 目录不算附件，不给 immutable', async () => {
    // 那是仓库里的普通目录，跟着分支变
    routes.push(['https://raw.githubusercontent.com/', () => new Response('x', { status: 200 })])
    const res = await run(get('https://raw.githubusercontent.com/cli/cli/trunk/assets/logo.png'))
    assert.doesNotMatch(res.headers.get('cache-control'), /immutable/)
  })
})

// ------------------------------------------------------------------ method

describe('method 限制', () => {
  test('PUT/PATCH/DELETE 一律 405 且带 Allow', async () => {
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const res = await run(get('https://api.github.com/repos/cli/cli', { method }))
      assert.equal(res.status, 405, method)
      assert.match(res.headers.get('allow'), /GET/)
    }
    assert.equal(calls.length, 0)
  })

  test('POST 只放行 git-upload-pack', async () => {
    routes.push(['https://github.com/', () => new Response('pack', { status: 200 })])
    const ok = await run(
      get('https://github.com/cli/cli.git/git-upload-pack', {
        method: 'POST',
        body: 'want abc',
        duplex: 'half',
      })
    )
    assert.equal(ok.status, 200)

    const bad = await run(
      get('https://api.github.com/repos/cli/cli/issues', {
        method: 'POST',
        body: '{}',
        duplex: 'half',
      })
    )
    assert.equal(bad.status, 405)
    assert.equal(bad.headers.get('x-proxy-error'), 'POST_NOT_ALLOWED')
  })

  test('git-receive-pack（push）被拒', async () => {
    const res = await run(
      get('https://github.com/cli/cli.git/git-receive-pack', {
        method: 'POST',
        body: 'x',
        duplex: 'half',
      })
    )
    assert.equal(res.status, 405)
  })
})

// ------------------------------------------------------------------ 请求头

describe('请求头清理', () => {
  test('删掉访客凭据与 CF 内部头，保留 UA 和 range', async () => {
    routes.push(['https://raw.githubusercontent.com/', () => new Response('x', { status: 200 })])
    await run(
      get('https://raw.githubusercontent.com/cli/cli/trunk/README.md', {
        headers: {
          cookie: 'session=secret',
          authorization: 'Bearer leak-me',
          'cf-connecting-ip': '1.2.3.4',
          'x-forwarded-for': '1.2.3.4',
          referer: 'https://internal.example.com/page',
          'user-agent': 'curl/8',
          range: 'bytes=0-99',
        },
      })
    )
    const h = calls[0].headers
    for (const k of ['cookie', 'authorization', 'cf-connecting-ip', 'x-forwarded-for', 'referer']) {
      assert.equal(h.get(k), null, `${k} 不应转发给 GitHub`)
    }
    assert.equal(h.get('user-agent'), 'curl/8')
    assert.equal(h.get('range'), 'bytes=0-99', 'range 要保留以支持断点续传')
  })

  test('缺失 UA 时补默认值 —— api.github.com 缺 UA 会 403', async () => {
    routes.push(['https://api.github.com/', () => new Response('{}', { status: 200 })])
    await run(get('https://api.github.com/repos/cli/cli'))
    assert.match(calls[0].headers.get('user-agent'), /cloudflare-github-proxy/)
  })

  test('FORWARD_AUTHORIZATION=true 时才转发 Authorization', async () => {
    routes.push(['https://api.github.com/', () => new Response('{}', { status: 200 })])
    await run(
      get('https://api.github.com/repos/cli/cli', { headers: { authorization: 'Bearer tok' } }),
      env({ FORWARD_AUTHORIZATION: 'true' })
    )
    assert.equal(calls[0].headers.get('authorization'), 'Bearer tok')
  })
})

// ------------------------------------------------------------------ GITHUB_TOKEN / FORWARD_AUTHORIZATION_API

describe('GITHUB_TOKEN 服务端注入与 FORWARD_AUTHORIZATION_API', () => {
  test('配置 GITHUB_TOKEN 后，api.github.com 的匿名请求自动带上', async () => {
    routes.push(['https://api.github.com/', () => new Response('{}', { status: 200 })])
    await run(get('https://api.github.com/repos/cli/cli'), env({ GITHUB_TOKEN: 'srv-tok' }))
    assert.equal(calls[0].headers.get('authorization'), 'Bearer srv-tok')
  })

  test('GITHUB_TOKEN 不影响其他主机', async () => {
    routes.push(['https://raw.githubusercontent.com/', () => new Response('x', { status: 200 })])
    await run(
      get('https://raw.githubusercontent.com/cli/cli/trunk/README.md'),
      env({ GITHUB_TOKEN: 'srv-tok' })
    )
    assert.equal(calls[0].headers.get('authorization'), null)
  })

  test('FORWARD_AUTHORIZATION_API=false 时访客自带的 Authorization 被拒，落回服务端 token', async () => {
    routes.push(['https://api.github.com/', () => new Response('{}', { status: 200 })])
    await run(
      get('https://api.github.com/repos/cli/cli', { headers: { authorization: 'Bearer visitor' } }),
      env({ GITHUB_TOKEN: 'srv-tok', FORWARD_AUTHORIZATION_API: 'false' })
    )
    assert.equal(calls[0].headers.get('authorization'), 'Bearer srv-tok')
  })

  test('FORWARD_AUTHORIZATION_API=true 时访客自带的 token 优先于服务端 token', async () => {
    routes.push(['https://api.github.com/', () => new Response('{}', { status: 200 })])
    await run(
      get('https://api.github.com/repos/cli/cli', { headers: { authorization: 'Bearer visitor' } }),
      env({ GITHUB_TOKEN: 'srv-tok', FORWARD_AUTHORIZATION_API: 'true' })
    )
    assert.equal(calls[0].headers.get('authorization'), 'Bearer visitor')
  })

  test('FORWARD_AUTHORIZATION_API=true 不影响 github.com/raw/codeload', async () => {
    routes.push(['https://raw.githubusercontent.com/', () => new Response('x', { status: 200 })])
    await run(
      get('https://raw.githubusercontent.com/cli/cli/trunk/README.md', {
        headers: { authorization: 'Bearer visitor' },
      }),
      env({ FORWARD_AUTHORIZATION_API: 'true' })
    )
    assert.equal(calls[0].headers.get('authorization'), null)
  })

  test('跨主机跳转时服务端注入的 token 同样被丢弃', async () => {
    routes.push([
      'https://api.github.com/repos/cli/cli/releases/assets/',
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://release-assets.githubusercontent.com/a/b?sig=abc' },
        }),
    ])
    routes.push([
      'https://release-assets.githubusercontent.com/',
      () => new Response('BIN', { status: 200, headers: { 'content-length': '3' } }),
    ])
    await run(
      get('https://api.github.com/repos/cli/cli/releases/assets/1'),
      env({ GITHUB_TOKEN: 'srv-tok' })
    )
    assert.equal(calls[0].headers.get('authorization'), 'Bearer srv-tok', '第一跳应带服务端 token')
    assert.equal(calls[1].headers.get('authorization'), null, '跨主机后必须丢弃')
  })

  test('缓存判定：服务端 token 不算"带凭据"，CACHE_API_RESPONSES=true 时仍可缓存', async () => {
    routes.push([
      'https://api.github.com/',
      () => new Response('{}', { status: 200, headers: { 'content-length': '2' } }),
    ])
    const res = await run(
      get('https://api.github.com/repos/cli/cli'),
      env({ GITHUB_TOKEN: 'srv-tok', CACHE_API_RESPONSES: 'true' })
    )
    assert.equal(res.headers.get('x-proxy-cache'), 'MISS')
    await Promise.all(waited)
    assert.equal(cache.store.size, 1)
  })

  test('缓存判定：访客自带 token（FORWARD_AUTHORIZATION_API=true）仍然跳过缓存', async () => {
    routes.push([
      'https://api.github.com/',
      () => new Response('{}', { status: 200, headers: { 'content-length': '2' } }),
    ])
    const res = await run(
      get('https://api.github.com/repos/cli/cli', { headers: { authorization: 'Bearer visitor' } }),
      env({ FORWARD_AUTHORIZATION_API: 'true', CACHE_API_RESPONSES: 'true' })
    )
    assert.equal(res.headers.get('x-proxy-cache'), 'BYPASS')
    await Promise.all(waited)
    assert.equal(cache.store.size, 0)
  })
})

// ------------------------------------------------------------------ 重定向

describe('重定向跟随', () => {
  /** 模拟 release 下载：github.com 302 到带签名的 release-assets */
  function stubRelease() {
    routes.push([
      'https://github.com/cli/cli/releases/download/',
      () =>
        new Response(null, {
          status: 302,
          headers: {
            location:
              'https://release-assets.githubusercontent.com/github-production-release-asset/1/uuid?sig=abc&jwt=xyz',
          },
        }),
    ])
    routes.push([
      'https://release-assets.githubusercontent.com/',
      () => new Response('BINARY', { status: 200, headers: { 'content-length': '6' } }),
    ])
  }

  test('release 在内部跟随 302，返回 200 而不是重定向', async () => {
    stubRelease()
    const res = await run(get('https://github.com/cli/cli/releases/download/v1/app.zip'))
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'BINARY')
    assert.equal(calls.length, 2, '应该有 github.com 和 release-assets 两跳')
    assert.match(calls[1].url, /release-assets/)
  })

  test('跨主机跳转时丢弃 Authorization', async () => {
    // release 落点是 Azure 签名 URL，多带一个 Authorization 会直接 400；
    // redirect:'follow' 做不到这一点，这正是必须手写跳转循环的原因。
    stubRelease()
    await run(
      get('https://github.com/cli/cli/releases/download/v1/app.zip', {
        headers: { authorization: 'Bearer tok' },
      }),
      env({ FORWARD_AUTHORIZATION: 'true' })
    )
    assert.equal(calls[0].headers.get('authorization'), 'Bearer tok', '第一跳应带凭据')
    assert.equal(calls[1].headers.get('authorization'), null, '跨主机后必须丢弃')
  })

  test('跳到白名单外的主机 → 502，并报出主机名', async () => {
    routes.push([
      'https://github.com/cli/cli/releases/',
      () =>
        new Response(null, { status: 302, headers: { location: 'https://evil.example.com/x' } }),
    ])
    const res = await run(get('https://github.com/cli/cli/releases/download/v1/a.zip'))
    assert.equal(res.status, 502)
    assert.equal(res.headers.get('x-proxy-error'), 'REDIRECT_OFF_ALLOWLIST')
    assert.match(await res.text(), /evil\.example\.com/)
  })

  test('跳转成环时在限次后放弃', async () => {
    routes.push([
      'https://github.com/cli/cli/loop',
      (url) => new Response(null, { status: 302, headers: { location: url } }),
    ])
    const res = await run(get('https://github.com/cli/cli/loop'))
    assert.equal(res.status, 502)
    assert.equal(res.headers.get('x-proxy-error'), 'TOO_MANY_REDIRECTS')
  })

  test('上游异常转 502 而不是 CF 错误页', async () => {
    routes.push([
      'https://github.com/',
      () => {
        throw new Error('boom')
      },
    ])
    const res = await run(get('https://github.com/cli/cli'))
    assert.equal(res.status, 502)
  })
})

// ------------------------------------------------------------------ 响应头

describe('响应头', () => {
  test('删 set-cookie / HSTS，加 CORS 与 nosniff', async () => {
    routes.push([
      'https://raw.githubusercontent.com/',
      () =>
        new Response('x', {
          status: 200,
          headers: {
            'set-cookie': 'a=b',
            'strict-transport-security': 'max-age=31536000',
            nel: '{}',
          },
        }),
    ])
    const res = await run(get('https://raw.githubusercontent.com/cli/cli/trunk/README.md'))
    assert.equal(res.headers.get('set-cookie'), null)
    assert.equal(res.headers.get('strict-transport-security'), null)
    assert.equal(res.headers.get('nel'), null)
    assert.equal(res.headers.get('access-control-allow-origin'), '*')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  })

  test('保留上游 CSP —— 它是防存储型 XSS 的关键', async () => {
    routes.push([
      'https://raw.githubusercontent.com/',
      () =>
        new Response('<script>alert(1)</script>', {
          status: 200,
          headers: { 'content-security-policy': "default-src 'none'; sandbox" },
        }),
    ])
    const res = await run(get('https://raw.githubusercontent.com/cli/cli/trunk/x.html'))
    assert.match(res.headers.get('content-security-policy'), /sandbox/)
  })

  test('上游没给 CSP 时补一个', async () => {
    routes.push(['https://raw.githubusercontent.com/', () => new Response('x', { status: 200 })])
    const res = await run(get('https://raw.githubusercontent.com/cli/cli/trunk/x.html'))
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/)
  })

  test('release 标记为 immutable，git 协商标记 no-store', async () => {
    routes.push([
      'https://github.com/cli/cli/releases/',
      () => new Response('b', { status: 200, headers: { 'content-length': '1' } }),
    ])
    const rel = await run(get('https://github.com/cli/cli/releases/download/v1/a.zip'))
    assert.match(rel.headers.get('cache-control'), /immutable/)

    routes.push([
      'https://github.com/cli/cli.git/info/refs',
      () => new Response('refs', { status: 200 }),
    ])
    const git = await run(get('https://github.com/cli/cli.git/info/refs?service=git-upload-pack'))
    assert.equal(git.headers.get('cache-control'), 'no-store')
  })
})

// ------------------------------------------------------------------ 缓存

describe('缓存', () => {
  const stubRaw = (len = '4') =>
    routes.push([
      'https://raw.githubusercontent.com/',
      () => new Response('data', { status: 200, headers: { 'content-length': len } }),
    ])

  test('首次 MISS，写入缓存后再次请求 HIT', async () => {
    stubRaw()
    const url = 'https://raw.githubusercontent.com/cli/cli/trunk/README.md'

    const first = await run(get(url))
    assert.equal(first.headers.get('x-proxy-cache'), 'MISS')
    await first.text()
    await Promise.all(waited)
    assert.equal(cache.store.size, 1)

    const second = await run(get(url))
    assert.equal(second.headers.get('x-proxy-cache'), 'HIT')
    assert.equal(await second.text(), 'data')
  })

  test('cache key 用重定向前的 URL —— 否则 release 永远不命中', async () => {
    // 最终 URL 带每次都变、1 小时过期的 sig/jwt，拿它做 key 必然全 MISS
    routes.push([
      'https://github.com/cli/cli/releases/download/',
      () =>
        new Response(null, {
          status: 302,
          headers: {
            location: `https://release-assets.githubusercontent.com/a/b?sig=${calls.length}`,
          },
        }),
    ])
    routes.push([
      'https://release-assets.githubusercontent.com/',
      () => new Response('BIN', { status: 200, headers: { 'content-length': '3' } }),
    ])

    const url = 'https://github.com/cli/cli/releases/download/v1/app.zip'
    const first = await run(get(url))
    await first.text()
    await Promise.all(waited)

    const second = await run(get(url))
    assert.equal(second.headers.get('x-proxy-cache'), 'HIT', '签名变化不应影响命中')
    assert.equal(await second.text(), 'BIN')
  })

  test('省略协议与完整 URL 归并到同一条缓存', async () => {
    stubRaw()
    const first = await run(get('https://raw.githubusercontent.com/cli/cli/trunk/README.md'))
    await first.text()
    await Promise.all(waited)

    const second = await run(get('raw.githubusercontent.com/cli/cli/trunk/README.md'))
    assert.equal(second.headers.get('x-proxy-cache'), 'HIT')
  })

  test('带凭据的请求跳过缓存 —— 防私有内容落到公共 key', async () => {
    routes.push([
      'https://api.github.com/',
      () => new Response('{}', { status: 200, headers: { 'content-length': '2' } }),
    ])
    const res = await run(
      get('https://api.github.com/repos/cli/cli', { headers: { authorization: 'Bearer tok' } }),
      env({ FORWARD_AUTHORIZATION: 'true', CACHE_API_RESPONSES: 'true' })
    )
    assert.equal(res.headers.get('x-proxy-cache'), 'BYPASS')
    await Promise.all(waited)
    assert.equal(cache.store.size, 0)
  })

  test('超过 CACHE_MAX_BYTES 的响应不写缓存', async () => {
    stubRaw('999999')
    const res = await run(
      get('https://raw.githubusercontent.com/cli/cli/trunk/big.bin'),
      env({ CACHE_MAX_BYTES: '100' })
    )
    assert.equal(res.headers.get('x-proxy-cache'), 'MISS')
    await Promise.all(waited)
    assert.equal(cache.store.size, 0, '大文件不该占缓存配额')
  })

  test('缺 content-length（chunked）不写缓存', async () => {
    routes.push(['https://raw.githubusercontent.com/', () => new Response('data', { status: 200 })])
    const res = await run(get('https://raw.githubusercontent.com/cli/cli/trunk/x'))
    await res.text()
    await Promise.all(waited)
    assert.equal(cache.store.size, 0)
  })

  test('git 协商与非 200 不写缓存', async () => {
    routes.push([
      'https://github.com/cli/cli.git/info/refs',
      () => new Response('refs', { status: 200, headers: { 'content-length': '4' } }),
    ])
    const git = await run(get('https://github.com/cli/cli.git/info/refs?service=git-upload-pack'))
    assert.equal(git.headers.get('x-proxy-cache'), 'BYPASS')

    routes.push([
      'https://raw.githubusercontent.com/',
      () => new Response('nope', { status: 404, headers: { 'content-length': '4' } }),
    ])
    const miss = await run(get('https://raw.githubusercontent.com/cli/cli/trunk/absent'))
    assert.equal(miss.status, 404)
    await Promise.all(waited)
    assert.equal(cache.store.size, 0)
  })

  test('CACHE_ENABLED=false 时全部 BYPASS', async () => {
    stubRaw()
    const res = await run(
      get('https://raw.githubusercontent.com/cli/cli/trunk/README.md'),
      env({ CACHE_ENABLED: 'false' })
    )
    assert.equal(res.headers.get('x-proxy-cache'), 'BYPASS')
  })

  test('api.github.com 默认不进缓存', async () => {
    routes.push([
      'https://api.github.com/',
      () => new Response('{}', { status: 200, headers: { 'content-length': '2' } }),
    ])
    const res = await run(get('https://api.github.com/repos/cli/cli'))
    assert.equal(res.headers.get('x-proxy-cache'), 'BYPASS')
  })
})

# AGENTS.md

This file provides guidance to AI when working with code in this repository.

## 命令

包管理器统一用 npm（锁文件是 `package-lock.json`，**不要**再生成 `yarn.lock` ——
Cloudflare 构建环境按锁文件挑包管理器，见下文陷阱）：

```bash
npm test                                              # 全部测试（78 个）
node --test test/proxy.test.js                         # 单个文件
node --test --test-name-pattern '折叠斜杠' 'test/**/*.test.js'   # 单个用例
npm run build                                          # wrangler deploy --dry-run，校验构建与 vars 绑定
npm run format                                         # prettier --write
npx wrangler deploy                                    # 部署
```

## 架构

一个 Cloudflare Worker，全部逻辑在 `src/index.js`（ES Module，`export default { fetch }`）。
`parseTarget` / `extractRepo` / `isRepoAllowed` / `parseRepoPatterns` / `NO_REPO` 导出给测试用。

请求流：`fetch()` 路由分发（OPTIONS → `/` → `/robots.txt` → `/healthz` →
`RESERVED_PATHS` 404 → 其余一切交给 `handleProxy`）
→ `handleProxy` → `parseTarget` 还原目标 URL → `checkAccess` 校验主机与仓库
→ 查缓存 → `fetchFollowing` 回源 → `buildResponseHeaders` → 写缓存。

配置全部走 `wrangler.toml` 的 `[vars]`，由 `readConfig(env)` 读取。用户可见的配置说明在 README。

## 改动时的陷阱

这些设计不是随意写的，改之前先读代码里的注释：

**主机白名单分两级，不能合并。** `DIRECT_HOSTS` 允许用户直接请求；`REDIRECT_HOSTS`
只允许作为跳转落点。原因是 `release-assets.githubusercontent.com` 这类主机的路径是
`/github-production-release-asset/<id>/<uuid>?sig=...`，**不含 owner/repo**，无法校验白名单
—— 把它放进 `DIRECT_HOSTS` 等于让整个白名单失效。

**主机匹配只用 `Set.has()`，绝不用 `endsWith`。** `endsWith('github.com')` 会放过
`evil-github.com`。唯一的例外是 `REDIRECT_HOST_PATTERNS`：issue 附件落点
`github-production-user-asset-<hash>.s3.amazonaws.com` 的子域名带可变哈希，只能用正则。
那些正则**必须同时锚定 `^` 和 `$`** —— 少了 `$` 就会放过
`...s3.amazonaws.com.attacker.io`，和 `endsWith` 是同一个漏洞。

**issue 附件有两种形态，只有旧的那种能走白名单。** `/{owner}/{repo}/assets/{userId}/{uuid}`
可以正常提取仓库；2023 年底起的 `/user-attachments/assets/{uuid}` 不含 owner/repo，
`extractRepo` 对它返回 `NO_REPO`（不能返回 `user-attachments/assets` —— 那是个假仓库名，
写进白名单就能绕过开关），由 `ALLOW_USER_ATTACHMENTS` 单独控制。这个判断在 `checkAccess`
里必须排在 `NO_REPO` 分支**之前**，否则会被 `ALLOW_API_NON_REPO`（那是给 api.github.com
用的）顺带放行。

**`redirect: 'manual'` + 手写 `fetchFollowing` 是刻意的，别改回 `'follow'`。**
follow 会把 `Authorization` 跨主机转发（CF 文档明确警告），而 release 落点是 Azure 签名 URL，
多带一个 auth 机制会直接 400；follow 也无法逐跳校验落点主机，会让 github.com 变成 SSRF 跳板。

**cache key 用的是重定向之前的 URL。** 改成 `response.url` 会让 release 缓存永远不命中 ——
最终地址带每次都变、约 1 小时过期的 `sig`/`jwt`。

**CF 边缘会把 URL 里连续的斜杠折叠成一个，`wrangler dev` 本地不会。** 所以线上到达
Worker 的是 `https:/github.com/...`（单斜杠）。`parseTarget` 用正则同时吃下两种形态；
改动它必须跑 `test/proxy.test.js` 里的等价性测试 —— 本地跑不出折叠场景。

**代理入口就是根路径，没有任何前缀。** 两个后果：新增任何非代理端点都必须同时加进
`RESERVED_PATHS`（或在路由里提前判掉），否则会被 `parseTarget` 当成目标主机名；
`parseTarget` 也因此要求省略协议时第一段含 `.`，不然 `/cli/cli` 会解析成
`https://cli/cli`，用户看到的是 `HOST_NOT_ALLOWED: cli` 而真实原因是忘写
`github.com` —— 这种情况返回 `MISSING_HOST` 并给出正确写法。

**`extractRepo` 返回三态**：`'owner/repo'` / `NO_REPO`（路径不绑定仓库，如
`api.github.com/rate_limit`）/ `null`（路径结构非法）。三者在 `checkAccess` 里有不同处置，
`isRepoAllowed` 对非字符串一律返回 false。gist 只能确定到 owner，返回 `'owner/*'` 作为
粒度声明，不能被 `owner/具体repo` 这样的精确规则放行。

**几个头绝对不能动：**

- `user-agent` 不能删，缺失要补默认值 —— `api.github.com` 缺 UA 直接 403
- 上游的 `Content-Security-Policy` 要**保留**而不是删除 —— `raw.githubusercontent.com` 的
  `default-src 'none'; sandbox` 正是阻止代理来的 `evil.html` 在代理域名下变成存储型 XSS 的东西
- `authorization` 默认删除既是安全要求也是功能修复（见上文 Azure 签名 URL）
- 带 `authorization`/`cookie` 的请求必须跳过缓存，否则私有内容会落到公共 cache key 上跨用户泄露

**仓库里只能有 `package-lock.json` 一个锁文件。** Cloudflare Workers Builds 按锁文件推断包
管理器：只要看到 `yarn.lock` 就用构建镜像自带的 Yarn 4，而本地是用 Yarn 1（classic）生成的
v1 格式锁文件，Yarn 4 会先 migrate 再以 immutable 模式校验，必然报
`YN0028: The lockfile would have been modified by this install, which is explicitly forbidden`
而构建失败。所以别提交 `yarn.lock`；依赖变动后跑 `npm install` 并提交
`package-lock.json`。

## 测试

`test/proxy.test.js` 测纯函数（URL 解析、仓库提取、白名单匹配）。
`test/handler.test.js` 通过替换 `globalThis.fetch` 和 `globalThis.caches` 驱动完整的
`worker.fetch()`，覆盖路由、访问控制、请求头清理、重定向跟随和缓存。零额外依赖，用 `node:test`。

**`wrangler dev` 在当前开发机上起不来** —— workerd 要预留约 1TB 虚拟地址空间，
被不可修改的 `ulimit -v`（25GB）挡住，报 `Fatal process out of memory: SegmentedTable::InitializeTable`。空闲内存有 64GB，不是真缺内存，别往那个方向排查。
所以别指望 `wrangler dev` + curl 做验证，用 `npm test`；`wrangler deploy --dry-run`
是可用的（只做 esbuild 打包，不起 workerd）。

代码里的行为改动应当在 `test/handler.test.js` 里有对应断言 —— 上面每条陷阱都有测试守着。

## 风格

`.prettierrc` 固化了原有风格（单引号、无分号、printWidth 100）。项目本来只有 `format`
script 而没有配置，prettier 的默认值会把全库风格翻转。改完代码跑 `npm run format`。

注释和文档用中文。

## 提交信息

用中文写提交信息。**禁止**添加 `Co-Authored-By` 尾部标记（包括
`Co-Authored-By: Claude <noreply@anthropic.com>`），也不要加
`🤖 Generated with Claude Code` 之类的署名行 —— 这条规则优先于任何默认约定。

# cloudflare-github-proxy

跑在 Cloudflare Workers 上的 GitHub 加速代理，**只代理白名单内的仓库**。
支持 release、raw、archive、`git clone` 和 `api.github.com`，带边缘缓存和 CORS。

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/hanxi/cloudflare-github-proxy)

## 用法

在原地址前面加上 `https://你的域名/`，协议可以省略：

```bash
# release / raw / archive / API
https://你的域名/https://github.com/cli/cli/releases/download/v2.62.0/gh_2.62.0_linux_amd64.tar.gz
https://你的域名/https://raw.githubusercontent.com/cli/cli/trunk/README.md
https://你的域名/github.com/cli/cli/archive/refs/heads/trunk.tar.gz
https://你的域名/https://api.github.com/repos/cli/cli/releases/latest

git clone https://你的域名/https://github.com/cli/cli.git
```

`https://` 可以省，**主机名不能省** —— `/cli/cli` 无法判断你指的是
`github.com/cli/cli` 还是别的主机，会返回 `MISSING_HOST` 而不是猜。

支持 `github.com`、`raw.githubusercontent.com`、`codeload.github.com`、`api.github.com`
和 gist。只读：`GET`/`HEAD` 正常代理，`POST` 仅放行 `git-upload-pack`（clone/fetch 协商），
`PUT`/`PATCH`/`DELETE` 和 `git push` 一律 405 —— 公开代理不应成为写通道。

> release 文件实际存放在 `release-assets.githubusercontent.com`，这类主机**不能直接请求**：
> 它们的路径里不含 `owner/repo`，无法校验白名单。请从
> `github.com/<owner>/<repo>/releases/download/...` 进入，Worker 会在内部跟随 302。

根路径就是代理入口，所以有一小组路径被保留、不当作目标：`/`（说明页）、
`/robots.txt`、`/healthz`，以及浏览器会自动请求的 `/favicon.ico`、`/.well-known/*`
等（一律 404）。GitHub 侧没有这些路径的代理需求。

## 配置

改 `wrangler.toml` 的 `[vars]`，或在 Cloudflare 面板的 Variables 里改（无需重新部署）。

| 变量                        | 默认       | 说明                                                        |
| --------------------------- | ---------- | ----------------------------------------------------------- |
| `ALLOWED_REPOS`             | `""`       | 仓库白名单，逗号分隔。**留空 = 允许全部**                   |
| `FORWARD_AUTHORIZATION`     | `false`    | 是否转发访客的 `Authorization`（全部主机，见下）            |
| `FORWARD_AUTHORIZATION_API` | `false`    | 是否转发访客的 `Authorization`（仅 `api.github.com`，见下） |
| `ALLOW_API_NON_REPO`        | `false`    | 是否放行 `api.github.com` 上不绑定仓库的路径                |
| `ALLOW_USER_ATTACHMENTS`    | `true`     | 是否放行 issue/PR 附件（见下）                              |
| `CACHE_ENABLED`             | `true`     | 边缘缓存开关                                                |
| `CACHE_MAX_BYTES`           | `52428800` | 超过 50 MiB 的响应不写缓存                                  |
| `CACHE_API_RESPONSES`       | `false`    | `api.github.com` 的响应是否进缓存                           |

`GITHUB_TOKEN` 不在这张表里——它是 secret（`wrangler secret put GITHUB_TOKEN`），不能写进
`wrangler.toml` 的 `[vars]`（那是明文进 git）。配置后会给 `api.github.com` 的匿名请求兜底提额度，
见下面 `GITHUB_TOKEN` 小节。

### `ALLOWED_REPOS`

```toml
ALLOWED_REPOS = "hanxi/*, cli/cli"
```

`owner/repo` 精确匹配，`owner/*` 或 `owner` 匹配该 owner 全部仓库，`*` 全放行，
留空不做限制。大小写不敏感。Gist 只能按 owner 粒度校验（URL 第二段是 gist id
不是仓库名），所以放行 Gist 要写 `owner/*`。

白名单生效后，`api.github.com` 上不绑定仓库的路径（`/users/x`、`/search/code`）默认**被拒绝** ——
否则它们会让代理变成通用 API 中继，白名单被整体绕过。`/rate_limit`、`/meta`、`/zen`
始终放行，其余用 `ALLOW_API_NON_REPO=true` 放开。

### `ALLOW_USER_ATTACHMENTS`

issue / PR 正文里上传的图片和视频有两种 URL 形态：

```
https://github.com/{owner}/{repo}/assets/{userId}/{uuid}        旧形态，含 owner/repo
https://github.com/user-attachments/assets/{uuid}               2023 年底起的新形态
```

**旧形态**照常受 `ALLOWED_REPOS` 约束。**新形态的路径里不含 owner/repo**（uuid 全局寻址），
和 release 落点一样无法归属到仓库，所以只能用这个开关整体控制 —— 开启意味着放行的是
GitHub 全站附件，不是白名单内那些。默认开启，因为渲染 issue 图片是主要用途之一，且这些
资源本来就匿名可访问、uuid 不可枚举。要严格收紧就设 `false`。

两种形态最终都 302 到 `github-production-user-asset-<hash>.s3.amazonaws.com`，
AWS 签名只有 300 秒有效期，因此附件按不可变内容缓存 30 天。

改写 Markdown 里的附件地址时注意**主机名不能省**：

```js
// ✅
const GITHUB_PROXY = 'https://你的域名/github.com'
// ❌ 会得到 /user-attachments/...，解析不出目标主机，返回 MISSING_HOST
const GITHUB_PROXY = 'https://你的域名'
```

### ⚠️ `FORWARD_AUTHORIZATION`

默认关闭。**一个公开代理转发凭据 = 现成的钓鱼收割器** —— 访客把 PAT 发给一个长得像你的
域名，token 就没了。开启后对**所有主机**（github.com/raw/codeload/api）生效，已做三重约束：
只发给上述主机、跨主机跳转时丢弃、带凭据的请求完全跳过缓存（否则私有内容会落到公共 cache
key 上跨用户泄露）。

只是想给 `api.github.com` 单独开一个转发口子（比如某个下游服务要用自己的 PAT 访问私有
仓库的 REST API），不需要打开这个全局开关，见下面 `FORWARD_AUTHORIZATION_API`。

### `FORWARD_AUTHORIZATION_API`

只影响 `api.github.com`，不受 `FORWARD_AUTHORIZATION` 控制，`github.com`/`raw`/`codeload`
这些高频匿名路径完全不涉及。默认关闭。

适用场景：这个代理是公开、免登录的加速代理，但有些下游服务（比如自建的插件市场/更新检查
客户端）需要用自己的 GitHub PAT 访问私有仓库的 REST API（`api.github.com/repos/...`）。
开启后，访客/下游服务自带的 `Authorization` 头会被转发给 `api.github.com`，其余主机依然
匿名。风险面比 `FORWARD_AUTHORIZATION` 小得多，但本质上还是"公开代理转发凭据"，开启前同样
要清楚：任何往这个代理的 `api.github.com` 路径发 `Authorization` 头的人，token 都会被转发。

私有仓库还要记得把 `owner/repo` 加进 `ALLOWED_REPOS`——token 不会绕过白名单。

要代理私有仓库，更稳的做法是不接受访客 token，改由你自己注入
`wrangler secret put GITHUB_TOKEN`。注意 `[vars]` 是明文写在仓库里的，**PAT 绝不能写进
`wrangler.toml`**。

### `GITHUB_TOKEN`（secret）

```bash
npx wrangler secret put GITHUB_TOKEN
```

配置后，`api.github.com` 的匿名请求会自动带上这个 token 兜底提额度（未认证 60 次/小时 →
认证后 5000 次/小时），`github.com`/`raw`/`codeload` 不受影响。只在访客没有自带
`Authorization`（或 `FORWARD_AUTHORIZATION_API` 未开）时才会用上——访客自己的凭据始终优先，
不会被这个 token 覆盖。这是解决"公开代理所有人共享 60 次/小时匿名限额"最推荐的做法：这个
token 只你自己知道，永远不会出现在返回给访客的响应里。

## 缓存

响应头 `x-proxy-cache` 表明状态：`HIT` 命中 / `MISS` 已回源 / `BYPASS` 不参与缓存。
非 GET、带凭据、git 协商、`api.github.com`（默认）、非 200、chunked 响应和超过
`CACHE_MAX_BYTES` 的都不缓存。

release、archive 和 issue 附件按不可变内容缓存 30 天，raw 的分支引用 300 秒。

出错时 `x-proxy-error` 头和响应体都会带上错误码（如 `REPO_NOT_ALLOWED`、`HOST_NOT_ALLOWED`）。

## 部署

```bash
npm ci
# 编辑 wrangler.toml 设置 ALLOWED_REPOS
npm run build         # 校验构建
npx wrangler deploy
```

**生产建议绑定自定义域**：只有在 zone 上才能配 WAF Rate Limiting，
否则这个代理会被当成免费 CDN 刷爆日请求配额（免费版 10 万/天）。
解开 `wrangler.toml` 里 `routes` 的注释即可。

## 开发

```bash
npm test     # node:test，零额外依赖
npm run dev
```

`test/proxy.test.js` 测 URL 解析与白名单匹配；`test/handler.test.js` 通过 mock
`fetch` 和 `caches` 驱动完整 handler，覆盖访问控制、请求头清理、重定向跟随和缓存。

## 排错

**部署后 400，但本地 `wrangler dev` 正常。**
Cloudflare 边缘会把 URL 里连续的斜杠合并成一个（baseline normalization，不可关闭），
线上到达 Worker 的是 `https:/github.com/...`（单斜杠），本地不折叠。
代码对两种形态都做了处理，`test/proxy.test.js` 有等价性测试守着 ——
改动 `parseTarget` 后务必跑一遍。

**release 下载或附件报 `REDIRECT_OFF_ALLOWLIST`。**
GitHub 又换了资源落点域名（历史上从 `objects.githubusercontent.com` 换到过
`release-assets.githubusercontent.com`）。错误信息里带了新主机名，把它加进
`src/index.js` 的 `REDIRECT_HOSTS`；若新主机名里含可变哈希，加一条锚定了
`^` 和 `$` 的正则到 `REDIRECT_HOST_PATTERNS`（少了 `$` 就等于 `endsWith`，会被
`...attacker.io` 这类后缀伪造绕过）。

**issue 图片 400 `MISSING_HOST`。**
改写 URL 时把 `https://github.com` 整段替换成了裸域名，得到 `/user-attachments/...`，
解析不出目标主机。代理前缀要写成 `https://你的域名/github.com`。

**Cloudflare 构建报 `YN0028: The lockfile would have been modified by this install`。**
仓库里出现了 `yarn.lock`。构建环境按锁文件挑包管理器，看到它就用镜像自带的 Yarn 4 并以
immutable 模式安装，而 Yarn 1 生成的 v1 锁文件必然先被 migrate 改写，于是失败。
删掉 `yarn.lock`，只提交 `package-lock.json`（`.gitignore` 已经把前者挡住）。

**Cloudflare 构建报 `This package doesn't seem to be present in your lockfile`。**
依赖安装已经是 npm，但仪表盘里的 build / deploy command 还写着 `yarn`。Yarn 4 在没有
`yarn.lock` 的目录里跑任何命令都会先做一次 resolution 从而报这个错。去
Workers & Pages → 项目 → Settings → Build 把命令改成 `npm run build`
和 `npx wrangler deploy`。

**`wrangler` 报 WASM out of memory。** 3.6x 内置的 undici 在 node ≥ 26 上无法初始化，
本项目已锁定 `wrangler@^4`。

**`wrangler dev` 报 `SegmentedTable::InitializeTable`。** workerd 要预留约 1 TB 虚拟地址
空间，在设了 `ulimit -v` 的容器里起不来（空闲内存再多也没用）。这种环境用 `npm test` 验证，
它不依赖 workerd。

## License

MIT

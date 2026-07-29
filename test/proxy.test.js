import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  parseTarget,
  extractRepo,
  isRepoAllowed,
  parseRepoPatterns,
  NO_REPO,
} from '../src/index.js'

const PROXY = 'https://gh.example.com'
const at = (rest) => parseTarget(`${PROXY}/${rest}`)

describe('parseTarget', () => {
  test('线上折叠斜杠与本地双斜杠产出同一个目标', () => {
    // CF 边缘的 baseline normalization 会把 // 合并成 /，且不可关闭；
    // wrangler dev 本地不折叠。两种形态必须等价 —— 本地测不到折叠，靠这条守。
    const local = at('https://github.com/cli/cli/releases/download/v1/a.zip')
    const edge = at('https:/github.com/cli/cli/releases/download/v1/a.zip')
    assert.equal(local.target.href, edge.target.href)
    assert.equal(local.target.hostname, 'github.com')
  })

  test('省略协议也能解析', () => {
    assert.equal(at('github.com/cli/cli').target.href, 'https://github.com/cli/cli')
  })

  test('保留 query string', () => {
    // 旧实现只读 pathname，这里整段 query 都会丢
    const { target } = at('https://github.com/cli/cli/info/refs?service=git-upload-pack')
    assert.equal(target.search, '?service=git-upload-pack')
  })

  test('多个 query 参数与已编码字符都保留', () => {
    const { target } = at('https://api.github.com/repos/cli/cli/issues?state=open&labels=a%20b')
    assert.equal(target.searchParams.get('state'), 'open')
    assert.equal(target.searchParams.get('labels'), 'a b')
  })

  test('http 目标强制升级为 https', () => {
    assert.equal(at('http://github.com/cli/cli').target.protocol, 'https:')
  })

  test('fragment 不发给上游', () => {
    assert.equal(at('https://github.com/cli/cli#readme').target.hash, '')
  })

  test('拒绝 URL 内嵌凭据', () => {
    assert.equal(at('https://user:pass@github.com/cli/cli').code, 'CREDENTIALS_IN_URL')
  })

  test('拒绝指向自身造成递归', () => {
    assert.equal(at('https://gh.example.com/https://github.com/a/b').code, 'SELF_REFERENCE')
  })

  test('拒绝空目标', () => {
    assert.equal(parseTarget(`${PROXY}/`).code, 'EMPTY_TARGET')
  })

  test('省略协议时主机名不能省 —— 否则报错会指向错误的原因', () => {
    // /cli/cli 会被解析成 https://cli/cli，真实原因是用户忘了写 github.com；
    // 不拦下来他看到的是莫名的 HOST_NOT_ALLOWED: cli
    assert.equal(at('cli/cli').code, 'MISSING_HOST')
    assert.equal(at('nope').code, 'MISSING_HOST')
    // 写了协议就按用户的意图解析，交给主机白名单去拒
    assert.equal(at('https://cli/cli').target.hostname, 'cli')
  })

  test('入口多余的斜杠被吃掉 —— 线上 CF 会把 // 折叠成 /', () => {
    assert.equal(at('/github.com/cli/cli').target.href, 'https://github.com/cli/cli')
  })
})

describe('extractRepo', () => {
  test('github.com 的各类路径', () => {
    assert.equal(extractRepo('github.com', '/cli/cli/releases/download/v1/a.zip'), 'cli/cli')
    assert.equal(extractRepo('github.com', '/cli/cli/archive/refs/heads/trunk.tar.gz'), 'cli/cli')
  })

  test('剥掉 clone URL 的 .git 后缀', () => {
    // git clone 请求的是 /owner/repo.git/info/refs，不剥掉就永远匹配不上白名单
    assert.equal(extractRepo('github.com', '/cli/cli.git/info/refs'), 'cli/cli')
    assert.equal(extractRepo('github.com', '/cli/cli.git/git-upload-pack'), 'cli/cli')
  })

  test('raw 与 codeload', () => {
    assert.equal(extractRepo('raw.githubusercontent.com', '/cli/cli/trunk/README.md'), 'cli/cli')
    assert.equal(extractRepo('codeload.github.com', '/cli/cli/tar.gz/refs/tags/v1'), 'cli/cli')
  })

  test('api.github.com 的 /repos/ 路径', () => {
    assert.equal(extractRepo('api.github.com', '/repos/cli/cli/releases/latest'), 'cli/cli')
  })

  test('api.github.com 不绑定仓库的路径返回 NO_REPO', () => {
    assert.equal(extractRepo('api.github.com', '/rate_limit'), NO_REPO)
    assert.equal(extractRepo('api.github.com', '/users/hanxi'), NO_REPO)
    assert.equal(extractRepo('api.github.com', '/search/code'), NO_REPO)
  })

  test('issue 附件返回 NO_REPO 而不是假仓库名', () => {
    // 不特判会得到 "user-attachments/assets" —— 一个能被写进白名单
    // 从而绕过 ALLOW_USER_ATTACHMENTS 开关的假仓库
    assert.equal(extractRepo('github.com', '/user-attachments/assets/2cf4f67e-2e40-435b'), NO_REPO)
    // 旧形态确实带 owner/repo，照常校验
    assert.equal(extractRepo('github.com', '/cli/cli/assets/1502855/04f7ee72-eb58'), 'cli/cli')
  })

  test('gist 退化到 owner 粒度', () => {
    // 第二段是 gist id 不是仓库名，只能按 owner 校验
    assert.equal(extractRepo('gist.githubusercontent.com', '/hanxi/abc123/raw/f.txt'), 'hanxi/*')
  })

  test('路径段不足返回 null', () => {
    assert.equal(extractRepo('github.com', '/cli'), null)
    assert.equal(extractRepo('github.com', '/'), null)
  })

  test('未知主机返回 null', () => {
    assert.equal(extractRepo('evil-github.com', '/a/b'), null)
  })
})

describe('parseRepoPatterns', () => {
  test('留空表示允许全部', () => {
    assert.deepEqual(parseRepoPatterns(''), [])
    assert.deepEqual(parseRepoPatterns(undefined), [])
  })

  test('去空格、转小写、去首尾斜杠', () => {
    assert.deepEqual(parseRepoPatterns(' Hanxi/* , /cli/cli/ '), ['hanxi/*', 'cli/cli'])
  })
})

describe('isRepoAllowed', () => {
  test('空白名单放行一切', () => {
    assert.ok(isRepoAllowed('anyone/anything', []))
  })

  test('精确匹配', () => {
    const p = parseRepoPatterns('cli/cli')
    assert.ok(isRepoAllowed('cli/cli', p))
    assert.ok(!isRepoAllowed('cli/other', p))
    assert.ok(!isRepoAllowed('other/cli', p))
  })

  test('owner/* 与裸 owner 等价', () => {
    assert.ok(isRepoAllowed('hanxi/whatever', parseRepoPatterns('hanxi/*')))
    assert.ok(isRepoAllowed('hanxi/whatever', parseRepoPatterns('hanxi')))
    assert.ok(!isRepoAllowed('someone/whatever', parseRepoPatterns('hanxi/*')))
  })

  test('* 全放行', () => {
    assert.ok(isRepoAllowed('a/b', parseRepoPatterns('*')))
    assert.ok(isRepoAllowed('a/b', parseRepoPatterns('*/*')))
  })

  test('大小写不敏感 —— GitHub 仓库名本身就不区分', () => {
    assert.ok(isRepoAllowed('CLI/CLI', parseRepoPatterns('cli/cli')))
    assert.ok(isRepoAllowed('cli/cli', parseRepoPatterns('CLI/CLI')))
  })

  test('gist 的 owner/* 粒度不能被精确规则放行', () => {
    // 目标只能确定到 owner，而规则要求匹配具体仓库 —— 放行就等于越权
    assert.ok(!isRepoAllowed('hanxi/*', parseRepoPatterns('hanxi/specific-repo')))
    // 同粒度或更宽的规则才放行
    assert.ok(isRepoAllowed('hanxi/*', parseRepoPatterns('hanxi/*')))
    assert.ok(isRepoAllowed('hanxi/*', parseRepoPatterns('hanxi')))
  })

  test('多条规则任一命中即放行', () => {
    const p = parseRepoPatterns('hanxi/*, cli/cli')
    assert.ok(isRepoAllowed('hanxi/anything', p))
    assert.ok(isRepoAllowed('cli/cli', p))
    assert.ok(!isRepoAllowed('torvalds/linux', p))
  })

  test('NO_REPO 与 null 不被当作仓库放行', () => {
    const p = parseRepoPatterns('cli/cli')
    assert.ok(!isRepoAllowed(NO_REPO, p))
    assert.ok(!isRepoAllowed(null, p))
  })
})

describe('主机白名单（经 parseTarget + extractRepo 组合验证）', () => {
  test('后缀伪造的主机提取不到仓库', () => {
    // 精确匹配而非 endsWith：evil-github.com 和 github.com.evil.io 都不在名单里
    for (const host of [
      'evil-github.com',
      'github.com.evil.io',
      'raw.githubusercontent.com.evil.io',
    ]) {
      const { target } = at(`https://${host}/cli/cli`)
      assert.equal(target.hostname, host)
      assert.equal(extractRepo(target.hostname, target.pathname), null)
    }
  })
})

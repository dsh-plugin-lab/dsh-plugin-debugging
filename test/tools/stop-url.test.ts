/**
 * `lib/stop-url` 的判据：地址从哪来、什么时候**不许**给地址、发布文本的形状。
 *
 * 一句话结构：**一把尺子（同源 + 同路径 + 恰好一个非空 token）、两个来源**
 * （0.2.3+ 的 `webserver/entry-url` 事件 / 0.2.2 的 `connection.authenticatedUrl`）。
 * 所以用例按「来源形状」列表，而不是按「服务在不在」逐条铺。
 *
 * 本文件只管纯逻辑（无 IO、无真进程）：真正的窗口行为在 integration 那一侧验。
 */
import { describe, expect, it } from 'vitest'

import { restartStopWindowUrlPath } from '../../src/lib/restart.js'
import { listeningPortOf, serializeStopWindowUrl, stopWindowUrlOf } from '../../src/lib/stop-url.js'

const ROOT = 'http://127.0.0.1:3080/'
const WITH_TOKEN = 'http://127.0.0.1:3080/?token=abc'

/**
 * 造上下文替身：`get` 查服务，`emit` 按宿主的方式把入口地址追加进 `entries`。
 *
 * `entryUrls` 模拟宿主事件里的 provider（`dsh-host-authentication-token` 就是往 `entries`
 * 里 push 一条带 token 的地址）；给空数组即「0.2.2 那种没有事件的宿主」。
 *
 * @param services 服务表。
 * @param entryUrls 事件要追加的地址。
 */
function contextWith(
  services: Record<string, unknown>,
  entryUrls: string[] = [],
): { get: (name: string) => unknown; emit: (...args: unknown[]) => void } {
  return {
    get: (name) => services[name],
    emit: (...args) => {
      const [subject, name, , entries] = args
      if (name !== 'webserver/entry-url' || subject === undefined) return
      for (const url of entryUrls)
        (entries as unknown[]).push({ label: 'dsh web', url, open: true })
    },
  }
}

/** `webApp` 服务：只给根地址。 */
const WEB_APP = { getAdvertisedUrl: () => ROOT }

/** 0.2.3+ 的宿主形状：有 `webApp` 与 `webServer`（事件的 subject），**没有** `connection`。 */
const HOST_023 = { webApp: WEB_APP, webServer: { port: 3080 } }

/** 0.2.2 的宿主形状：`connection` 上有 `authenticatedUrl`，事件还不存在。 */
const HOST_022 = {
  webApp: WEB_APP,
  connection: { authenticatedUrl: (base: string) => `${base}?token=abc` },
}

describe('lib/stop-url · 一把尺子 + 两个来源', () => {
  it('只有事件（0.2.3 线）⇒ 取到带 token 的那条', () => {
    expect(stopWindowUrlOf(contextWith(HOST_023, [WITH_TOKEN]))).toBe(WITH_TOKEN)
  })

  it('只有方法（0.2.2 线）⇒ 取到', () => {
    expect(stopWindowUrlOf(contextWith(HOST_022))).toBe(WITH_TOKEN)
  })

  it('两线并存 ⇒ 取**事件**那条（顺序即契约：宿主文档化的通道优先）', () => {
    const legacy = { authenticatedUrl: () => 'http://127.0.0.1:3080/?token=legacy' }
    expect(
      stopWindowUrlOf(
        contextWith({ webApp: WEB_APP, webServer: {}, connection: legacy }, [WITH_TOKEN]),
      ),
    ).toBe(WITH_TOKEN)
  })

  it('事件给了多条 ⇒ 只挑**恰好一个**非空 token 的那条', () => {
    const urls = [
      'http://127.0.0.1:3080/?token=a&token=b',
      'http://127.0.0.1:3080/',
      'http://127.0.0.1:3080/?token=',
      WITH_TOKEN,
    ]
    expect(stopWindowUrlOf(contextWith(HOST_023, urls))).toBe(WITH_TOKEN)
  })

  it('形状不合格的候选一律弃（不猜、不拼一个不带 token 的地址）', () => {
    // 每一条都是「看起来能用、点开是 401」的假货：用户刚因为这种东西困惑过。
    const bad = [
      'http://127.0.0.1:3080/',
      'http://127.0.0.1:3080/?token=',
      'http://127.0.0.1:3080/?token=a&token=b',
      'http://127.0.0.1:3999/?token=a',
      'http://localhost:3080/?token=a',
      'http://127.0.0.1:3080/sub/?token=a',
      'not a url',
    ]
    for (const candidate of bad) {
      expect(stopWindowUrlOf(contextWith(HOST_023, [candidate])), candidate).toBeUndefined()
    }
  })

  it('缺 `webApp` / 根地址答不出字符串 ⇒ undefined', () => {
    for (const broken of [
      { webServer: {}, connection: { authenticatedUrl: () => WITH_TOKEN } },
      { webApp: {}, webServer: {} },
      { webApp: { getAdvertisedUrl: () => '' }, webServer: {} },
      { webApp: { getAdvertisedUrl: () => 42 }, webServer: {} },
      { webApp: null, webServer: null, connection: null },
    ]) {
      expect(
        stopWindowUrlOf(contextWith(broken, [WITH_TOKEN])),
        JSON.stringify(broken),
      ).toBeUndefined()
    }
  })

  it('两个来源都缺席 ⇒ undefined', () => {
    expect(stopWindowUrlOf(contextWith(HOST_023))).toBeUndefined()
    expect(stopWindowUrlOf(contextWith({ webApp: WEB_APP }))).toBeUndefined()
  })

  it('上下文连 `get` 都没有 ⇒ undefined（不抛）', () => {
    expect(stopWindowUrlOf({})).toBeUndefined()
  })

  it('宿主的事件或方法抛错 ⇒ 降级成 undefined，不拖垮挂载', () => {
    // 这条通道是**附加信息**：宿主换版本时可以坏，但不能把插件挂载带走。
    const throwingEvent = {
      get: (name: string) => ({ webApp: WEB_APP, webServer: {} })[name],
      emit: () => {
        throw new Error('listener exploded')
      },
    }
    expect(stopWindowUrlOf(throwingEvent)).toBeUndefined()
    const throwingMethod = contextWith({
      webApp: WEB_APP,
      connection: {
        authenticatedUrl: () => {
          throw new Error('gone')
        },
      },
    })
    expect(stopWindowUrlOf(throwingMethod)).toBeUndefined()
  })
})

describe('lib/stop-url · 实际监听端口', () => {
  it('正数端口照常返回', () => {
    expect(listeningPortOf(contextWith({ webServer: { port: 3080 } }))).toBe(3080)
  })

  it('`0` / 负数 / 非整数 / 字符串一律 undefined（哨兵不是端口）', () => {
    // `0` 是 schema 上「用户没填」的惯用值，`webServer.port` 在 listen 之前是 undefined。
    // 两者都不许流进文件名 —— 2026-10-17 的事故就是 `0` 变成 `stop-window-0.pid`。
    for (const bad of [0, -1, 1.5, Number.NaN, '3080', null, undefined]) {
      expect(
        listeningPortOf(contextWith({ webServer: { port: bad } })),
        String(bad),
      ).toBeUndefined()
    }
  })

  it('服务不在场 ⇒ undefined', () => {
    expect(listeningPortOf(contextWith({}))).toBeUndefined()
    expect(listeningPortOf({})).toBeUndefined()
  })
})

describe('lib/stop-url · 发布文本', () => {
  it('两行、带 pid、CRLF 结尾（窗口按 `key=value` 读）', () => {
    expect(serializeStopWindowUrl(1234, 'http://127.0.0.1:3080/?token=x')).toBe(
      'pid=1234\r\nurl=http://127.0.0.1:3080/?token=x\r\n',
    )
  })

  it('回收时 pid 为 0、url 为空但仍然**写出这一格**', () => {
    // 空值让窗口显示「还没有地址」；少写这一行会让「没有地址」与「文件坏了一半」混在一起。
    expect(serializeStopWindowUrl(0, undefined)).toBe('pid=0\r\nurl=\r\n')
  })
})

describe('lib/stop-url · 落点', () => {
  it('文件名带端口，且与本进程命名空间一致', () => {
    const home = 'C:\\Users\\someone\\.dsh'
    expect(restartStopWindowUrlPath(home, 3080)).toMatch(
      /[\\/]dsh-plugin-debugging[\\/]restart[\\/]url-3080\.txt$/u,
    )
  })

  it('端口没解析出来 ⇒ 抛 RangeError（不生成 `url-0.txt`）', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => restartStopWindowUrlPath('/tmp/home', bad), String(bad)).toThrow(RangeError)
    }
  })
})

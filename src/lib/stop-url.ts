/**
 * 停止窗口的「已发布地址」—— 把**本进程**带 launch token 的 Web 地址交给那个可见窗口。
 *
 * ## 一条判据，两个来源
 *
 * `stopWindowUrlOf` 只回答一个问题：本进程**带 token 的根地址**是什么。宿主换过接口，于是
 * 答案有两个来源，**判据只有一个** {@link pickTokenUrl}（同源、同路径、恰好一个非空 token）：
 *
 * | 宿主线 | 来源 | 形态 |
 * |---|---|---|
 * | 0.2.3 起 | `webserver/entry-url` 事件 | 宿主自己的正道；它的 `tokenLoginUrl()` 就这么取 |
 * | 0.2.2 | `connection.authenticatedUrl(root)` | 那时事件还不存在，方法**是**当时唯一的路 |
 *
 * 两条线**互斥**：0.2.2 的 `entry-url` 零命中，0.2.3 的 `authenticatedUrl` 零命中（实测见
 * [docs/HOST-CONTRACTS.md](../../docs/HOST-CONTRACTS.md) §2.8 的 U1–U3）。所以两个来源都要在，
 * 且**老来源的产物也过同一把尺子** —— 不是为兼容多写一段，是两条都变严谨。
 *
 * ## 为什么是文件通道（而不是把地址塞进参数）
 *
 * 停止窗口是**另一个进程**，由计划任务在两代宿主之间拉起（`assets/stop-window.ps1`），且必须
 * **跨重启存活**。命令行与环境变量只在窗口**被创建**那一刻能传，而窗口是单例 ⇒ 显示的永远是
 * 上一代的 token。只有文件能让新宿主每次启动都重写它。
 *
 * ## 代价（如实写，不粉饰）
 *
 * **launch token 会短暂落在磁盘上**（宿主自己的 token 本是进程内 `randomBytes`、从不落盘）。
 * 缓解三条，缺一不可：`pid=` 门控（旧文件天然失效）、宿主 dispose 时改写成 `pid=0`、
 * 以及**由窗口删除**死 pid 的残留（宿主 `ctx.fs` 没有删除能力，`task-32` 实测）。
 *
 * ## 服务怎么取
 *
 * 全是**可选**服务：拿不到就返回 `undefined`（窗口显示「还没有地址」），
 * **绝不拼一个不带 token 的地址冒充**——那正是用户点开吃 401 的那种假货。
 */
export interface StopUrlContextLike {
  /** 服务检索；单测替身可能没有。 */
  get?: (name: string) => unknown
  /** 事件派发；0.2.3 起才用得上，单测替身可能没有。 */
  emit?: (...args: unknown[]) => void
}

/** 宿主 `webApp` 服务（`ctx.provide('webApp', …)`）：给根地址。 */
const WEB_APP_SERVICE = 'webApp'

/** 宿主 `webServer` 服务：既是事件的 subject，也是**实际监听**端口的唯一来源。 */
const WEB_SERVER_SERVICE = 'webServer'

/** 0.2.2 线的 `connection` 服务（`HostConnectionService` 的 `super(ctx, 'connection')`）。 */
const CONNECTION_SERVICE = 'connection'

/** 宿主收集入口地址的事件（`WebEntryUrl` 的 `label` / `url` / `open`）。 */
const ENTRY_URL_EVENT = 'webserver/entry-url'

/** URL 里承载 launch token 的参数名；与宿主 `tokenLoginUrl()` 的判据同一格。 */
const TOKEN_QUERY = 'token'

/**
 * 本进程的 Web **根地址**（不带凭据）；`webApp` 缺席或答不出字符串即 `undefined`。
 *
 * @param ctx 宿主上下文。
 */
function rootUrlOf(ctx: StopUrlContextLike): string | undefined {
  const webApp = ctx.get?.(WEB_APP_SERVICE) as { getAdvertisedUrl?: () => unknown } | undefined
  if (typeof webApp?.getAdvertisedUrl !== 'function') return undefined
  let root: unknown
  try {
    root = webApp.getAdvertisedUrl()
  } catch {
    return undefined
  }
  return typeof root === 'string' && root !== '' ? root : undefined
}

/**
 * 0.2.3 起的来源：发宿主自己的事件，把各 provider 追加的入口地址收上来。
 *
 * subject 必须是**服务实例本身**（宿主 `web-app` 就是 `ctx.emit(ctx.webServer, …)`）：
 * 普通监听者按该实例的 `webServer` 隔离匹配，显式 `global` 的才越界。
 *
 * @param ctx 宿主上下文。
 * @param root 根地址（事件契约里的 `baseUrl`：不带凭据）。
 */
function entryUrlsOf(ctx: StopUrlContextLike, root: string): string[] {
  const emit = ctx.emit
  const server = ctx.get?.(WEB_SERVER_SERVICE)
  if (typeof emit !== 'function' || server === undefined || server === null) return []
  const entries: unknown[] = []
  try {
    emit.call(ctx, server, ENTRY_URL_EVENT, root, entries)
  } catch {
    return []
  }
  const urls: string[] = []
  for (const entry of entries) {
    const url = (entry as { url?: unknown } | null | undefined)?.url
    if (typeof url === 'string' && url !== '') urls.push(url)
  }
  return urls
}

/**
 * 0.2.2 的来源：问 `connection` 要。0.2.3 起宿主删了这个方法 ⇒ 缺席即空，不猜。
 *
 * @param ctx 宿主上下文。
 * @param root 根地址。
 */
function legacyUrlOf(ctx: StopUrlContextLike, root: string): string[] {
  const connection = ctx.get?.(CONNECTION_SERVICE) as
    | { authenticatedUrl?: (base: string) => unknown }
    | undefined
  if (typeof connection?.authenticatedUrl !== 'function') return []
  try {
    const url = connection.authenticatedUrl(root)
    return typeof url === 'string' && url !== '' ? [url] : []
  } catch {
    return []
  }
}

/**
 * 唯一的判据：从候选里挑出**带凭据的那一条**——同源、同路径、恰好一个非空 `token`。
 *
 * 与宿主 `tokenLoginUrl()` 同一格判据，所以宿主再换内部结构也不影响这里。
 * 形状读不懂的候选一律跳过（URL 解析失败算读不懂），**不抛**：这条通道是附加信息。
 *
 * @param root 根地址（比较基准）。
 * @param candidates 候选地址，按来源优先级排列。
 */
function pickTokenUrl(root: string, candidates: readonly string[]): string | undefined {
  let target: URL
  try {
    target = new URL(root)
  } catch {
    return undefined
  }
  for (const candidate of candidates) {
    let url: URL
    try {
      url = new URL(candidate)
    } catch {
      continue
    }
    if (url.origin !== target.origin || url.pathname !== target.pathname) continue
    const tokens = url.searchParams.getAll(TOKEN_QUERY)
    if (tokens.length !== 1) continue
    const token = tokens[0]
    if (typeof token !== 'string' || token === '') continue
    return url.href
  }
  return undefined
}

/**
 * 本进程的 Web 根地址 + launch token；任一环缺席即 `undefined`。
 *
 * **不带 token 就不返回**：调用方（窗口）把「没有地址」显示成一句话，比显示一个必定 401 的
 * 链接诚实得多。
 *
 * @param ctx 宿主上下文。
 */
export function stopWindowUrlOf(ctx: StopUrlContextLike): string | undefined {
  const root = rootUrlOf(ctx)
  if (root === undefined) return undefined
  // 顺序即契约：宿主文档化的通道优先，老线兜底。
  return pickTokenUrl(root, [...entryUrlsOf(ctx, root), ...legacyUrlOf(ctx, root)])
}

/**
 * 宿主**实际监听**的端口；没在监听 / 服务不在场即 `undefined`。
 *
 * 与 `src/tools/index.ts` 的 `webServerPortOf` 同一份事实，但那一处是工具层的私有闭包；
 * 本层要在启动期用一次，所以在这里给一个同名语义的公开实现，工具层复用**这一个**。
 *
 * `0` 是非正数、不是一个端口：`webServer` 在 `listen` 之前 `port` 就是 `undefined`，
 * 而 schema 上的 `0` 是「用户没填」的哨兵 —— 两者都不许进文件名（见 `restart.ts`
 * 的 `requireResolvedPort`）。
 *
 * @param ctx 宿主上下文。
 */
export function listeningPortOf(ctx: StopUrlContextLike): number | undefined {
  const getter = ctx.get
  if (typeof getter !== 'function') return undefined
  const server = getter.call(ctx, WEB_SERVER_SERVICE) as { port?: unknown } | undefined
  const port = server?.port
  return typeof port === 'number' && Number.isSafeInteger(port) && port > 0 ? port : undefined
}

/**
 * 把「一次发布」序列化成落盘文本。
 *
 * 两行、`key=value`，与停止窗口读它的方式一一对应（那一边是纯 ASCII 的 PowerShell，
 * 不引 JSON 解析）。**`url` 缺席时也要写这一格**：空值让窗口显示「还没有地址」，
 * 而不是让它去猜上一行是不是结尾。
 *
 * @param pid 发布者（宿主）的 pid —— 窗口据此判这份地址属不属于当前绑定的宿主。
 * @param url 带 token 的完整地址；`undefined` = 本次不发布（回收时也用它）。
 */
export function serializeStopWindowUrl(pid: number, url: string | undefined): string {
  return `pid=${String(pid)}\r\nurl=${url ?? ''}\r\n`
}

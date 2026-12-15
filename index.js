/**
 * dsh-public-gate —— 公网/隧道双模入口 + 固定链接令牌 + 设置面板
 *
 * 会话从哪里来：
 *   全部由 DSH 自己的 connection 服务签发与校验（browserAuth）。
 *   本插件不伪造、不剥离、不改写任何 Cookie 安全属性。
 *
 * 为什么要独立端口：
 *   DSH Web 的监听地址由 DSH 配置决定；本插件不碰它，
 *   另开一个端口做「令牌校验 → 签发官方会话 → 转发」。
 *
 * 两种模式（`mode` 二选一，同时只跑一种）：
 *   direct —— 本插件直接监听公网网卡，适合服务器自带公网 IP。
 *   tunnel —— 本插件只监听回环，由 cloudflared 建立到 Cloudflare 的隧道，
 *             适合没有公网 IP、或只有 NAT 出网的情形。
 *
 * 入口语义：
 *   GET  /?token=<TOKEN>      → 签发官方会话，303 跳到干净地址
 *   token 错误 / 无 token 无会话 / 配对路径 → 404
 *
 * 配置在「设置 → 公网入口」里改，通过 configEditor 持久化。
 */

import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { appendFileSync, accessSync, constants } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

export const name = 'public-gate'
export const inject = ['connection', 'webServer']

/** 一律 404 的路径（本方案不需要配对码） */
const BLOCKED_PREFIXES = [
  '/mobile-access/pair',
  '/mobile-access/auth/pair',
  '/mobile-access/auth/native-pair',
]

// 配置持久化用的字段名 → 设置面板读写
const FIELDS = [
  'mode',
  'listenPort',
  'listenHost',
  'fixedToken',
  'upstreamHost',
  'publicHost',
  'relayPort',
  'tunnelKind',
  'tunnelPort',
  'tunnelToken',
  'cloudflaredPath',
]

/**
 * 默认值刻意留空：令牌与公网地址属于部署环境的信息，不应写死在源码里。
 * 实际取值请在 DSH 的「设置 → 公网入口」里填写，它们会保存到 profile 配置。
 */
const DEFAULTS = {
  /** direct = 本机直接监听公网；tunnel = 经 cloudflared 出站；relay = 服务器中转 */
  mode: 'direct',
  listenPort: 39517,
  listenHost: '0.0.0.0',
  fixedToken: '',
  upstreamHost: '127.0.0.1',
  /** direct 模式作展示链接；tunnel / relay 模式用作对外域名 */
  publicHost: '',
  /** relay 模式本地监听端口（外部反代指向它），默认与 tunnelPort 相同 */
  relayPort: 39518,
  /** quick = 免账号快速隧道；token = 用 Cloudflare 后台给的隧道 token；
   *  external = 旧写法（等同 mode=relay），保留仅为兼容 */
  tunnelKind: 'quick',
  /** tunnel 模式本地监听端口（cloudflared 指向它） */
  tunnelPort: 39518,
  /** tunnelKind=token 时必填 */
  tunnelToken: '',
  /** cloudflared 可执行文件路径；留空则从 PATH 查找 */
  cloudflaredPath: '',
}

function notFound(res) {
  res.writeHead(404, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end('404 Not Found')
}

/** 把 {a,b} 数组形式的请求头合并成普通对象，供 DSH 校验 */
function headersOf(req) {
  const out = Object.create(null)
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const k = String(req.rawHeaders[i]).toLowerCase()
    const v = req.rawHeaders[i + 1]
    out[k] = out[k] === undefined ? v : `${out[k]}, ${v}`
  }
  return out
}

/**
 * 原样透传请求头。
 *
 * direct 模式不改写 Host/Origin：`dsh-client-connection` 的 trustedHosts 里
 * 已登记公网地址，DSH 会按真实 authority 校验并签发 Cookie，链路天然自洽。
 * 这同时让 directory-picker-auto 判定 allowsRemoteAuthorities=true，
 * 目录选择走浏览器目录树，不再弹服务端原生对话框。
 */
function passthroughHeaders(rawHeaders) {
  const out = []
  for (let i = 0; i < rawHeaders.length; i += 2) {
    out.push(rawHeaders[i], rawHeaders[i + 1])
  }
  return out
}

/**
 * 隧道模式：把 Host 与 Origin 改写成规范化的回环 authority，并剥掉代理标识头。
 *
 * 为什么要剥 cf-connecting-ip / x-forwarded-for / x-real-ip：
 *   dsh-remote-web-ui 的配对门用 isLoopbackClient 判定请求来源，
 *   只要出现这两个头之一就认为「经反代转发 → 非桌面客户端 → 必须设备配对」。
 *   隧道流量本来就从 127.0.0.1 进来，剥掉这些头后 Host 与 socket 都是回环，
 *   网关按本机桌面客户端放行，手机打开链接即可直接进入，无需配对码。
 *
 * 为什么 Host 用 127.0.0.1:<DSH端口>：
 *   client-connection 的 Host/Origin 围栏对回环地址天然放行，且会话 Cookie 名
 *   （= 前缀 + sha256(authority)）绑定该 authority；它只跟 DSH 端口有关，
 *   隧道随机域名怎么变，会话都不受影响，trustedHosts 也无需登记随机域名。
 *
 * Origin 必须写成 http://：插件转发给 DSH 用明文 HTTP，DSH 按自身监听协议解析。
 */
const PROXY_MARKERS = new Set([
  'cf-connecting-ip',
  'cf-connecting-ipv6',
  'cf-ray',
  'cf-ipcountry',
  'cf-visitor',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'forwarded',
  'true-client-ip',
])

function rewriteHeaders(rawHeaders, authority) {
  if (!authority) return passthroughHeaders(rawHeaders)
  const out = []
  const originValue = `http://${authority}`
  let sawOrigin = false
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]
    const value = rawHeaders[i + 1]
    const lower = String(name).toLowerCase()
    if (PROXY_MARKERS.has(lower)) continue
    if (lower === 'host') {
      out.push('Host', authority)
    } else if (lower === 'origin') {
      sawOrigin = true
      out.push('Origin', originValue)
    } else if (lower === 'referer') {
      out.push('Referer', String(value).replace(/^https?:\/\/[^/]+/, originValue))
    } else {
      out.push(name, value)
    }
  }
  // 浏览器发起的写请求可能不带 Origin；DSH 对回环 authority 不强制同源标记，
  // 这里不主动补，避免把无 Origin 的请求伪造成跨源请求。
  void sawOrigin
  return out
}

/** direct 模式：公网直连的展示链接 */
function directEntryUrl(cfg) {
  return `http://${cfg.publicHost}:${cfg.listenPort}/?token=${cfg.fixedToken}`
}

/** tunnel 模式：优先用实际隧道地址，其次用用户填的域名 */
function tunnelEntryUrl(cfg, tunnelUrl) {
  const base = tunnelUrl || (cfg.publicHost ? `https://${stripScheme(cfg.publicHost)}` : '')
  return base ? `${base}/?token=${cfg.fixedToken}` : '(隧道地址尚未分配)'
}

/**
 * relay（服务器中转）模式的展示链接。
 *
 * 域名由外部反代决定，插件只管拼出来给人看：优先用 publicHost，
 * 没填就退回回环地址提示「还没配对外域名」。
 */
function relaiEntryUrl(cfg) {
  const host = stripScheme(cfg.publicHost)
  if (!host) return '(中转模式：请填写公网域名)'
  const scheme = /^(localhost|127\.|\[?::1)/.test(host) ? 'http' : 'https'
  return `${scheme}://${host}/?token=${cfg.fixedToken}`
}

/** 去掉协议前缀与路径，只留 host[:port] */
function stripScheme(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  try {
    return new URL(s.includes('://') ? s : `http://${s}`).host
  } catch {
    return s.replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
  }
}

/** 在 PATH 或给定路径里找 cloudflared */
function resolveCloudflared(explicit) {
  const candidates = []
  if (explicit) candidates.push(explicit)
  const names =
    process.platform === 'win32' ? ['cloudflared.exe', 'cloudflared'] : ['cloudflared']
  for (const dir of String(process.env.PATH || '').split(delimiter)) {
    if (!dir) continue
    for (const n of names) candidates.push(join(dir, n))
  }
  for (const c of candidates) {
    try {
      if (!isAbsolute(c)) continue
      accessSync(c, constants.X_OK)
      return c
    } catch {
      /* 继续找下一个 */
    }
  }
  return ''
}

/** 从 cloudflared 输出里解析快速隧道地址 */
function parseTunnelUrl(text) {
  const m = String(text).match(/https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/i)
  return m ? m[0] : ''
}

export function apply(ctx, rawConfig) {
  const cfg = { ...DEFAULTS }
  if (rawConfig && typeof rawConfig === 'object') {
    for (const k of FIELDS) {
      const v = rawConfig[k]
      if (v !== undefined && v !== null && v !== '') cfg[k] = v
    }
  }
  // 三种模式：
  //   direct —— 本机直接监听公网网卡（有公网 IP 时用）
  //   tunnel —— 插件自己拉起 cloudflared（Cloudflare 快速/命名隧道）
  //   relay  —— 服务器中转：插件只监听回环，外部反代/SSH 隧道负责把流量送进来
  //
  // 兼容旧配置：早期「服务器中转」被写成 mode=tunnel + tunnelKind=external，
  // 这里自动升级成 mode=relay，老的 profile 配置不用改。
  if (cfg.mode === 'tunnel' && cfg.tunnelKind === 'external') {
    cfg.mode = 'relay'
  }
  cfg.mode = cfg.mode === 'tunnel' || cfg.mode === 'relay' ? cfg.mode : 'direct'
  cfg.tunnelKind =
    cfg.tunnelKind === 'token' ? 'token' : cfg.tunnelKind === 'external' ? 'external' : 'quick'

  const info = (...a) => {
    try {
      ctx.logger?.info?.(`[public-gate] ${a.join(' ')}`)
    } catch {
      /* ignore */
    }
  }

  // 请求审计日志：仅在设置了环境变量时启用，避免源码里写死本机路径
  const AUDIT = process.env.PUBLIC_GATE_AUDIT_LOG || ''
  const audit = (line) => {
    if (!AUDIT) return
    try {
      appendFileSync(AUDIT, `${new Date().toISOString()} ${line}\n`)
    } catch {
      /* ignore */
    }
  }

  let server = null
  let listening = null
  /**
   * 活跃的 WebSocket socket 集合。
   *
   * 为什么要自己记：`server.closeAllConnections()` 只清 HTTP 连接，
   * upgrade 之后 socket 已移交给 handler，不再计入 HTTP 连接池。
   * 不手动销毁的话 `server.close()` 的回调永不触发，
   * 卸载时 DSH 会 await 这个 Promise 而永久卡住（实测会导致客户端假死）。
   */
  const liveSockets = new Set()

  /** 隧道运行时状态 */
  const tunnel = {
    child: null,
    url: '',
    error: '',
    starting: false,
  }

  /** 是否是「只监听回环、外部负责把流量送进来」的模式（tunnel / relay） */
  function isRelayLike() {
    return cfg.mode === 'tunnel' || cfg.mode === 'relay'
  }

  /** 当前生效的监听端口（relay 模式用 relayPort，tunnel 用 tunnelPort） */
  function effectivePort() {
    if (cfg.mode === 'relay') return Number(cfg.relayPort || cfg.tunnelPort || 39518)
    if (cfg.mode === 'tunnel') return Number(cfg.tunnelPort)
    return Number(cfg.listenPort)
  }

  /** 当前生效的监听地址：隧道 / 中转模式只监听回环 */
  function effectiveHost() {
    return isRelayLike() ? '127.0.0.1' : String(cfg.listenHost)
  }

  /** 隧道模式下转发用的固定 authority */
  function canonicalAuthority() {
    if (cfg.mode !== 'tunnel') return ''
    const fixed = stripScheme(cfg.publicHost)
    if (fixed) return fixed
    // 没填 publicHost 就退回隧道分配的域名（每次启动会变，仅作兜底）
    return tunnel.url ? stripScheme(tunnel.url) : ''
  }

  /**
   * 隧道模式实际转发用的 authority：回环上游 127.0.0.1:<DSH端口>。
   *
   * 用回环而不是公网域名，是为了同时满足两件事：
   *   1. client-connection 的 Host 围栏对回环地址天然放行，不需 trustedHosts；
   *   2. dsh-remote-web-ui 的配对门按 socket+Host 判定桌面客户端，回环即放行。
   * Cookie 名与 DSH 端口绑定，隧道域名随机变化也不影响会话。
   */
  function loopbackAuthority() {
    const t = upstreamTarget()
    return t ? `127.0.0.1:${t.port}` : ''
  }

  /** 取 connection 服务 */
  function conn() {
    return ctx.get('connection')
  }

  /** 当前 DSH Web 端口 */
  function upstreamTarget() {
    const ws = ctx.get('webServer')
    const port = Number(ws?.port ?? 0)
    if (!port) return null
    return { port }
  }

  /**
   * 本次请求的 authority。
   *
   * DSH 的 Cookie 名与签名都绑定 authority，签发与校验必须用同一个值：
   *   direct —— 用浏览器真实 Host（trustedHosts 里已登记）。
   *   tunnel / relay —— 用回环 authority，与外部域名无关，会话 Cookie 稳定。
   */
  function requestAuthority(req) {
    if (isRelayLike()) {
      // 回环 authority：不依赖外部域名，且 DSH 围栏天然放行
      return loopbackAuthority() || stripScheme(req.headers?.host)
    }
    const host = req.headers?.host
    if (typeof host === 'string' && host.length > 0) return host
    const t = upstreamTarget()
    return t ? `${cfg.upstreamHost}:${t.port}` : ''
  }

  /** 按模式选择合适的头改写方式 */
  function outgoingHeaders(req, authority) {
    if (isRelayLike()) return rewriteHeaders(req.rawHeaders, authority)
    return passthroughHeaders(req.rawHeaders)
  }

  /**
   * 隧道模式：把 `/remote/...` 剥回 `...`，让请求落回 DSH 的裸路由。
   *
   * 为什么必须剥：
   *   `@linxin666/dsh-remote-web-ui` 给公网访问加了一条 `/remote` 镜像通道，
   *   浏览器一旦判定自己是「网络页面」就把所有同源请求重写到 `/remote/api/...`。
   *   该通道的鉴权只认它自己的设备配对 cookie / x-dsh-remote-device 头，
   *   完全不看 Host 或 socket —— 改 Host 绕不过去（实测仍 403 unpaired）。
   *   剥掉前缀后请求回到裸 `/api`，那一道门槛只判断「是否回环客户端」，
   *   而本插件的令牌校验已经在前面把关，语义等价且不会被配对页拦住。
   *
   * 同时保留 `/remote/remote.mux` 这类自身就带 remote 段的路径的原始语义：
   * 只有真正的 `/remote/` 前缀才剥，其余原样透传。
   */
  function upstreamPath(rawUrl) {
    const u = String(rawUrl || '/')
    if (!isRelayLike()) return u
    if (!u.startsWith('/remote/')) return u
    const rest = u.slice('/remote'.length)
    if (!rest.startsWith('/')) return u
    // 避免把本来就以 /remote 开头的业务路径二次误伤
    return rest
  }

  /** DSH 进程级 launch token（借 authenticatedUrl 取出） */
  function launchToken() {
    try {
      const u = conn().browserAuth.authenticatedUrl('http://dsh.invalid/')
      return new URL(u).searchParams.get('token') ?? ''
    } catch {
      return ''
    }
  }

  /** 判断请求是否已持有官方会话 */
  function isAuthed(req, authority) {
    try {
      const c = conn()
      if (!c?.browserAuth) return false
      const headers = headersOf(req)
      if (authority) headers.host = authority
      return Boolean(c.browserAuth.isAuthenticated({ headers }, false))
    } catch (e) {
      info('isAuthed error', e?.message ?? e)
      return false
    }
  }

  /** 向 DSH Web 换官方会话 Cookie */
  function mintSession(port, authority) {
    const lt = launchToken()
    if (!lt) return Promise.resolve(null)
    return new Promise((resolve) => {
      const req = http.request(
        {
          host: cfg.upstreamHost,
          port,
          method: 'GET',
          path: `/?token=${encodeURIComponent(lt)}`,
          headers: { host: authority, accept: 'text/html' },
        },
        (res) => {
          res.resume()
          const raw = res.headers['set-cookie']
          resolve(raw && raw.length ? raw.map((c) => c.split(';')[0]) : null)
        }
      )
      req.on('error', () => resolve(null))
      req.setTimeout(6000, () => {
        req.destroy()
        resolve(null)
      })
      req.end()
    })
  }

  // ───────── cloudflared 进程管理 ─────────

  /** 快速隧道被限流（429/1015）时自动重试：等一会儿再申请 */
  let retryTimer = null
  let retryCount = 0
  const RETRY_MAX = 40
  const RETRY_DELAY_MS = 45000

  function clearRetry() {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  /** 仅快速隧道自动重试；命名隧道失败通常是 token/网络问题，靠面板手动处理 */
  function scheduleRetry(reason) {
    if (cfg.mode !== 'tunnel' || cfg.tunnelKind !== 'quick') return
    if (retryCount >= RETRY_MAX) return
    clearRetry()
    retryCount += 1
    tunnel.error = `${reason}，${Math.round(RETRY_DELAY_MS / 1000)}s 后第 ${retryCount} 次重试`
    info(tunnel.error)
    retryTimer = setTimeout(() => {
      retryTimer = null
      startTunnel()
    }, RETRY_DELAY_MS)
    retryTimer.unref?.()
  }

  function killChild() {
    if (!tunnel.child) return
    try {
      tunnel.child.kill()
    } catch {
      /* ignore */
    }
    tunnel.child = null
    tunnel.url = ''
    tunnel.starting = false
  }

  /** 面向外部（切换配置 / 卸载插件）的完全停止：连同重试一起取消 */
  function stopTunnel() {
    clearRetry()
    retryCount = 0
    killChild()
  }

  function startTunnel() {
    if (cfg.mode !== 'tunnel') return
    clearRetry()
    killChild()

    // external：隧道由外部程序维护（SSH -R / frp / 自建 nginx），本插件不拉起任何进程
    if (cfg.tunnelKind === 'external') {
      tunnel.error = ''
      tunnel.url = ''
      tunnel.starting = false
      info(`external 隧道模式：仅监听回环 ${effectiveHost()}:${effectivePort()}，隧道由外部程序负责`)
      return
    }

    const bin = resolveCloudflared(cfg.cloudflaredPath)
    if (!bin) {
      tunnel.error = '没找到 cloudflared，请先安装或填写可执行文件路径'
      info(tunnel.error)
      return
    }

    const local = `http://127.0.0.1:${effectivePort()}`
    const args =
      cfg.tunnelKind === 'token'
        ? ['tunnel', '--no-autoupdate', 'run', '--token', String(cfg.tunnelToken)]
        : ['tunnel', '--no-autoupdate', '--url', local]

    if (cfg.tunnelKind === 'token' && !cfg.tunnelToken) {
      tunnel.error = '隧道 token 为空，无法启动命名隧道'
      info(tunnel.error)
      return
    }

    tunnel.starting = true
    tunnel.error = ''
    info(`启动 cloudflared: ${bin} ${args.join(' ')}`)

    let child
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (e) {
      tunnel.starting = false
      tunnel.error = `cloudflared 启动失败: ${e?.message ?? e}`
      info(tunnel.error)
      return
    }
    tunnel.child = child

    const onChunk = (buf) => {
      const text = buf.toString('utf8')
      const found = parseTunnelUrl(text)
      if (found && found !== tunnel.url) {
        tunnel.url = found
        tunnel.starting = false
        retryCount = 0
        info(`隧道就绪: ${found}`)
      }
    }
    child.stdout?.on('data', onChunk)
    child.stderr?.on('data', onChunk)

    child.on('error', (e) => {
      tunnel.starting = false
      tunnel.error = `cloudflared 进程错误: ${e?.message ?? e}`
      info(tunnel.error)
      scheduleRetry('cloudflared 进程错误')
    })
    child.on('exit', (code, signal) => {
      tunnel.starting = false
      tunnel.child = null
      if (code !== 0 && code !== null) {
        tunnel.error = `cloudflared 退出，code=${code} signal=${signal ?? '-'}`
        info(tunnel.error)
        scheduleRetry('cloudflared 退出')
      }
    })
  }

  // ───────── 设置面板用的本地管理路由 ─────────
  // 必须挂在 /api 命名空间内：DSH 的 SPA fallback 会吞掉其它顶层前缀。
  // 用 exact 路由（而非 prefix），因为「exact → 最长前缀」的匹配顺序里
  // exact 优先级最高，绝不会被 client-connection 的 /api 前缀抢走。
  function registerAdminRoutes() {
    const web = ctx.get('webServer')
    if (!web?.register) return () => {}
    const disposers = []

    const json = (res, status, obj) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(obj))
    }

    // GET /api/public-gate/state —— 读配置与运行时
    disposers.push(
      web.register({
        kind: 'exact',
        path: '/api/public-gate/state',
        handler: (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            req.resume()
            return json(res, 405, { error: 'method_not_allowed' })
          }
          req.resume()
          const t = upstreamTarget()
          json(res, 200, {
            config: {
              mode: cfg.mode,
              listenPort: cfg.listenPort,
              listenHost: cfg.listenHost,
              fixedToken: cfg.fixedToken,
              upstreamHost: cfg.upstreamHost,
              publicHost: cfg.publicHost,
              relayPort: cfg.relayPort,
              tunnelKind: cfg.tunnelKind,
              tunnelPort: cfg.tunnelPort,
              tunnelToken: cfg.tunnelToken ? '已设置' : '',
              cloudflaredPath: cfg.cloudflaredPath,
            },
            runtime: {
              mode: cfg.mode,
              listening,
              bindPort: effectivePort(),
              bindHost: effectiveHost(),
              webPort: t?.port ?? 0,
              authority: requestAuthority({ headers: req.headers }) || '',
              entry:
                cfg.mode === 'tunnel'
                  ? tunnelEntryUrl(cfg, tunnel.url)
                  : cfg.mode === 'relay'
                    ? relaiEntryUrl(cfg)
                    : directEntryUrl(cfg),
              tunnel: {
                url: tunnel.url,
                starting: tunnel.starting,
                running: Boolean(tunnel.child),
                error: tunnel.error,
              },
            },
          })
        },
      })
    )

    // POST /api/public-gate/save —— 写配置
    disposers.push(
      web.register({
        kind: 'exact',
        path: '/api/public-gate/save',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            req.resume()
            return json(res, 405, { error: 'method_not_allowed' })
          }
          const chunks = []
          let total = 0
          for await (const c of req) {
            total += c.length
            if (total > 8192) return json(res, 413, { error: 'payload_too_large' })
            chunks.push(c)
          }
          let patch
          try {
            patch = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            return json(res, 400, { error: 'bad_request' })
          }
          if (!patch || typeof patch !== 'object') {
            return json(res, 400, { error: 'bad_request' })
          }

          const editor = ctx.get('configEditor')
          const entry = ctx.fiber?.entry
          if (!editor || !entry) {
            return json(res, 409, { error: 'config_editor_unavailable' })
          }
          try {
            const next = {}
            for (const k of FIELDS) {
              // 面板把 token 显示成「已设置」占位，空串表示不改动
              if (patch[k] === undefined) continue
              if (k === 'tunnelToken' && patch[k] === '已设置') continue
              next[k] = patch[k]
            }
            await editor.edit(entry, (current) => ({ ...current, ...next }))
            json(res, 200, { saved: true, restartRequired: true })
          } catch (e) {
            json(res, 500, {
              error: 'save_failed',
              message: String(e?.message ?? e),
            })
          }
        },
      })
    )

    return () => {
      for (const d of disposers) {
        try {
          d?.()
        } catch {
          /* ignore */
        }
      }
    }
  }

  // ───────── 入口服务 ─────────
  function startServer() {
    if (!cfg.fixedToken) {
      info('fixedToken 为空，入口不启动')
      return
    }

    server = http.createServer((req, res) => {
      let url
      try {
        url = new URL(req.url ?? '/', 'http://dsh.invalid')
      } catch {
        return notFound(res)
      }

      if (
        BLOCKED_PREFIXES.some(
          (p) => url.pathname === p || url.pathname.startsWith(p + '/')
        )
      ) {
        req.resume()
        return notFound(res)
      }

      const target = upstreamTarget()
      if (!target) {
        req.resume()
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
        return res.end('DSH web server not ready')
      }

      const authority = requestAuthority(req)
      const queryToken = url.searchParams.get('token')

      // ① 带 token
      if (queryToken !== null) {
        if (queryToken !== cfg.fixedToken) {
          info('bad token', req.socket.remoteAddress)
          req.resume()
          return notFound(res)
        }
        req.resume()
        mintSession(target.port, authority).then((pairs) => {
          if (!pairs) {
            info('mint session failed')
            return notFound(res)
          }
          const rest = new URL(url)
          rest.searchParams.delete('token')
          const qs = rest.searchParams.toString()
          const to = (rest.pathname || '/') + (qs ? '?' + qs : '')
          info('token ok', req.socket.remoteAddress, '→', to)
          res.writeHead(303, {
            'set-cookie': pairs,
            location: to,
            'cache-control': 'no-store',
          })
          res.end()
        })
        return
      }

      // ② 无 token：必须已认证
      if (!isAuthed(req, authority)) {
        req.resume()
        audit(`DENY ${req.method} ${url.pathname} host=${authority}`)
        return notFound(res)
      }

      // ③ 反代（纯流式）
      const headers = outgoingHeaders(req, authority)
      audit(`PROXY ${req.method} ${url.pathname}${url.search} host=${authority}`)
      const upstream = http.request(
        {
          host: cfg.upstreamHost,
          port: target.port,
          method: req.method,
          path: upstreamPath(req.url),
          headers,
        },
        (up) => {
          const outHeaders = []
          for (let i = 0; i < up.rawHeaders.length; i += 2) {
            outHeaders.push(up.rawHeaders[i], up.rawHeaders[i + 1])
          }
          res.writeHead(up.statusCode || 502, up.statusMessage, outHeaders)
          up.pipe(res)
          up.on('error', () => res.destroy())
        }
      )
      upstream.on('error', (err) => {
        info('upstream error', err.message)
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        }
        res.end('502 Bad Gateway')
      })
      res.on('close', () => {
        if (!upstream.writableEnded) upstream.destroy()
      })
      req.pipe(upstream)
    })

    // WebSocket：DSH 浏览器端用它做实时信道，双向透传缺一半就会握手后立即重连
    server.on('upgrade', (req, socket, head) => {
      // 记账：卸载时要强制断开，否则 server.close() 永远等不到回调
      liveSockets.add(socket)
      const forget = () => liveSockets.delete(socket)
      socket.once('close', forget)
      socket.once('error', forget)
      try {
        let url
        try {
          url = new URL(req.url ?? '/', 'http://dsh.invalid')
        } catch {
          return socket.destroy()
        }
        const target = upstreamTarget()
        if (!target) {
          socket.end('HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n')
          return
        }

        const authority = requestAuthority(req)
        const queryToken = url.searchParams.get('token')
        const authed = isAuthed(req, authority)
        if (!authed && queryToken !== cfg.fixedToken) {
          info('ws reject', url.pathname, 'authed=', authed)
          socket.end('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n')
          return
        }

        const headers = outgoingHeaders(req, authority)
        const upstream = net.connect(target.port, cfg.upstreamHost, () => {
          const lines = [`${req.method} ${upstreamPath(req.url)} HTTP/1.1`]
          for (let i = 0; i < headers.length; i += 2) {
            lines.push(`${headers[i]}: ${headers[i + 1]}`)
          }
          upstream.write(lines.join('\r\n') + '\r\n\r\n')
          if (head && head.length) upstream.write(head)
          upstream.pipe(socket)
          socket.pipe(upstream)
        })
        upstream.on('error', (e) => {
          info('ws upstream error', e.message)
          socket.destroy()
        })
        socket.on('error', () => upstream.destroy())
        upstream.on('end', () => socket.end())
        socket.on('end', () => upstream.end())
      } catch (e) {
        info('ws handler error', e?.message ?? e)
        try {
          socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n')
        } catch {
          socket.destroy()
        }
      }
    })

    server.on('error', (err) => {
      info('server error', err.message)
      listening = false
    })

    const host = effectiveHost()
    const port = effectivePort()
    server.listen(port, host, () => {
      listening = true
      info(`listening ${host}:${port} (mode=${cfg.mode})`)
      if (cfg.mode === 'tunnel') {
        startTunnel()
      } else if (cfg.mode === 'relay') {
        // 中转模式：不拉起任何进程，隧道由外部（SSH -R / frp / nginx）负责
        info(`relay 模式：仅监听回环 ${host}:${port}，入口 ${relaiEntryUrl(cfg)}`)
      } else {
        info(`entry ${directEntryUrl(cfg)}`)
      }
    })
  }

  startServer()
  ctx.effect(() => registerAdminRoutes())

  ctx.effect(() => () => {
    stopTunnel()
    if (!server) return
    // 先掐掉所有 WebSocket：closeAllConnections 管不到它们，
    // 不掐干净 server.close() 的回调就不会来，卸载会永久挂起
    for (const s of liveSockets) {
      try {
        s.destroy()
      } catch {
        /* ignore */
      }
    }
    liveSockets.clear()
    return new Promise((resolve) => {
      // 兜底超时：即便底层还有残留连接，也不让卸载卡死
      const timer = setTimeout(() => {
        try {
          server.closeAllConnections?.()
        } catch {
          /* ignore */
        }
        resolve()
      }, 1500)
      timer.unref?.()
      server.close(() => {
        clearTimeout(timer)
        resolve()
      })
      try {
        server.closeAllConnections?.()
      } catch {
        /* ignore */
      }
    })
  })
}

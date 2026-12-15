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
  /** direct = 本机直接监听公网；tunnel = 经 cloudflared 出站 */
  mode: 'direct',
  listenPort: 39517,
  listenHost: '0.0.0.0',
  fixedToken: '',
  upstreamHost: '127.0.0.1',
  /** direct 模式作展示链接；tunnel 模式兼作规范化 Host（需登记进 trustedHosts） */
  publicHost: '',
  /** quick = 免账号快速隧道；token = 用 Cloudflare 后台给的隧道 token */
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
 * 隧道模式：把 Host 与 Origin 改写成规范化的公网 authority。
 *
 * 快速隧道的域名每次启动都变，没法预先登记进 trustedHosts；
 * 统一改写成固定值之后，Cookie 名（= 前缀 + sha256(authority)）保持稳定，
 * 隧道地址怎么换都不影响已有会话。
 *
 * Origin 必须写成 `http://`：本插件转发给 DSH 时用的是明文 HTTP，
 * DSH 的同源判定按自身监听协议（http）解析，写成 https 会因端口归一化
 * （443 vs 80）而判为不同源。
 */
function rewriteHeaders(rawHeaders, authority) {
  if (!authority) return passthroughHeaders(rawHeaders)
  const out = []
  const originValue = `http://${authority}`
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]
    const value = rawHeaders[i + 1]
    const lower = String(name).toLowerCase()
    if (lower === 'host') {
      out.push('Host', authority)
    } else if (lower === 'origin') {
      out.push('Origin', originValue)
    } else if (lower === 'referer') {
      out.push('Referer', String(value).replace(/^https?:\/\/[^/]+/, originValue))
    } else if (lower === 'x-forwarded-proto') {
      out.push(name, 'http')
    } else {
      out.push(name, value)
    }
  }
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
  cfg.mode = cfg.mode === 'tunnel' ? 'tunnel' : 'direct'
  cfg.tunnelKind = cfg.tunnelKind === 'token' ? 'token' : 'quick'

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

  /** 隧道运行时状态 */
  const tunnel = {
    child: null,
    url: '',
    error: '',
    starting: false,
  }

  /** 当前生效的监听端口 */
  function effectivePort() {
    return cfg.mode === 'tunnel' ? Number(cfg.tunnelPort) : Number(cfg.listenPort)
  }

  /** 当前生效的监听地址：隧道模式只监听回环 */
  function effectiveHost() {
    return cfg.mode === 'tunnel' ? '127.0.0.1' : String(cfg.listenHost)
  }

  /** 隧道模式下转发用的固定 authority */
  function canonicalAuthority() {
    if (cfg.mode !== 'tunnel') return ''
    const fixed = stripScheme(cfg.publicHost)
    if (fixed) return fixed
    // 没填 publicHost 就退回隧道分配的域名（每次启动会变，仅作兜底）
    return tunnel.url ? stripScheme(tunnel.url) : ''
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
   *   tunnel —— 用规范化的固定 authority，隧道地址随机也不影响会话。
   */
  function requestAuthority(req) {
    if (cfg.mode === 'tunnel') {
      return canonicalAuthority() || stripScheme(req.headers?.host)
    }
    const host = req.headers?.host
    if (typeof host === 'string' && host.length > 0) return host
    const t = upstreamTarget()
    return t ? `${cfg.upstreamHost}:${t.port}` : ''
  }

  /** 按模式选择合适的头改写方式 */
  function outgoingHeaders(req, authority) {
    if (cfg.mode === 'tunnel') return rewriteHeaders(req.rawHeaders, authority)
    return passthroughHeaders(req.rawHeaders)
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

  function stopTunnel() {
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

  function startTunnel() {
    if (cfg.mode !== 'tunnel') return
    stopTunnel()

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
        info(`隧道就绪: ${found}`)
      }
    }
    child.stdout?.on('data', onChunk)
    child.stderr?.on('data', onChunk)

    child.on('error', (e) => {
      tunnel.starting = false
      tunnel.error = `cloudflared 进程错误: ${e?.message ?? e}`
      info(tunnel.error)
    })
    child.on('exit', (code, signal) => {
      tunnel.starting = false
      tunnel.child = null
      if (code !== 0 && code !== null) {
        tunnel.error = `cloudflared 退出，code=${code} signal=${signal ?? '-'}`
        info(tunnel.error)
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
              authority: canonicalAuthority() || req.headers?.host || '',
              entry:
                cfg.mode === 'tunnel'
                  ? tunnelEntryUrl(cfg, tunnel.url)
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
      ctx.effect(() => registerAdminRoutes())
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
          path: req.url,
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
          const lines = [`${req.method} ${req.url} HTTP/1.1`]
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
    return new Promise((resolve) => {
      server.close(() => resolve())
      try {
        server.closeAllConnections?.()
      } catch {
        /* ignore */
      }
    })
  })
}

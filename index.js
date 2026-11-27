/**
 * dsh-public-gate —— 公网 HTTP 入口 + 固定链接令牌 + 设置面板
 *
 * 会话从哪里来：
 *   全部由 DSH 自己的 connection 服务签发与校验（browserAuth）。
 *   本插件不伪造、不剥离、不改写任何 Cookie 安全属性。
 *
 * 为什么需要独立端口：
 *   DSH Web 的监听地址由 DSH 配置决定；本插件不碰它，
 *   另开一个公网端口做「令牌校验 → 签发官方会话 → 转发」。
 *
 * 入口语义：
 *   GET  /?token=<TOKEN>      → 签发官方会话，303 跳到干净地址
 *   token 错误 / 无 token 无会话 / 配对路径 → 404
 *
 * 配置在「设置 → 公网入口」里改，通过 configEditor 持久化。
 */

import http from 'node:http'
import net from 'node:net'
import { appendFileSync } from 'node:fs'

export const name = 'public-gate'
export const inject = ['connection', 'webServer']

/** 一律 404 的路径（本方案不需要配对码） */
const BLOCKED_PREFIXES = [
  '/mobile-access/pair',
  '/mobile-access/auth/pair',
  '/mobile-access/auth/native-pair',
]

// 配置持久化用的字段名 → 设置面板读写
const FIELDS = ['listenPort', 'listenHost', 'fixedToken', 'upstreamHost', 'publicHost']

/**
 * 默认值刻意留空：令牌与公网地址属于部署环境的信息，不应写死在源码里。
 * 实际取值请在 DSH 的「设置 → 公网入口」里填写，它们会保存到 profile 配置。
 */
const DEFAULTS = {
  listenPort: 39517,
  listenHost: '0.0.0.0',
  fixedToken: '',
  upstreamHost: '127.0.0.1',
  /** 公网地址，仅用于展示访问链接；实际请求的 Host 由客户端决定 */
  publicHost: '',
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
 * 不再改写 Host/Origin：`dsh-client-connection` 的 trustedHosts 已包含公网地址，
 * 所以 DSH 会按真实公网 authority 校验并签发 Cookie，链路天然自洽。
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

/** 展示用的公网访问链接 */
function entryUrl(cfg) {
  return `http://${cfg.publicHost}:${cfg.listenPort}/?token=${cfg.fixedToken}`
}

export function apply(ctx, rawConfig) {
  const cfg = { ...DEFAULTS }
  if (rawConfig && typeof rawConfig === 'object') {
    for (const k of FIELDS) {
      const v = rawConfig[k]
      if (v !== undefined && v !== null && v !== '') cfg[k] = v
    }
  }

  const info = (...a) => {
    try {
      ctx.logger?.info?.(`[public-gate] ${a.join(' ')}`)
    } catch {
      /* ignore */
    }
  }

  // 请求审计日志：写到固定文件，便于远程排障时看清前端真实请求
  const AUDIT = 'C:\\Users\\Administrator\\Documents\\deepseek-harness\\default-workspace\\work\\public-gate-audit.log'
  const audit = (line) => {
    try {
      appendFileSync(AUDIT, `${new Date().toISOString()} ${line}\n`)
    } catch {
      /* ignore */
    }
  }

  let server = null
  let listening = null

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
   * 本次请求的真实 authority，直接取浏览器发来的 Host。
   *
   * DSH 的 Cookie 名与签名都绑定 authority，所以「签发」和「校验」必须用同一个值。
   * 取真实 Host 之后，DSH 签发的 Cookie 绑定公网地址，浏览器回传时天然匹配；
   * 同时因为 trustedHosts 已登记该地址，Host fence 也会放行。
   */
  function requestAuthority(req) {
    const host = req.headers?.host
    if (typeof host === 'string' && host.length > 0) return host
    const t = upstreamTarget()
    return t ? `${cfg.upstreamHost}:${t.port}` : ''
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

  /** 判断请求是否已持有官方会话（用真实 Host 算 authority） */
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
              listenPort: cfg.listenPort,
              listenHost: cfg.listenHost,
              fixedToken: cfg.fixedToken,
              upstreamHost: cfg.upstreamHost,
              publicHost: cfg.publicHost,
            },
            runtime: {
              listening,
              webPort: t?.port ?? 0,
              authority: req.headers?.host ?? '',
              entry: entryUrl(cfg),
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
              if (patch[k] !== undefined) next[k] = patch[k]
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

  // ───────── 公网入口 ─────────
  function startServer() {
    if (!cfg.fixedToken) {
      info('fixedToken 为空，公网入口不启动')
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
        audit(`DENY ${req.method} ${url.pathname} host=${authority} cookie=${req.headers.cookie ? 'yes' : 'no'}`)
        return notFound(res)
      }

      // ③ 反代（纯流式，头原样透传）
      const headers = passthroughHeaders(req.rawHeaders)
      audit(`PROXY ${req.method} ${url.pathname}${url.search} host=${authority} cookie=${req.headers.cookie ? 'yes' : 'no'}`)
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

        const headers = passthroughHeaders(req.rawHeaders)
        const upstream = net.connect(target.port, cfg.upstreamHost, () => {
          const lines = [`${req.method} ${req.url} HTTP/1.1`]
          for (let i = 0; i < headers.length; i += 2) {
            lines.push(`${headers[i]}: ${headers[i + 1]}`)
          }
          upstream.write(lines.join('\r\n') + '\r\n\r\n')
          if (head && head.length) upstream.write(head)
          // 双向管道
          upstream.pipe(socket)
          socket.pipe(upstream)
        })
        upstream.on('error', (e) => {
          info('ws upstream error', e.message)
          socket.destroy()
        })
        socket.on('error', () => upstream.destroy())
        // 只在「对端已正常结束」时收尾，避免互相销毁导致提前断流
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

    server.listen(Number(cfg.listenPort), String(cfg.listenHost), () => {
      listening = true
      info(`listening ${cfg.listenHost}:${cfg.listenPort}`)
      info(`entry ${entryUrl(cfg)}`)
    })
  }

  startServer()
  ctx.effect(() => registerAdminRoutes())

  ctx.effect(() => () => {
    if (!server) return
    return new Promise((resolve) => {
      server.close(() => resolve())
      // 强制断开长连接，避免 close 永久挂起
      try {
        server.closeAllConnections?.()
      } catch {
        /* ignore */
      }
    })
  })
}

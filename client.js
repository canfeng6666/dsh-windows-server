window.__ModuleLoader__.load({
  id: 'dsh-public-gate',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const NS = 'public-gate'

    /** 极简样式：只用内联样式，跟随宿主主题变量 */
    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 18, padding: '4px 2px' },
      section: { display: 'flex', flexDirection: 'column', gap: 10 },
      label: { fontSize: 13, fontWeight: 600, color: 'var(--dsh-text-primary, inherit)' },
      hint: { fontSize: 12, opacity: 0.62, lineHeight: 1.5 },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '7px 10px',
        fontSize: 13,
        borderRadius: 7,
        border: '1px solid var(--dsh-border-default, rgba(128,128,128,0.32))',
        background: 'var(--dsh-surface-raised, rgba(128,128,128,0.08))',
        color: 'var(--dsh-text-primary, inherit)',
        fontFamily: 'inherit',
        outline: 'none',
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 12 },
      row: { display: 'flex', gap: 8, alignItems: 'center' },
      btn: {
        padding: '7px 16px',
        fontSize: 13,
        fontWeight: 500,
        borderRadius: 7,
        border: '1px solid transparent',
        cursor: 'pointer',
        background: 'var(--dsh-accent-solid, #4f8cff)',
        color: '#fff',
        fontFamily: 'inherit',
      },
      btnGhost: {
        padding: '7px 14px',
        fontSize: 13,
        borderRadius: 7,
        cursor: 'pointer',
        border: '1px solid var(--dsh-border-default, rgba(128,128,128,0.32))',
        background: 'transparent',
        color: 'var(--dsh-text-primary, inherit)',
        fontFamily: 'inherit',
      },
      entry: {
        padding: '9px 11px',
        fontSize: 12,
        borderRadius: 7,
        wordBreak: 'break-all',
        background: 'var(--dsh-surface-sunken, rgba(128,128,128,0.12))',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        lineHeight: 1.55,
        userSelect: 'all',
      },
      status: { fontSize: 12, minHeight: 18 },
      chipRow: { display: 'flex', gap: 8, flexWrap: 'wrap' },
      chip: {
        padding: '7px 14px',
        fontSize: 13,
        borderRadius: 999,
        cursor: 'pointer',
        border: '1px solid var(--dsh-border-default, rgba(128,128,128,0.32))',
        background: 'transparent',
        color: 'var(--dsh-text-primary, inherit)',
        fontFamily: 'inherit',
      },
      chipActive: {
        padding: '7px 14px',
        fontSize: 13,
        borderRadius: 999,
        cursor: 'pointer',
        border: '1px solid transparent',
        background: 'var(--dsh-accent-solid, #4f8cff)',
        color: '#fff',
        fontFamily: 'inherit',
      },
    }

    function Field({ label, hint, children }) {
      return h(
        'div',
        { style: S.section },
        h('div', { style: S.label }, label),
        hint ? h('div', { style: S.hint }, hint) : null,
        children
      )
    }

    function Panel() {
      const [state, setState] = useState(null)
      const [loaded, setLoaded] = useState(false)
      const [msg, setMsg] = useState(null)
      const [saving, setSaving] = useState(false)
      const [form, setForm] = useState({
        mode: 'direct',
        listenPort: '',
        listenHost: '',
        fixedToken: '',
        upstreamHost: '',
        publicHost: '',
        relayPort: '',
        tunnelKind: 'quick',
        tunnelPort: '',
        tunnelToken: '',
        cloudflaredPath: '',
      })

      const load = useCallback(() => {
        fetch('/api/public-gate/state', { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
          .then((data) => {
            setState(data)
            setForm({
              mode: String(data?.config?.mode ?? 'direct'),
              listenPort: String(data?.config?.listenPort ?? ''),
              listenHost: String(data?.config?.listenHost ?? ''),
              fixedToken: String(data?.config?.fixedToken ?? ''),
              upstreamHost: String(data?.config?.upstreamHost ?? ''),
              publicHost: String(data?.config?.publicHost ?? ''),
              relayPort: String(data?.config?.relayPort ?? ''),
              tunnelKind: String(data?.config?.tunnelKind ?? 'quick'),
              tunnelPort: String(data?.config?.tunnelPort ?? ''),
              tunnelToken: String(data?.config?.tunnelToken ?? ''),
              cloudflaredPath: String(data?.config?.cloudflaredPath ?? ''),
            })
            setLoaded(true)
          })
          .catch((e) => {
            setMsg({ kind: 'err', text: `读取配置失败：${e.message}` })
            setLoaded(true)
          })
      }, [])

      useEffect(() => {
        load()
      }, [load])

      function set(key, value) {
        setForm((prev) => ({ ...prev, [key]: value }))
      }

      function genToken() {
        const bytes = new Uint8Array(24)
        crypto.getRandomValues(bytes)
        let bin = ''
        for (const b of bytes) bin += String.fromCharCode(b)
        const token = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        set('fixedToken', `DSH-${token}`)
      }

      async function save() {
        setSaving(true)
        setMsg(null)
        const isTunnel = form.mode === 'tunnel'
        const isRelay = form.mode === 'relay'
        const port = Number(form.listenPort)
        const tPort = Number(form.tunnelPort)
        const rPort = Number(form.relayPort)
        if (!isTunnel && !isRelay && (!Number.isInteger(port) || port < 1024 || port > 65535)) {
          setSaving(false)
          return setMsg({ kind: 'err', text: '监听端口必须是 1024–65535 之间的整数' })
        }
        if (isTunnel && (!Number.isInteger(tPort) || tPort < 1024 || tPort > 65535)) {
          setSaving(false)
          return setMsg({ kind: 'err', text: '隧道本地端口必须是 1024–65535 之间的整数' })
        }
        if (isRelay && (!Number.isInteger(rPort) || rPort < 1024 || rPort > 65535)) {
          setSaving(false)
          return setMsg({ kind: 'err', text: '中转本地端口必须是 1024–65535 之间的整数' })
        }
        if (!form.fixedToken.trim()) {
          setSaving(false)
          return setMsg({ kind: 'err', text: '令牌不能为空' })
        }
        if (isTunnel && form.tunnelKind === 'token' && !form.tunnelToken.trim()) {
          setSaving(false)
          return setMsg({ kind: 'err', text: '命名隧道需要填写 Cloudflare 的隧道 token' })
        }
        if (isTunnel && !form.publicHost.trim()) {
          setSaving(false)
          return setMsg({
            kind: 'err',
            text: '隧道模式必须填「公网域名」：它同时是登记进 trustedHosts 的固定 Host',
          })
        }
        if (isRelay && !form.publicHost.trim()) {
          setSaving(false)
          return setMsg({ kind: 'err', text: '中转模式必须填「公网域名」' })
        }
        try {
          const r = await fetch('/api/public-gate/save', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              mode: form.mode,
              listenPort: Number.isInteger(port) ? port : 39517,
              listenHost: form.listenHost.trim() || '0.0.0.0',
              fixedToken: form.fixedToken.trim(),
              upstreamHost: form.upstreamHost.trim() || '127.0.0.1',
              publicHost: form.publicHost.trim(),
              relayPort: Number.isInteger(rPort) ? rPort : 39518,
              tunnelKind: form.tunnelKind,
              tunnelPort: Number.isInteger(tPort) ? tPort : 39518,
              tunnelToken: form.tunnelToken.trim(),
              cloudflaredPath: form.cloudflaredPath.trim(),
            }),
          })
          const data = await r.json().catch(() => ({}))
          if (!r.ok) {
            setMsg({ kind: 'err', text: `保存失败：${data.error || r.status}${data.message ? ' — ' + data.message : ''}` })
          } else {
            setMsg({ kind: 'ok', text: '已保存。插件会重启以应用新配置。' })
            setTimeout(load, 1200)
          }
        } catch (e) {
          setMsg({ kind: 'err', text: `保存失败：${e.message}` })
        } finally {
          setSaving(false)
        }
      }

      if (!loaded) {
        return h('div', { style: S.hint }, '加载中…')
      }

      const runtime = state?.runtime
      const isTunnel = form.mode === 'tunnel'
      const isRelay = form.mode === 'relay'
      const unchanged =
        form.fixedToken === state?.config?.fixedToken &&
        form.publicHost === state?.config?.publicHost &&
        form.mode === state?.config?.mode &&
        form.listenPort === String(state?.config?.listenPort) &&
        form.relayPort === String(state?.config?.relayPort) &&
        form.tunnelPort === String(state?.config?.tunnelPort)
      const entry = unchanged
        ? runtime?.entry
        : isTunnel
          ? `${form.publicHost ? 'https://' + form.publicHost : '(待分配隧道域名)'}/?token=${form.fixedToken}`
          : isRelay
            ? `${form.publicHost ? 'https://' + form.publicHost : '(请填公网域名)'}/?token=${form.fixedToken}`
            : `http://${form.publicHost || '<公网IP>'}:${form.listenPort}/?token=${form.fixedToken}`

      return h(
        'div',
        { style: S.wrap },
        // 访问地址
        h(
          Field,
          {
            label: '访问地址',
            hint: '手机或其它设备打开这个链接即可进入，无需配对码。',
          },
          h('div', { style: S.entry }, entry)
        ),

        // 访问方式（三选一）
        h(
          Field,
          {
            label: '访问方式',
            hint: isTunnel
              ? '由 cloudflared 建立出站隧道，无需公网 IP，也不占用入站端口。'
              : isRelay
                ? '插件只监听回环，由你自己的服务器反代（SSH 反向隧道 + nginx）把流量送进来。'
                : '本插件直接监听公网网卡，需要服务器有公网 IP 并放行端口。',
          },
          h(
            'div',
            { style: S.chipRow },
            h(
              'button',
              {
                type: 'button',
                style: form.mode === 'direct' ? S.chipActive : S.chip,
                onClick: () => set('mode', 'direct'),
              },
              '公网直连'
            ),
            h(
              'button',
              {
                type: 'button',
                style: form.mode === 'tunnel' ? S.chipActive : S.chip,
                onClick: () => set('mode', 'tunnel'),
              },
              'Cloudflare 隧道'
            ),
            h(
              'button',
              {
                type: 'button',
                style: form.mode === 'relay' ? S.chipActive : S.chip,
                onClick: () => set('mode', 'relay'),
              },
              '服务器中转'
            )
          )
        ),

        // 令牌
        h(
          Field,
          { label: '固定令牌', hint: '链接里 token= 后面的部分。改掉后旧链接立即失效。' },
          h(
            'div',
            { style: S.row },
            h('input', {
              style: { ...S.input, ...S.mono },
              value: form.fixedToken,
              spellCheck: false,
              onChange: (e) => set('fixedToken', e.target.value),
            }),
            h('button', { type: 'button', style: S.btnGhost, onClick: genToken }, '随机生成')
          )
        ),

        // 公网域名 / 地址
        h(
          Field,
          {
            label: isTunnel || isRelay ? '公网域名' : '公网地址',
            hint: isTunnel
              ? '隧道的对外域名。同时会作为固定 Host 转发给 DSH，必须登记进 connection.trustedHosts。'
              : isRelay
                ? '服务器反代用的对外域名，必须已解析到你的服务器。'
                : '只用于生成上方访问链接。填你的公网 IP 或域名，不需要写端口和协议。',
          },
          h('input', {
            style: { ...S.input, width: 260, ...S.mono },
            value: form.publicHost,
            spellCheck: false,
            placeholder: isTunnel || isRelay ? 'dsh.example.com' : '203.0.113.10',
            onChange: (e) =>
              set('publicHost', e.target.value.replace(/^https?:\/\//, '').replace(/\/.*$/, '')),
          })
        ),

        // 直接模式：监听参数
        isTunnel || isRelay
          ? null
          : h(
              'div',
              { style: { display: 'flex', gap: 14 } },
              h(
                Field,
                { label: '监听端口', hint: '1024–65535' },
                h('input', {
                  style: { ...S.input, width: 130 },
                  value: form.listenPort,
                  inputMode: 'numeric',
                  onChange: (e) => set('listenPort', e.target.value.replace(/[^0-9]/g, '')),
                })
              ),
              h(
                Field,
                { label: '监听地址', hint: '0.0.0.0 表示所有网卡' },
                h('input', {
                  style: { ...S.input, width: 160, ...S.mono },
                  value: form.listenHost,
                  spellCheck: false,
                  onChange: (e) => set('listenHost', e.target.value),
                })
              )
            ),

        // 中转模式：本地监听端口
        isRelay
          ? h(
              'div',
              { style: S.section },
              h(
                Field,
                {
                  label: '中转本地端口',
                  hint: '只监听 127.0.0.1；服务器反代 / SSH 反向隧道指向它。',
                },
                h('input', {
                  style: { ...S.input, width: 130 },
                  value: form.relayPort,
                  inputMode: 'numeric',
                  onChange: (e) => set('relayPort', e.target.value.replace(/[^0-9]/g, '')),
                })
              )
            )
          : null,

        // 隧道模式：隧道参数
        isTunnel
          ? h(
              'div',
              { style: S.section },
              h(
                'div',
                { style: { display: 'flex', gap: 14 } },
                h(
                  Field,
                  { label: '隧道类型', hint: '快速隧道免账号，域名每次启动会变。' },
                  h(
                    'div',
                    { style: S.chipRow },
                    h(
                      'button',
                      {
                        type: 'button',
                        style: form.tunnelKind === 'quick' ? S.chipActive : S.chip,
                        onClick: () => set('tunnelKind', 'quick'),
                      },
                      '快速隧道'
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        style: form.tunnelKind === 'token' ? S.chipActive : S.chip,
                        onClick: () => set('tunnelKind', 'token'),
                      },
                      '命名隧道'
                    )
                  )
                ),
                h(
                  Field,
                  { label: '本地端口', hint: 'cloudflared 指向它，只监听 127.0.0.1' },
                  h('input', {
                    style: { ...S.input, width: 130 },
                    value: form.tunnelPort,
                    inputMode: 'numeric',
                    onChange: (e) => set('tunnelPort', e.target.value.replace(/[^0-9]/g, '')),
                  })
                )
              ),
              form.tunnelKind === 'token'
                ? h(
                    Field,
                    {
                      label: '隧道 Token',
                      hint: 'Cloudflare 后台那条隧道给的 token；域名需在后台指向 http://localhost:本地端口。',
                    },
                    h('input', {
                      style: { ...S.input, ...S.mono },
                      value: form.tunnelToken,
                      spellCheck: false,
                      type: 'password',
                      onChange: (e) => set('tunnelToken', e.target.value),
                    })
                  )
                : null,
              h(
                Field,
                {
                  label: 'cloudflared 路径',
                  hint: '留空则从 PATH 查找。Windows 常见位置：C:\\Program Files\\cloudflared\\cloudflared.exe',
                },
                h('input', {
                  style: { ...S.input, ...S.mono },
                  value: form.cloudflaredPath,
                  spellCheck: false,
                  placeholder: '（留空自动查找）',
                  onChange: (e) => set('cloudflaredPath', e.target.value),
                })
              )
            )
          : null,

        // 上游
        h(
          Field,
          { label: '上游地址', hint: 'DSH Web 所在主机，通常保持 127.0.0.1。端口由 DSH 自动跟随。' },
          h('input', {
            style: { ...S.input, width: 200, ...S.mono },
            value: form.upstreamHost,
            spellCheck: false,
            onChange: (e) => set('upstreamHost', e.target.value),
          })
        ),

        // 运行状态
        h(
          'div',
          { style: S.hint },
          `运行状态：${runtime?.listening ? '监听中' : '未启动'}` +
            (runtime?.webPort ? `　DSH Web 端口：${runtime.webPort}` : '') +
            (isTunnel
              ? `　隧道：${
                  runtime?.tunnel?.running
                    ? runtime?.tunnel?.url || '已启动，等待地址'
                    : runtime?.tunnel?.starting
                      ? '启动中…'
                      : '未运行'
                }`
              : isRelay
                ? '　中转：由外部反代接入'
                : '') +
            (isTunnel && runtime?.tunnel?.error ? `　错误：${runtime.tunnel.error}` : '')
        ),

        // 操作
        h(
          'div',
          { style: { ...S.row, marginTop: 4 } },
          h(
            'button',
            { type: 'button', style: S.btn, onClick: save, disabled: saving },
            saving ? '保存中…' : '保存'
          ),
          h('button', { type: 'button', style: S.btnGhost, onClick: load }, '重新读取')
        ),

        msg
          ? h(
              'div',
              {
                style: {
                  ...S.status,
                  color:
                    msg.kind === 'err'
                      ? 'var(--dsh-danger-solid, #e5534b)'
                      : 'var(--dsh-success-solid, #3fb950)',
                },
              },
              msg.text
            )
          : null,

        h(
          'div',
          { style: { ...S.hint, borderTop: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.2))', paddingTop: 12 } },
          isTunnel
            ? '隧道出口是 HTTPS，但你的公网域名仍需登记进 connection.trustedHosts，否则 DSH 会拒绝请求。快速隧道的域名每次启动会变；想让会话稳定就填固定域名并用命名隧道。'
            : isRelay
              ? '中转模式：插件只监听回环，需要你在服务器上做反代（nginx）并有一条 SSH 反向隧道指向本机端口。域名同样要登记进 connection.trustedHosts。'
              : '纯 HTTP 不加密；Web Push 不可用。令牌泄露等同入口泄露，请自行保管。'
        )
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'public-gate',
              order: 500,
              label: () => '公网入口',
            },
            Panel
          )
        )
      },
    }
  },
})

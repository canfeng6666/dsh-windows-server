# dsh-public-gate

给 DeepSeek Harness 加一个**带固定令牌的远程入口**。手机或其他设备打开一条链接就能进入 DSH，不需要配对码、也不需要装证书。

支持两种访问方式，**配置里二选一，同时只跑一种**：

| 模式 | 适用场景 | 需要什么 |
|---|---|---|
| **公网直连** | 服务器自带公网 IP | 放行一个入站端口 |
| **Cloudflare 隧道** | 没有公网 IP、只走 NAT 出网 | 装一个 `cloudflared`，不需要开放入站端口 |

## 它解决什么

DSH 默认只监听 `127.0.0.1`。想从外网访问，通常会卡在三件事上：

1. DSH 的 Web 监听地址不接受公网绑定
2. 浏览器会拒收跨协议不匹配的安全 Cookie
3. 会话凭据由 DSH 自己签发，外部无法伪造

这个插件不伪造任何凭据 —— 它调用 DSH 自己的 `connection` 服务签发**官方会话 Cookie**，然后把自己变成一个入口。

## 工作方式

公网直连：

```
设备浏览器
   │  http://<公网IP>:39517/?token=<令牌>
   ▼
本插件（监听 0.0.0.0）
   │  ① 校验令牌  ② 换官方会话 Cookie  ③ 303 跳转
   ▼
127.0.0.1:<DSH 端口>
```

Cloudflare 隧道：

```
设备浏览器
   │  https://<隧道域名>/?token=<令牌>
   ▼
Cloudflare 边缘  ──出站隧道──►  cloudflared（本机）
                                   │ 转发到 127.0.0.1:39518
                                   ▼
                              本插件（只监听回环）
                                   │ Host 改写成固定域名
                                   ▼
                              127.0.0.1:<DSH 端口>
```

后续请求原样转发，包括 `/api`、静态资源与 WebSocket。

## 安装

```bash
# 1. 克隆到任意目录
git clone https://github.com/canfeng6666/dsh-windows-server.git
cd dsh-windows-server

# 2. 装进 DSH（profile 名按自己的改，桌面版是 desktop）
dsh plugin --profile desktop add "$(pwd)"
```

Windows PowerShell：

```powershell
git clone https://github.com/canfeng6666/dsh-windows-server.git
cd dsh-windows-server
dsh plugin --profile desktop add "$PWD"
```

装完后在 DSH 里启用 `dsh-public-gate` 这个 bundle，然后重启 DSH。

## 配置

打开 **设置 → 公网入口**。

先选访问方式，面板会按模式显示对应字段。

公共字段：

| 项 | 说明 |
|---|---|
| 固定令牌 | 链接里 `token=` 后面的值，可一键随机生成 |
| 上游地址 | DSH Web 所在主机，通常保持 `127.0.0.1` |

公网直连模式：

| 项 | 说明 |
|---|---|
| 公网地址 | 你的公网 IP 或域名，用于生成展示链接 |
| 监听端口 | 1024–65535，默认 `39517` |
| 监听地址 | `0.0.0.0` 表示所有网卡 |

Cloudflare 隧道模式：

| 项 | 说明 |
|---|---|
| 公网域名 | 隧道的对外域名，**同时是转发给 DSH 的固定 Host** |
| 隧道类型 | `快速隧道` 免账号，域名每次启动会变；`命名隧道` 用后台 token，域名固定 |
| 本地端口 | cloudflared 指向它，默认 `39518`，只监听 `127.0.0.1` |
| 隧道 Token | 命名隧道必填，从 Cloudflare 后台那条隧道复制 |
| cloudflared 路径 | 留空则从 `PATH` 查找 |

保存后插件重启并应用。配置写入 profile 的插件配置行，不落在仓库里。

### 安装 cloudflared

隧道模式需要本机有 `cloudflared`。

```powershell
# Windows
winget install --id Cloudflare.cloudflared
```

```bash
# Linux
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 \
  -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared
```

装好后重开 DSH，或在面板「cloudflared 路径」里填绝对路径。

### 命名隧道要先在后台配好

1. Cloudflare Zero Trust → Networks → Tunnels → 创建隧道
2. Public Hostname 指向 `http://localhost:39518`（与面板里的本地端口一致）
3. 复制隧道 token 填入面板

### 必须同时配置 trustedHosts

`dsh-client-connection` 需要把这个对外地址加入白名单，否则 DSH 的 Host 围栏会拒绝请求。

- 公网直连：填**公网 IP**
- 隧道模式：填**公网域名**（不是 trycloudflare 随机域名，而是你在面板填的那个固定域名）

在 profile 的 `cordis.patch.yml` 里追加：

```yaml
- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts:
      - "你的公网IP或固定域名"
```

> 隧道模式为什么必须填固定域名：本插件会把所有隧道请求的 Host 统一改写成这个值。
> 快速隧道的随机域名没法预登记，而固定 Host 能让 Cookie 名保持稳定 ——
> 隧道地址怎么换，浏览器的会话都不受影响。

## 访问规则

| 情况 | 结果 |
|---|---|
| 令牌正确 | 303 跳到干净地址，直接进入 |
| 令牌错误 | 404 |
| 无令牌且无会话 | 404 |
| 访问配对路径 | 404 |
| 已持有会话 | 正常代理 |

## 前置条件

公网直连：

1. 云安全组放行监听端口
2. 系统防火墙放行监听端口
3. 有可达的公网地址

隧道模式：

1. 本机能出站访问 `*.cloudflare.com`（走 NAT 即可，不用开入站）
2. 已安装 `cloudflared`
3. 命名隧道需要 Cloudflare 账号并预先建好隧道与 Public Hostname

## 已知限制

| 项 | 公网直连 | Cloudflare 隧道 |
|---|---|---|
| 传输加密 | 明文 HTTP | 浏览器到 CF 是 HTTPS |
| Web Push | 不可用 | 可用（可信 HTTPS 源） |
| 域名稳定性 | 固定 | 快速隧道每次启动随机 |
| 入站端口 | 需放行 | 不需要 |
| 依赖 | 无 | 本机 `cloudflared` 常驻 |

通用限制：

- 令牌是固定值，泄露等同入口泄露
- 会话时长由 DSH 的 `cookieMaxAgeDays` 决定
- 隧道随插件启动/停止，DSH 关闭后隧道即断

## 排障

```bash
# 看端口（直连模式看 39517，隧道模式看 39518）
netstat -ano | findstr 39517
netstat -ano | findstr 39518

# 本机自测（应返回 404）
curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:39517/

# 读配置与运行状态（含隧道地址、错误）
curl -s http://127.0.0.1:<DSH端口>/api/public-gate/state
```

隧道模式常见问题：

| 现象 | 原因 |
|---|---|
| 面板显示「没找到 cloudflared」 | 未安装，或路径填错 |
| 一直「启动中…」 | 出站被拦，检查能否访问 `cloudflare.com` |
| 隧道起来了但页面 404 | 公网域名没登记进 `trustedHosts` |
| 隧道地址每次启动都变 | 快速隧道的固有行为，改用命名隧道 |

若页面一直显示「重新连接中」，先硬刷新浏览器（Ctrl+Shift+R）清掉缓存的旧模块版本。

## 许可

MIT

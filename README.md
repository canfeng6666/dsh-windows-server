# dsh-public-gate

给 DeepSeek Harness 加一个**带固定令牌的远程入口**。手机或其他设备打开一条链接就能进入 DSH，不需要配对码、也不需要装证书。

支持三种访问方式（`mode` 三选一，同时只跑一种）：

| mode | 名称 | 适用场景 | 需要什么 |
|---|---|---|---|
| `direct` | **公网直连** | 服务器自带公网 IP | 放行一个入站端口 |
| `tunnel` | **Cloudflare 隧道** | 没有公网 IP、只走 NAT 出网 | 装一个 `cloudflared`，不需要开放入站端口 |
| `relay` | **服务器中转** | 自己有服务器和域名 | 一条 SSH 反向隧道 + nginx 反代，插件不拉起任何进程 |

> 推荐顺序：有服务器和域名就用 **relay**（最稳、无限流、数据只经自己服务器）；
> 没有服务器才考虑 Cloudflare 隧道。

## 一键配置（relay 服务器中转）

`relay` 模式不需要手写任何配置——脚本会把本机隧道、DSH profile、服务器 nginx、证书全部做好。

```bash
# 全程一条命令（Windows 用 Git Bash，Linux/macOS 用自带 bash）
./scripts/setup-relay.sh \
  --server root@<你的服务器IP> \
  --domain <你的域名> \
  --ssh-key ~/.ssh/<你的密钥>

# 先试跑不动手
./scripts/setup-relay.sh --server ... --domain ... --dry-run

# 只要 http 先跑通（不申请证书）
./scripts/setup-relay.sh --server ... --domain ... --skip-cert
```

脚本自动完成：

1. 检查本机 ssh/curl 与 DSH profile 是否存在
2. 核对域名是否解析到该服务器
3. 生成固定令牌（重复执行会复用已有令牌，不换链接）
4. 写 `public-gate: relay` 配置，并把域名加进 `connection.trustedHosts`
5. 装本机常驻反向隧道（Windows 计划任务 / Linux systemd / macOS LaunchAgent，断线 10 秒重连）
6. 在服务器上写 nginx 反代站点（自动识别 宝塔 / Debian / RHEL 目录）
7. 申请 HTTPS 证书（优先 certbot，退回 acme.sh webroot）
8. 自检：无令牌应 404、带令牌应 303

脚本目录：

| 文件 | 作用 |
|---|---|
| `scripts/setup-relay.sh` | 主脚本（在本机跑） |
| `scripts/remote/nginx-setup.sh` | 在目标服务器执行：写 nginx 反代站点 |
| `scripts/remote/cert-setup.sh` | 在目标服务器执行：申请证书 |
| `scripts/remote/cert-apply-443.sh` | 在目标服务器执行：给站点补 443 段 |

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
| 隧道类型 | `快速隧道` 免账号，域名每次启动会变；`命名隧道` 用后台 token，域名固定（服务器中转请用 `mode: relay`） |
| 本地端口 | cloudflared 指向它，默认 `39518`，只监听 `127.0.0.1` |
| 隧道 Token | 命名隧道必填，从 Cloudflare 后台那条隧道复制 |
| cloudflared 路径 | 留空则从 `PATH` 查找 |

服务器中转模式（`mode: relay`，面板上选「服务器中转」）：

| 项 | 说明 |
|---|---|
| 公网域名 | 服务器反代用的对外域名，必须已解析到你的服务器 |
| 中转本地端口 | 只监听 `127.0.0.1`，服务器反代 / SSH 反向隧道指向它，默认 `39518` |

保存后插件重启并应用。配置写入 profile 的插件配置行，不落在仓库里。

> 模式选择与后台行为：
> - `direct` —— 插件直接监听公网网卡
> - `tunnel` —— 插件拉起 cloudflared 出站隧道（**只有这个模式会起隧道进程**）
> - `relay` —— 插件只监听回环，不拉起任何隧道进程

### 服务器中转（relay）怎么配

`relay` 模式下插件只做三件事：监听回环端口、校验令牌、转发并改写头，**不启动任何子进程**。

#### 手动配置（脚本之外的等价步骤）

1. 本机起一条常驻 SSH 反向隧道：

```bash
ssh -N -R 127.0.0.1:39518:127.0.0.1:39518 user@<你的服务器>
```

2. 服务器上 nginx 反代到该回环端口：

```nginx
location / {
    proxy_pass http://127.0.0.1:39518;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 3600s;
    client_max_body_size 500m;
}
```

3. DSH profile 配置：

```yaml
- id: public-gate
  name: "dsh-public-gate"
  config:
    mode: relay
    listenPort: 39517
    listenHost: 127.0.0.1
    relayPort: 39518
    fixedToken: <固定令牌>
    upstreamHost: 127.0.0.1
    publicHost: <你的域名>

- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts:
      - "<你的域名>"
```

4. 重启 DSH 生效。

#### 服务器侧 sshd 建议

保持 `GatewayPorts no`：这样反向隧道只绑 `127.0.0.1`，源站端口不会对公网暴露，
公网唯一入口就是 nginx 的 443。

#### 字段说明

| 项 | 说明 |
|---|---|
| `relayPort` | 本机监听端口，也是服务器反代指向的端口，默认 `39518` |
| `publicHost` | 对外域名，用于生成展示链接 |
| `fixedToken` | 链接里的 `token=` |

> 老配置文件里的 `mode: tunnel` + `tunnelKind: external` 会自动升级成 `mode: relay`，
> 不需要手工改。

### 安装 cloudflared

Cloudflare 隧道模式需要本机有 `cloudflared`；`外部隧道` 模式不需要。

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

隧道模式（`mode: tunnel`，Cloudflare）：

1. 本机能出站访问 `*.cloudflare.com`（走 NAT 即可，不用开入站）
2. 已安装 `cloudflared`
3. 命名隧道需要 Cloudflare 账号并预先建好隧道与 Public Hostname

服务器中转（`mode: relay`）：

1. 一台可 SSH 的服务器，能跑 nginx 且 80/443 对公网放行
2. 一个已解析到该服务器的域名
3. 本机能出站 SSH 连上该服务器（走 NAT 即可，不用开入站）
4. 本机 `ssh` / `curl` 可用，且有 DSH profile 目录

## 已知限制

| 项 | 公网直连 | Cloudflare 隧道 | 服务器中转（relay） |
|---|---|---|---|
| 传输加密 | 明文 HTTP | 浏览器到 CF 是 HTTPS | 浏览器到服务器是 HTTPS |
| Web Push | 不可用 | 可用 | 可用 |
| 域名稳定性 | 固定 | 快速隧道每次启动随机 | 固定 |
| 入站端口 | 需放行 | 不需要 | 服务器需 80/443 |
| 数据经过谁 | 自己 | Cloudflare | **只有自己服务器** |
| 限流 | 无 | 有（429/1015） | 无 |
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

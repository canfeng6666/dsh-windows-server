# dsh-public-gate

给 DeepSeek Harness 加一个**带固定令牌的公网 HTTP 入口**。手机或其他设备打开一条链接就能进入 DSH，不需要配对码、不需要装证书、不需要任何第三方内网穿透服务。

## 它解决什么

DSH 默认只监听 `127.0.0.1`。想从外网访问，通常会卡在三件事上：

1. DSH 的 Web 监听地址不接受公网绑定
2. 浏览器会拒收跨协议不匹配的安全 Cookie
3. 会话凭据由 DSH 自己签发，外部无法伪造

这个插件不伪造任何凭据 —— 它调用 DSH 自己的 `connection` 服务签发**官方会话 Cookie**，然后把自己变成一个公网入口。

## 工作方式

```
设备浏览器
   │  http://<公网IP>:39517/?token=<令牌>
   ▼
本插件（公网端口）
   │  ① 校验令牌
   │  ② 用 DSH 的 launch token 换官方会话 Cookie
   │  ③ 303 跳到去掉令牌的地址
   ▼
127.0.0.1:<DSH 端口>   ← DSH Web 本体，不做任何修改
```

后续请求原样转发，包括 `/api` 与静态资源。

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

打开 **设置 → 公网入口**，填写：

| 项 | 说明 |
|---|---|
| 固定令牌 | 链接里 `token=` 后面的值，面板内可一键随机生成 |
| 公网地址 | 你的公网 IP 或域名，只用于生成展示链接 |
| 监听端口 | 1024–65535，默认 `39517` |
| 监听地址 | `0.0.0.0` 表示所有网卡 |
| 上游地址 | DSH Web 所在主机，通常保持 `127.0.0.1` |

保存后插件重启并应用。配置写入 profile 的插件配置行，不落在仓库里。

### 必须同时配置 trustedHosts

`dsh-client-connection` 需要把你的公网地址加入白名单，否则 DSH 的 Host 围栏会拒绝请求，且目录选择器会退化成服务端原生对话框。

在 profile 的 `cordis.patch.yml` 里追加：

```yaml
- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts:
      - "你的公网IP或域名"
```

## 访问规则

| 情况 | 结果 |
|---|---|
| 令牌正确 | 303 跳到干净地址，直接进入 |
| 令牌错误 | 404 |
| 无令牌且无会话 | 404 |
| 访问配对路径 | 404 |
| 已持有会话 | 正常代理 |

## 前置条件

1. 云安全组放行监听端口
2. 系统防火墙放行监听端口
3. 有可达的公网地址

## 已知限制

- **纯 HTTP，不加密**。公网明文传输；要加密需在前面加一层 TLS 终结
- Web Push 不可用，浏览器要求可信 HTTPS origin
- 令牌是固定值，泄露等同入口泄露
- 会话时长由 DSH 的 `cookieMaxAgeDays` 决定

## 排障

```bash
# 看端口
netstat -ano | findstr 39517

# 本机自测（应返回 404）
curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:39517/

# 读配置与运行状态
curl -s http://127.0.0.1:<DSH端口>/api/public-gate/state
```

若页面一直显示「重新连接中」，先硬刷新浏览器（Ctrl+Shift+R）清掉缓存的旧模块版本。

## 许可

MIT

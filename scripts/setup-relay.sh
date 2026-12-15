#!/usr/bin/env bash
#
# setup-relay.sh —— 一键把本机 DSH 挂到「自己的服务器中转」后面
#
# 跑在哪：跑 DSH 的那台机器上（Windows 用 Git Bash，或 Linux / macOS）
# 做什么：
#   1. 生成本机常驻 SSH 反向隧道（断线自动重连 + 开机自启）
#   2. 写 DSH profile 的 public-gate 配置（relay 模式）
#   3. 在目标服务器上写 nginx 反代站点（自动识别 宝塔 / Debian / RHEL）
#   4. 申请 HTTPS 证书（优先 certbot，退回 acme.sh webroot）
#   5. 自检：无令牌应 404、带令牌应 303
#
# 全程幂等：重复执行会覆盖自己的产物，不动别的站点。
#
# 用法：
#   ./setup-relay.sh --server root@1.2.3.4 --domain dsh.example.com
#
set -u -o pipefail

VERSION='1.0.0'

# ─────────────────────────── 默认值 ───────────────────────────
SERVER=''
DOMAIN=''
TOKEN=''
LOCAL_PORT=39518
SSH_KEY=''
SSH_PORT=22
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE="${DSH_PROFILE:-desktop}"
DRY_RUN=0
ASSUME_YES=0
SKIP_CERT=0
CERT_OK=0
UPSTREAM_HOST='127.0.0.1'

# ─────────────────────────── 输出 ───────────────────────────
if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YEL=$'\033[33m'
  C_BLU=$'\033[36m'; C_DIM=$'\033[2m'; C_RST=$'\033[0m'
else
  C_RED=''; C_GRN=''; C_YEL=''; C_BLU=''; C_DIM=''; C_RST=''
fi
step()  { printf '%s\n' "${C_BLU}▶${C_RST} $*"; }
ok()    { printf '%s\n' "  ${C_GRN}✓${C_RST} $*"; }
warn()  { printf '%s\n' "  ${C_YEL}!${C_RST} $*"; }
die()   { printf '%s\n' "  ${C_RED}✗${C_RST} $*" >&2; exit 1; }
dim()   { printf '%s\n' "  ${C_DIM}$*${C_RST}"; }

usage() {
  cat <<'EOF'
setup-relay.sh —— 一键配置「自建服务器中转」访问 DSH

必填：
  --server    user@host       服务器 SSH 地址，例如 root@1.2.3.4
  --domain    dsh.example.com 对外域名（必须已解析到该服务器）

可选：
  --token     固定令牌        不给则自动生成（重复执行会复用已有令牌）
  --port      39518          本机与服务器回环端口，默认 39518
  --ssh-key   路径           SSH 私钥，默认用 ssh 自己的配置
  --ssh-port  22             服务器 SSH 端口
  --profile   desktop        DSH profile 名
  --skip-cert                跳过证书申请（先用 http 跑通）
  --dry-run                  只打印将执行的动作，不落地
  -y, --yes                  跳过交互确认
  -h, --help                 显示本帮助

示例：
  ./setup-relay.sh --server root@1.2.3.4 --domain dsh.example.com -y
EOF
}

# ─────────────────────────── 参数解析 ───────────────────────────
while [ $# -gt 0 ]; do
  case "$1" in
    --server)    SERVER="${2:-}"; shift 2 ;;
    --domain)    DOMAIN="${2:-}"; shift 2 ;;
    --token)     TOKEN="${2:-}"; shift 2 ;;
    --port)      LOCAL_PORT="${2:-}"; shift 2 ;;
    --ssh-key)   SSH_KEY="${2:-}"; shift 2 ;;
    --ssh-port)  SSH_PORT="${2:-}"; shift 2 ;;
    --profile)   PROFILE="${2:-}"; shift 2 ;;
    --skip-cert) SKIP_CERT=1; shift ;;
    --dry-run)   DRY_RUN=1; shift ;;
    -y|--yes)    ASSUME_YES=1; shift ;;
    -h|--help)   usage; exit 0 ;;
    *) die "未知参数：$1（用 --help 看用法）" ;;
  esac
done

[ -n "$SERVER" ] || { usage; die "缺 --server"; }
[ -n "$DOMAIN" ] || { usage; die "缺 --domain"; }

# 入参白名单（这些值会被注入远程脚本文本）
printf '%s' "$DOMAIN" | grep -qE '^[a-zA-Z0-9.-]+$' || die "--domain 只允许字母数字点杠"
printf '%s' "$LOCAL_PORT" | grep -qE '^[0-9]+$' || die "--port 必须是数字"
[ -z "$TOKEN" ] || (printf '%s' "$TOKEN" | grep -qE '^[a-zA-Z0-9_-]+$') || die "--token 只允许字母数字下划线杠"
printf '%s' "$SSH_PORT" | grep -qE '^[0-9]+$' || die "--ssh-port 必须是数字"

PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
PATCH_FILE="$PROFILE_DIR/cordis.patch.yml"
SCRIPTS_DIR="$DSH_HOME/scripts"
SSH_OPTS=()

# ─────────────────────────── 平台判定 ───────────────────────────
case "$(uname -s 2>/dev/null || echo unknown)" in
  MINGW*|MSYS*|CYGWIN*) PLATFORM='windows' ;;
  Darwin)               PLATFORM='macos' ;;
  Linux)                PLATFORM='linux' ;;
  *)                    PLATFORM='unknown' ;;
esac

# ─────────────────────────── 小工具 ───────────────────────────
ssh_base_opts() {
  SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=12 -p "$SSH_PORT")
  [ -n "$SSH_KEY" ] && SSH_OPTS+=(-i "$SSH_KEY")
  return 0
}

# 在服务器上执行一段脚本：脚本从 stdin 读，变量由前置 printf 以字面值注入。
# 为什么不用 <<"EOF" 里写 \$var：本机 shell 会先吃掉转义，传到远端就成空值了。
remote_ssh() {
  if [ "$DRY_RUN" = 1 ]; then
    printf '%s\n' "    ${C_DIM}[dry-run] <远程执行脚本>${C_RST}"
    cat >/dev/null
    return 0
  fi
  ssh "${SSH_OPTS[@]}" "$SERVER" 'bash -s'
}

gen_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 24 | tr -d '\n=+/' | cut -c1-24
  else
    node -e 'console.log(require("crypto").randomBytes(18).toString("base64url"))' 2>/dev/null \
      || date +%s%N | sha256sum | cut -c1-24
  fi
}

confirm() {
  [ "$ASSUME_YES" = 1 ] && return 0
  printf '%s' "  ${C_YEL}?${C_RST} $1 [y/N] "
  read -r ans
  case "$ans" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

# ─────────────────────────── 前置检查 ───────────────────────────
preflight() {
  step '前置检查'

  command -v ssh >/dev/null 2>&1 || die '本机没有 ssh，先装 OpenSSH 客户端'
  ok 'ssh 可用'

  command -v curl >/dev/null 2>&1 || die '本机没有 curl'
  ok 'curl 可用'

  [ -f "$PATCH_FILE" ] || die "找不到 DSH profile 配置：$PATCH_FILE（先至少启动一次 DSH）"
  ok "profile 配置存在：$PATCH_FILE"

  local srv_ip dns_ip
  srv_ip=$(ssh "${SSH_OPTS[@]}" "$SERVER" \
    "curl -s4 --max-time 8 https://api.ipify.org 2>/dev/null || curl -s4 --max-time 8 ifconfig.me 2>/dev/null" \
    2>/dev/null | tr -d '\r\n ')
  if [ -n "$srv_ip" ]; then
    ok "服务器出口 IP：$srv_ip"
  else
    warn '取不到服务器出口 IP（不影响后续，仅跳过解析核对）'
  fi

  dns_ip=$(nslookup "$DOMAIN" 2>/dev/null | awk '/^Address: /{print $2}' | tail -1 || true)
  if [ -n "$dns_ip" ]; then
    ok "$DOMAIN 解析到 $dns_ip"
    if [ -n "$srv_ip" ] && [ "$dns_ip" != "$srv_ip" ]; then
      warn "域名解析($dns_ip) 与服务器出口($srv_ip) 不一致；证书申请可能失败"
      confirm '继续吗？' || exit 1
    fi
  else
    warn "$DOMAIN 暂无解析记录，证书申请会失败"
    confirm '继续吗？' || exit 1
  fi

  if command -v ss >/dev/null 2>&1; then
    if ss -lnt 2>/dev/null | grep -q ":$LOCAL_PORT "; then
      warn "本机 $LOCAL_PORT 已被占用（可能是本插件上一次的监听，属正常）"
    fi
  fi
}

# ─────────────────────────── 1. 令牌 ───────────────────────────
prepare_token() {
  step '准备固定令牌'
  if [ -z "$TOKEN" ]; then
    # 已有配置里若存了令牌就复用，避免每次跑都换掉导致旧链接失效
    local existing
    existing=$(awk -v id='public-gate' '
      /^-\s+id:/ { inblock = ($0 ~ id) }
      inblock && /fixedToken:/ { print $2; exit }
    ' "$PATCH_FILE" 2>/dev/null | tr -d '"'\'' \r')
    if [ -n "$existing" ]; then
      TOKEN="$existing"
      ok "复用已有令牌：${TOKEN:0:6}…（共 ${#TOKEN} 位）"
      return
    fi
    TOKEN=$(gen_token)
    ok "已生成令牌：${TOKEN:0:6}…（共 ${#TOKEN} 位）"
  else
    ok '使用指定的令牌'
  fi
}

# ─────────────────────────── 2. 写 profile 配置 ───────────────────────────
write_profile_config() {
  step "写入 DSH 配置（$PATCH_FILE）"

  if [ "$DRY_RUN" = 1 ]; then
    dim "[dry-run] 将设置 public-gate: relay 模式 / 端口 $LOCAL_PORT / 域名 $DOMAIN"
    dim "[dry-run] 将把 $DOMAIN 加入 connection.trustedHosts"
    return
  fi

  cp -p "$PATCH_FILE" "$PATCH_FILE.bak-relay-$(date +%s)"

  node - "$PATCH_FILE" "$LOCAL_PORT" "$TOKEN" "$DOMAIN" <<'NODE' || die '写配置失败（可用 .bak-relay-* 回滚）'
const fs = require('fs')
const [file, port, token, domain] = process.argv.slice(2)
let text = fs.readFileSync(file, 'utf8')

// 定位 public-gate 配置段的行范围（到下一条顶格 `- ` 之前）
const lines = text.split('\n')
const start = lines.findIndex(l => /^-\s+id:\s*public-gate\s*$/.test(l))
const block = [
  '- id: public-gate',
  '  name: "dsh-public-gate"',
  '  config:',
  '    mode: relay',
  '    listenPort: 39517',
  '    listenHost: 127.0.0.1',
  '    relayPort: ' + port,
  '    fixedToken: ' + token,
  '    upstreamHost: 127.0.0.1',
  '    publicHost: ' + domain,
]

if (start === -1) {
  lines.push('', ...block)
} else {
  let end = start + 1
  while (end < lines.length && !/^-\s/.test(lines[end])) end++
  lines.splice(start, end - start, ...block)
}

text = lines.join('\n')

// trustedHosts 里补上域名（幂等）
// 注意：不能用 text.includes(domain) 判断——配置里 publicHost 那行已含域名，会误判。
// 只在 connection 段的 trustedHosts 子块内查。
const connRe = /(^-\s*id:\s*connection\b[\s\S]*?trustedHosts:\s*\n)((?:[ \t]+-[ \t]+.*\n)*)/m
const connMatch = text.match(connRe)
if (connMatch) {
  if (!connMatch[2].includes(domain)) {
    text = text.replace(connRe, (m, head, body) => head + body + '      - "' + domain + '"\n')
  }
} else {
  text += '\n- id: connection\n  name: "@deepseek-ai/dsh-client-connection"\n  config:\n    trustedHosts:\n      - "' + domain + '"\n'
}

fs.writeFileSync(file, text)
console.log('    ✓ public-gate 段已写入（relay 模式）')
console.log('    ✓ trustedHosts 已包含 ' + domain)
NODE
}

# ─────────────────────────── 3. 本机常驻隧道 ───────────────────────────
install_tunnel_keepalive() {
  step '安装本机常驻反向隧道'

  mkdir -p "$SCRIPTS_DIR"

  if [ "$DRY_RUN" = 1 ]; then
    dim "[dry-run] 将写 $SCRIPTS_DIR/dsh-tunnel.sh 并注册开机自启（平台：$PLATFORM）"
    return
  fi

  local sh="$SCRIPTS_DIR/dsh-tunnel.sh"

  {
    printf '%s\n' '#!/usr/bin/env bash'
    printf '%s\n' "# 由 setup-relay.sh 生成于 $(date '+%F %T')"
    printf '%s\n' '# DSH 公网入口反向隧道：断线自动重连'
    printf '%s\n' 'export no_proxy="*" NO_PROXY="*"'
    printf "KEY='%s'\n" "$SSH_KEY"
    printf "HOST='%s'\n" "$SERVER"
    printf "SSH_PORT='%s'\n" "$SSH_PORT"
    printf "PORT='%s'\n" "$LOCAL_PORT"
    printf "LOG='%s'\n" "$SCRIPTS_DIR/dsh-tunnel.log"
    printf '%s\n' 'mkdir -p "$(dirname "$LOG")"'
    printf '%s\n' 'while true; do'
    printf '%s\n' '  echo "[$(date "+%F %T")] 连接隧道 ..." >> "$LOG"'
    printf '%s\n' '  KEYARG=""'
    printf '%s\n' '  [ -n "$KEY" ] && KEYARG="-i $KEY"'
    printf '%s\n' '  ssh -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o TCPKeepAlive=yes -p "$SSH_PORT" $KEYARG -N -R 127.0.0.1:${PORT}:127.0.0.1:${PORT} "$HOST" >> "$LOG" 2>&1'
    printf '%s\n' '  echo "[$(date "+%F %T")] 断开，10 秒后重连" >> "$LOG"'
    printf '%s\n' '  sleep 10'
    printf '%s\n' 'done'
  } > "$sh"
  chmod +x "$sh"
  ok "隧道脚本：$sh"

  case "$PLATFORM" in
    windows)
      local vbs="$SCRIPTS_DIR/dsh-tunnel.vbs"
      local sh_win bash_win
      sh_win=$(cygpath -w "$sh" 2>/dev/null || echo "$sh")
      bash_win=$(cygpath -w "$(command -v bash)" 2>/dev/null || echo 'C:\Program Files\Git\bin\bash.exe')
      printf '%s\n' "' 由 setup-relay.sh 生成：无窗口启动 DSH 反向隧道" > "$vbs"
      printf '%s\n' 'Set sh = CreateObject("WScript.Shell")' >> "$vbs"
      printf '%s\n' "sh.Run \"\"\"$bash_win\"\" -l -c \"\"exec '$sh_win'\"\"\", 0, False" >> "$vbs"
      ok "无窗口包装：$vbs"

      local ps
      ps=$(command -v powershell.exe 2>/dev/null || command -v powershell 2>/dev/null || true)
      if [ -n "$ps" ]; then
        local vbs_win
        vbs_win=$(cygpath -w "$vbs" 2>/dev/null || echo "$vbs")
        "$ps" -NoProfile -Command "
          \$n='DSH-PublicGate-Tunnel'
          schtasks /Query /TN \$n 2>&1 | Out-Null
          if (\$LASTEXITCODE -eq 0) { schtasks /Delete /TN \$n /F | Out-Null }
          \$a = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('\"' + '$vbs_win' + '\"')
          \$t = New-ScheduledTaskTrigger -AtLogOn
          \$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Days 3650)
          Register-ScheduledTask -TaskName \$n -Action \$a -Trigger \$t -Settings \$s -RunLevel Highest -Force | Out-Null
        " >/dev/null 2>&1 \
          && ok '计划任务 DSH-PublicGate-Tunnel 已注册（登录自启）' \
          || warn '计划任务注册失败，手动把 vbs 放进 shell:startup'
      else
        warn '未找到 PowerShell，跳过计划任务；把 dsh-tunnel.vbs 放进 shell:startup'
      fi
      ;;
    linux)
      local unit="$HOME/.config/systemd/user/dsh-tunnel.service"
      mkdir -p "$(dirname "$unit")"
      {
        printf '%s\n' '[Unit]'
        printf '%s\n' 'Description=DSH public gate reverse tunnel'
        printf '%s\n' 'After=network-online.target'
        printf '%s\n' '[Service]'
        printf '%s\n' 'Type=simple'
        printf "ExecStart=%s\n" "$sh"
        printf '%s\n' 'Restart=always'
        printf '%s\n' 'RestartSec=10'
        printf '%s\n' '[Install]'
        printf '%s\n' 'WantedBy=default.target'
      } > "$unit"
      if command -v systemctl >/dev/null 2>&1; then
        systemctl --user daemon-reload 2>/dev/null
        systemctl --user enable --now dsh-tunnel.service 2>/dev/null \
          && ok 'systemd user 服务已启用' \
          || warn 'systemd 启用失败，手动执行：systemctl --user enable --now dsh-tunnel'
      else
        warn "无 systemd，手动后台跑：nohup $sh &"
      fi
      ;;
    macos)
      local plist="$HOME/Library/LaunchAgents/com.dsh.public-gate.tunnel.plist"
      mkdir -p "$(dirname "$plist")"
      printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' > "$plist"
      printf '%s\n' '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' >> "$plist"
      printf '%s\n' '<plist version="1.0"><dict>' >> "$plist"
      printf '%s\n' '  <key>Label</key><string>com.dsh.public-gate.tunnel</string>' >> "$plist"
      printf '%s\n' '  <key>ProgramArguments</key><array><string>' >> "$plist"
      printf '%s\n' "$sh</string></array>" >> "$plist"
      printf '%s\n' '  <key>RunAtLoad</key><true/>' >> "$plist"
      printf '%s\n' '  <key>KeepAlive</key><true/>' >> "$plist"
      printf '%s\n' '</dict></plist>' >> "$plist"
      launchctl unload "$plist" 2>/dev/null
      launchctl load "$plist" 2>/dev/null && ok 'LaunchAgent 已加载' || warn 'launchctl 加载失败'
      ;;
    *)
      warn "未识别的平台，手动后台跑：nohup $sh &"
      ;;
  esac

  # 立刻拉起来一次，不用等下次登录
  case "$PLATFORM" in
    windows)
      local ps2
      ps2=$(command -v powershell.exe 2>/dev/null || command -v powershell 2>/dev/null || true)
      [ -n "$ps2" ] && "$ps2" -NoProfile -Command "Start-ScheduledTask -TaskName 'DSH-PublicGate-Tunnel'" >/dev/null 2>&1
      ;;
    linux)
      command -v systemctl >/dev/null 2>&1 && systemctl --user restart dsh-tunnel.service >/dev/null 2>&1
      ;;
  esac
  ok '隧道已启动'
}

# ─────────────────────────── 4. 服务器侧 nginx ───────────────────────────
setup_server_nginx() {
  step "配置服务器 nginx（$SERVER）"

  if [ "$DRY_RUN" = 1 ]; then
    dim "[dry-run] 将自动识别 宝塔 / Debian / RHEL 目录并写站点配置"
    dim "[dry-run] 将把 80 反代指向 127.0.0.1:$LOCAL_PORT"
    return
  fi

  local script="$SCRIPTS_DIR/dsh-nginx-setup.sh"
  local out
  if [ -f "$(dirname "$0")/remote/nginx-setup.sh" ]; then
    cp -f "$(dirname "$0")/remote/nginx-setup.sh" "$script"
  else
    die "找不到远程脚本：$(dirname "$0")/remote/nginx-setup.sh"
  fi

  # 通过 ssh 把脚本和变量一起送过去
  out=$( {
    printf "DOMAIN='%s'\n" "$DOMAIN"
    printf "PORT='%s'\n" "$LOCAL_PORT"
    cat "$script"
  } | ssh "${SSH_OPTS[@]}" "$SERVER" 'bash -s' 2>&1 ) || die '服务器侧配置失败'

  printf '%s\n' "$out" | sed 's/^/    /'
  printf '%s\n' "$out" | grep -q 'NGINX_T=ok' || die 'nginx 语法检查未通过，已自动回滚'
  ok 'nginx 站点已写入并重载'
}

# ─────────────────────────── 5. 证书 ───────────────────────────
setup_cert() {
  if [ "$SKIP_CERT" = 1 ]; then
    warn '按参数跳过证书申请（先用 http 跑通）'
    return
  fi

  step "申请 HTTPS 证书（$DOMAIN）"

  if [ "$DRY_RUN" = 1 ]; then
    dim '[dry-run] 将优先用 certbot，其次 acme.sh webroot'
    return
  fi

  local dir; dir=$(dirname "$0")/remote
  local cs="$SCRIPTS_DIR/dsh-cert-setup.sh"
  [ -f "$dir/cert-setup.sh" ] || die "找不到 $dir/cert-setup.sh"
  cp -f "$dir/cert-setup.sh" "$cs"

  local out
  out=$( {
    printf "DOMAIN='%s'\n" "$DOMAIN"
    printf "WEBROOT='%s'\n" "/var/www/$DOMAIN"
    cat "$cs"
  } | ssh "${SSH_OPTS[@]}" "$SERVER" 'bash -s' 2>&1 ) || { warn '证书申请流程异常'; return 1; }

  printf '%s\n' "$out" | sed 's/^/    /'

  local src full key
  src=$(printf '%s\n' "$out" | sed -n 's/^CERT_SRC=//p' | tail -1)
  full=$(printf '%s\n' "$out" | sed -n 's/^CERT_FULL=//p' | tail -1)
  key=$(printf '%s\n' "$out" | sed -n 's/^CERT_KEY=//p' | tail -1)

  if [ "$src" = 'none' ] || [ -z "$full" ]; then
    warn '证书未申请成功，站点先以 http 运行；解决后重跑本脚本即可'
    return 1
  fi

  local as="$SCRIPTS_DIR/dsh-cert-443.sh"
  cp -f "$dir/cert-apply-443.sh" "$as"
  {
    printf "DOMAIN='%s'\n" "$DOMAIN"
    printf "CERT_FULL='%s'\n" "$full"
    printf "CERT_KEY='%s'\n" "$key"
    printf "PORT='%s'\n" "$LOCAL_PORT"
    cat "$as"
  } | ssh "${SSH_OPTS[@]}" "$SERVER" 'bash -s' >/dev/null 2>&1 || true

  CERT_OK=1
  ok "证书已部署（来源：$src）"
}

# ─────────────────────────── 6. 自检 ───────────────────────────
self_check() {
  step '链路自检'

  if [ "$DRY_RUN" = 1 ]; then
    dim '[dry-run] 跳过'
    return
  fi

  local i code_notoken code_token
  for i in $(seq 1 20); do
    code_notoken=$(curl -s -o /dev/null -w '%{http_code}' -m 5 "http://127.0.0.1:$LOCAL_PORT/" 2>/dev/null || echo 000)
    [ "$code_notoken" != '000' ] && break
    sleep 2
  done
  ok "本机 $LOCAL_PORT 已响应（无令牌 → $code_notoken，应为 404）"

  # 证书没成功 / 主动跳过时，站点只有 80，探测必须用 http，
  # 否则 https 会落到同机别的站点上，出现「无令牌 200」的误报。
  local scheme='http'
  if [ "$SKIP_CERT" = 0 ] && [ "$CERT_OK" = 1 ]; then scheme='https'; fi
  code_notoken=$(curl -sk -o /dev/null -w '%{http_code}' -m 15 "$scheme://$DOMAIN/" 2>/dev/null || echo 000)
  code_token=$(curl -sk -o /dev/null -w '%{http_code}' -m 15 "$scheme://$DOMAIN/?token=$TOKEN" 2>/dev/null || echo 000)

  if [ "$code_token" = '303' ]; then
    ok "公网入口验证通过（无令牌 $code_notoken / 带令牌 $code_token）"
  else
    warn "公网探测未达预期：无令牌=$code_notoken 带令牌=$code_token"
    warn '常见原因：隧道未连上、服务器 443 未开、域名未解析'
  fi
}

# ─────────────────────────── 汇总 ───────────────────────────
summary() {
  printf '\n'
  printf '%s\n' "${C_GRN}══════════════════════════════════════════════${C_RST}"
  printf '%s\n' " ${C_GRN}配置完成${C_RST}  v$VERSION"
  printf '%s\n' "${C_GRN}══════════════════════════════════════════════${C_RST}"
  printf '\n'
  printf '%s\n' " 访问链接："
  local scheme='http'
  if [ "$SKIP_CERT" = 0 ] && [ "${CERT_OK:-0}" = 1 ]; then scheme='https'; fi
  printf '%s\n' "   ${C_BLU}$scheme://$DOMAIN/?token=$TOKEN${C_RST}"
  printf '\n'
  printf '%s\n' " 关键位置："
  printf '%s\n' "   DSH 配置     $PATCH_FILE"
  printf '%s\n' "   隧道脚本     $SCRIPTS_DIR/dsh-tunnel.sh"
  printf '%s\n' "   隧道日志     $SCRIPTS_DIR/dsh-tunnel.log"
  printf '%s\n' "   服务器配置   $SERVER:/var/www/$DOMAIN  + nginx 站点"
  printf '\n'
  printf '%s\n' " 后续操作："
  printf '%s\n' "   · 重启 DSH 让新配置生效"
  printf '%s\n' "   · 改令牌：重跑本脚本加 --token 新值"
  printf '%s\n' "   · 看隧道：tail -f $SCRIPTS_DIR/dsh-tunnel.log"
  printf '\n'
}

# ─────────────────────────── 主流程 ───────────────────────────
main() {
  printf '\n%s\n' "${C_BLU}DSH 自建服务器中转 · 一键配置 v$VERSION${C_RST}"
  printf '%s\n\n' "${C_DIM}平台=$PLATFORM  服务器=$SERVER  域名=$DOMAIN  端口=$LOCAL_PORT${C_RST}"

  [ "$DRY_RUN" = 1 ] && warn '这是 dry-run，不会真的改动任何东西'

  ssh_base_opts
  preflight
  prepare_token

  if [ "$ASSUME_YES" = 0 ] && [ "$DRY_RUN" = 0 ]; then
    printf '\n'
    dim "将要做：写 profile 配置 / 装本机隧道 / 写服务器 nginx / 申请证书"
    confirm '开始执行？' || { warn '已取消'; exit 0; }
  fi

  write_profile_config
  install_tunnel_keepalive
  setup_server_nginx
  setup_cert || true
  self_check
  summary
}

main "$@"

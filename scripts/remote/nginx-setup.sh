#!/usr/bin/env bash
# 在目标服务器上执行：写 nginx 反代站点（由 setup-relay.sh 上传并运行）
# 入参（环境变量）：DOMAIN  PORT
set -u
: "${DOMAIN:?需要 DOMAIN}"
: "${PORT:?需要 PORT}"

# ── 识别 nginx 站点目录 ──
if [ -d /www/server/panel/vhost/nginx ]; then
  KIND='baota'; NGX_DIR='/www/server/panel/vhost/nginx'
elif [ -d /etc/nginx/sites-available ]; then
  KIND='debian'; NGX_DIR='/etc/nginx/sites-available'
elif [ -d /etc/nginx/conf.d ]; then
  KIND='rhel'; NGX_DIR='/etc/nginx/conf.d'
else
  echo "ERR:没有找到 nginx 配置目录"; exit 1
fi
echo "KIND=$KIND"
echo "NGX_DIR=$NGX_DIR"

CONF="$NGX_DIR/$DOMAIN.conf"
WAR_DIR="/var/www/$DOMAIN"
if [ "$KIND" = 'baota' ]; then WER_LOG='/www/wwwlogs'; else WER_LOG='/var/log/nginx'; fi
mkdir -p "$WAR_DIR" "$WER_LOG"

# 宝塔的证书验证 include 只有面板建站时才生成；不存在就别 include
if [ "$KIND" = 'baota' ] && [ -f "/www/server/panel/vhost/nginx/well-known/$DOMAIN.conf" ]; then
  CERT_INC="    include /www/server/panel/vhost/nginx/well-known/$DOMAIN.conf;"
else
  CERT_INC=""
fi

# 注意：这里用带引号的 heredoc，nginx 变量（$host 等）原样保留
cat > "$CONF" <<CONFEOF
server {
    listen 80;
    server_name $DOMAIN;
    root $WAR_DIR;
    index index.html;

$CERT_INC

    access_log $WER_LOG/$DOMAIN.log;
    error_log  $WER_LOG/$DOMAIN.error.log;

    location /.well-known/acme-challenge/ {
        root $WAR_DIR;
        allow all;
    }

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        client_max_body_size 500m;
    }
}
CONFEOF

echo "CONF=$CONF"

if [ "$KIND" = 'debian' ]; then
  mkdir -p /etc/nginx/sites-enabled
  ln -sf "$CONF" "/etc/nginx/sites-enabled/$DOMAIN.conf"
fi

if nginx -t 2>/tmp/ngx.err; then
  echo "NGINX_T=ok"
else
  echo "NGINX_T=fail"
  tail -5 /tmp/ngx.err
  rm -f "$CONF"
  [ "$KIND" = 'debian' ] && rm -f "/etc/nginx/sites-enabled/$DOMAIN.conf"
  exit 2
fi

nginx -s reload 2>/dev/null || systemctl reload nginx 2>/dev/null || true
echo "RELOADED=1"

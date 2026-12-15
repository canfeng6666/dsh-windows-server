#!/usr/bin/env bash
# 在目标服务器上执行：给已有站点配置补 443 段
# 入参（环境变量）：DOMAIN  CERT_FULL  CERT_KEY  PORT
set -u
: "${DOMAIN:?}" ; : "${CERT_FULL:?}" ; : "${CERT_KEY:?}"
PORT="${PORT:-39518}"

CONF=''
for d in /www/server/panel/vhost/nginx /etc/nginx/sites-available /etc/nginx/conf.d; do
  if [ -f "$d/$DOMAIN.conf" ]; then CONF="$d/$DOMAIN.conf"; break; fi
done
[ -n "$CONF" ] || exit 0
grep -q 'listen 443' "$CONF" && exit 0

cat >> "$CONF" <<CONFEOF

server {
    listen 443 ssl;
    http2 on;
    server_name $DOMAIN;
    root /var/www/$DOMAIN;
    ssl_certificate     $CERT_FULL;
    ssl_certificate_key $CERT_KEY;
    ssl_protocols TLSv1.2 TLSv1.3;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_buffering off;
        proxy_read_timeout 3600s;
        client_max_body_size 500m;
    }
}
CONFEOF

nginx -t 2>/dev/null && (nginx -s reload 2>/dev/null || systemctl reload nginx 2>/dev/null) || true
echo "SSL_APPLIED=1"

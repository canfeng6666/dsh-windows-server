#!/usr/bin/env bash
# 在目标服务器上执行：用 webroot 申请证书，并给站点补 443 段
# 入参（环境变量）：DOMAIN  WEBROOT
set -u
: "${DOMAIN:?需要 DOMAIN}"
WEBROOT="${WEBROOT:-/var/www/$DOMAIN}"
mkdir -p "$WEBROOT/.well-known/acme-challenge"

# ── 方案 A：certbot ──
if command -v certbot >/dev/null 2>&1; then
  if certbot certonly --webroot -w "$WEBROOT" -d "$DOMAIN" \
       --non-interactive --agree-tos --register-unsafely-without-email \
       --keep-until-expiring >/tmp/certbot.log 2>&1; then
    echo "CERT_SRC=certbot"
    echo "CERT_FULL=/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
    echo "CERT_KEY=/etc/letsencrypt/live/$DOMAIN/privkey.pem"
    exit 0
  fi
  echo "CERTBOT_FAIL=$(tail -2 /tmp/certbot.log | tr '\n' ' ')"
fi

# ── 方案 B：acme.sh ──
ACME="$HOME/.acme.sh/acme.sh"
if [ ! -f "$ACME" ]; then
  curl -fsSL https://get.acme.sh | sh -s "email=admin@$DOMAIN" >/tmp/acme_install.log 2>&1 || true
fi
if [ -f "$ACME" ]; then
  # acme.sh 新版不再推荐 ec-256，直接给 ec-384（兼容旧版也会接受）
  "$ACME" --issue -d "$DOMAIN" -w "$WEBROOT" --keylength ec-384 >/tmp/acme.log 2>&1
  if [ $? -ne 0 ]; then
    # 兜底：旧版 acme.sh 可能只认 ec-256
    "$ACME" --issue -d "$DOMAIN" -w "$WEBROOT" --keylength ec-256 --force >/tmp/acme.log 2>&1
  fi
  if [ $? -eq 0 ]; then
    "$ACME" --install-cert -d "$DOMAIN" --ecc \
      --key-file       "/etc/ssl/$DOMAIN.key" \
      --fullchain-file "/etc/ssl/$DOMAIN.crt" >/dev/null 2>&1
    echo "CERT_SRC=acmesh"
    echo "CERT_FULL=/etc/ssl/$DOMAIN.crt"
    echo "CERT_KEY=/etc/ssl/$DOMAIN.key"
    exit 0
  fi
  echo "ACME_FAIL=$(tail -2 /tmp/acme.log | tr '\n' ' ')"
fi

echo "CERT_SRC=none"

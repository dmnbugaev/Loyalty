#!/bin/bash
# Запуск ВЛАДЕЛЬЦЕМ с правами sudo, один раз:
#   ssh -t vapeserver sudo bash /home/admin/loyalty-deploy/bootstrap.sh /home/admin/loyalty-deploy
# Делает: docker (PG18), /var/www/Loyalty + .env, systemd, sudoers,
# nginx (фаза A → certbot → полная конфигурация).
set -euo pipefail

SRC=${1:?usage: bootstrap.sh <dir-with-deploy-files>}
ENV_SRC=$SRC/Loyalty.env
TARGET=/var/www/Loyalty
CERT_DOMAIN_1=loyalty.xn--j1ahceql.xn--p1ai
CERT_DOMAIN_2=loyalty.xn----8sbabcv8afu6axg.xn--p1ai

[ -f "$ENV_SRC" ] || { echo "нет $ENV_SRC — сначала rsync от разработчика"; exit 1; }

echo "== 1/8 docker"
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker

echo "== 2/8 каталог приложения"
mkdir -p "$TARGET"
chown admin:admin "$TARGET"
install -m 600 -o admin -g admin "$ENV_SRC" "$TARGET/.env"

echo "== 3/8 PostgreSQL 18"
DB_PASSWORD=$(grep '^POSTGRES_PASSWORD=' "$TARGET/.env" | cut -d= -f2-)
cd "$SRC"
POSTGRES_PASSWORD="$DB_PASSWORD" docker compose -f compose.yaml up -d db
sleep 5
docker compose -f compose.yaml ps

echo "== 4/8 systemd"
install -m 644 "$SRC/loyalty.service" /etc/systemd/system/loyalty.service
systemctl daemon-reload
systemctl enable loyalty.service

echo "== 5/8 sudoers (рестарт сервиса без пароля — для post-receive)"
echo 'admin ALL=(root) NOPASSWD: /usr/bin/systemctl restart loyalty.service' \
  > /etc/sudoers.d/loyalty-deploy
chmod 440 /etc/sudoers.d/loyalty-deploy
visudo -c >/dev/null

echo "== 6/8 nginx фаза A (:80, только ACME)"
install -m 644 "$SRC/nginx-loyalty-http.conf" /etc/nginx/sites-available/loyalty
ln -sf /etc/nginx/sites-available/loyalty /etc/nginx/sites-enabled/loyalty
nginx -t
systemctl reload nginx

echo "== 7/8 certbot"
certbot certonly --webroot -w /var/www/html \
  -d "$CERT_DOMAIN_1" -d "$CERT_DOMAIN_2" \
  --non-interactive --agree-tos --keep-until-expiring \
  --register-unsafely-without-email || \
certbot certonly --webroot -w /var/www/html \
  -d "$CERT_DOMAIN_1" -d "$CERT_DOMAIN_2" \
  --non-interactive --agree-tos --keep-until-expiring

echo "== 8/8 nginx полная конфигурация (:80→:443 → 127.0.0.1:3100)"
install -m 644 "$SRC/nginx-loyalty.conf" /etc/nginx/sites-available/loyalty
nginx -t
systemctl reload nginx

echo
echo "bootstrap готов. Дальше разработчик: git push vapeserver main"

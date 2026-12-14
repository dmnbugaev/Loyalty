#!/bin/bash
# Запуск ВЛАДЕЛЬЦЕМ с правами sudo, один раз:
#   ssh -t vapeserver sudo bash /home/admin/loyalty-deploy/bootstrap.sh /home/admin/loyalty-deploy
# Требует: в $SRC лежат Loyalty.env и compose.yaml (rsync от разработчика),
# на хосте — Node.js 22+ (post-receive собирает backend и admin на сервере).
# Делает: nginx/certbot, docker (PG18), /var/www/Loyalty + .env,
# /var/backups/loyalty, systemd, sudoers,
# nginx (фаза A → certbot → полная конфигурация).
set -euo pipefail

SRC=${1:?usage: bootstrap.sh <dir-with-deploy-files>}
ENV_SRC=$SRC/Loyalty.env
TARGET=/var/www/Loyalty
CERT_DOMAIN_1=loyalty.xn--j1ahceql.xn--p1ai
CERT_DOMAIN_2=loyalty.xn----8sbabcv8afu6axg.xn--p1ai

[ -f "$ENV_SRC" ] || { echo "нет $ENV_SRC — сначала rsync от разработчика"; exit 1; }

echo "== 1/9 prerequisites (nginx, certbot, node)"
# post-receive собирает backend и admin на сервере — нужен Node 22+
# (vite 7 в admin требует 20.19+/22.12+). Ставим через nodesource заранее.
if ! command -v node >/dev/null; then
  echo "ОШИБКА: node не найден. Установите Node.js 22+ (nodesource) и повторите." >&2
  exit 1
fi
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 12)) process.exit(1)' \
  || { echo "ОШИБКА: node $(node -v), нужен 22.12+"; exit 1; }
command -v nginx >/dev/null || { apt-get update && apt-get install -y nginx; }
command -v certbot >/dev/null || apt-get install -y certbot

echo "== 2/9 docker"
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker
# admin запускает docker compose (backup-юнит, ручные команды) без sudo.
usermod -aG docker admin

echo "== 3/9 каталог приложения"
mkdir -p "$TARGET"
chown admin:admin "$TARGET"
install -m 600 -o admin -g admin "$ENV_SRC" "$TARGET/.env"
# Каталог бэкапов: пишет loyalty-backup.service от пользователя admin.
install -d -m 750 -o admin -g admin /var/backups/loyalty

echo "== 4/9 PostgreSQL 18"
# Все POSTGRES_* (user/db/password/port) берём из .env — compose их подхватит;
# POSTGRES_PORT должен быть свободен на хосте и совпадать с портом в DATABASE_URL.
set -a; . "$TARGET/.env"; set +a
docker compose -f "$SRC/compose.yaml" up -d db
sleep 5
docker compose -f "$SRC/compose.yaml" ps

echo "== 5/9 systemd"
install -m 644 "$SRC/loyalty.service" /etc/systemd/system/loyalty.service
systemctl daemon-reload
systemctl enable loyalty.service

echo "== 6/9 sudoers (рестарт сервиса без пароля — для post-receive)"
echo 'admin ALL=(root) NOPASSWD: /usr/bin/systemctl restart loyalty.service' \
  > /etc/sudoers.d/loyalty-deploy
chmod 440 /etc/sudoers.d/loyalty-deploy
visudo -c >/dev/null

echo "== 7/9 nginx фаза A (:80, только ACME)"
install -m 644 "$SRC/nginx-loyalty-http.conf" /etc/nginx/sites-available/loyalty
ln -sf /etc/nginx/sites-available/loyalty /etc/nginx/sites-enabled/loyalty
nginx -t
systemctl reload nginx

echo "== 8/9 certbot"
certbot certonly --webroot -w /var/www/html \
  -d "$CERT_DOMAIN_1" -d "$CERT_DOMAIN_2" \
  --non-interactive --agree-tos --keep-until-expiring \
  --register-unsafely-without-email || \
certbot certonly --webroot -w /var/www/html \
  -d "$CERT_DOMAIN_1" -d "$CERT_DOMAIN_2" \
  --non-interactive --agree-tos --keep-until-expiring

echo "== 9/9 nginx полная конфигурация (:80→:443 → 127.0.0.1:3100)"
install -m 644 "$SRC/nginx-loyalty.conf" /etc/nginx/sites-available/loyalty
nginx -t
systemctl reload nginx

echo
echo "bootstrap готов. Дальше разработчик: git push vapeserver main"

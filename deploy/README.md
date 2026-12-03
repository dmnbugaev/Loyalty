# Деплой Loyalty на vapeserver (5.63.158.22)

Паттерн сайтов vapeserver: bare-репозиторий + post-receive + systemd + nginx
(см. `docs/architecture/EXISTING_SYSTEM_AUDIT.md` §9). Всё из этого каталога
копируется/используется на сервере; в git файлы хранятся как источник.

Статус: **заблокирован SSH-бан текущего IP** (обрыв до баннера на порту 22222
и с этой машины, и через myserver). Разбан — через консоль хостера:
`fail2ban-client set sshd unbanip <наш-IP>` (или sshguard аналог), затем
`ssh vapeserver 'echo ok'`.

## 0. DNS — ГОТОВО 29.11.2026

Владелец добавил A-записи (проверено через 8.8.8.8; префикс `loyalty.*`
выбран им при создании записей):

```
loyalty.прохук.рф      → 5.63.158.22   (loyalty.xn--j1ahceql.xn--p1ai)
loyalty.бункер-табак.рф → 5.63.158.22  (loyalty.xn----8sbabcv8afu6axg.xn--p1ai)
```

.env (`MOYSKLAD_WEBHOOK_URL_BASE_*`) и nginx приведены к `loyalty.*`.

## 1. PostgreSQL 18

Предпочтительно Docker (в репо есть `compose.yaml`):

```bash
ssh vapeserver
docker --version || # если нет docker: apt install docker.io docker-compose-plugin
cd /var/www/Loyalty && docker compose up -d db
```

Альтернатива без Docker: PGDG-репозиторий (`apt install postgresql-18`),
пользователь/база по `.env` ниже. Порт наружу не открывать — только 127.0.0.1.

## 2. Каталог приложения и bare-репозиторий

```bash
sudo mkdir -p /home/admin/repos/loyalty.git && sudo chown admin /home/admin/repos/loyalty.git
git init --bare /home/admin/repos/loyalty.git
install -m 755 deploy/post-receive /home/admin/repos/loyalty.git/hooks/post-receive
```

`post-receive` делает checkout в `/var/www/Loyalty`, npm ci, build,
`db:migrate` и рестартует сервис. Права на рестарт:

```bash
# sudoers: admin может рестартовать только loyalty
echo 'admin ALL=(root) NOPASSWD: /bin/systemctl restart loyalty.service' \
  | sudo tee /etc/sudoers.d/loyalty-deploy
```

## 3. .env продакшена

`/var/www/Loyalty/.env` — по образцу `.env.example`, секреты генерируются
заново (не копировать локальные!). Обязательные группы: DATABASE_URL (порт
Docker-PG), JWT_SECRET, OTP_HMAC_SECRET/OTP_ENCRYPTION_KEY,
TELEGRAM_BOT_TOKEN_PROHOOK/BUNKER (токены действующих ботов),
WEBSITE_API_TOKEN_PROHOOK/BUNKER (совпадают с теми, что будут в `.env`
сайтов и MiniApp-серверов), MOYSKLAD_TOKEN_*, MOYSKLAD_WEBHOOK_SECRET_*,
MOYSKLAD_WEBHOOK_URL_BASE_BUNKER=https://loyalty.бункер-табак.рф,
MOYSKLAD_WEBHOOK_URL_BASE_PROHOOK=https://loyalty.прохук.рф, APP_PORT=3100
(nginx проксирует на 127.0.0.1:3100).

## 4. Первый деплой и сиды

```bash
git remote add vapeserver vapeserver:repos/loyalty.git  # локально
git push vapeserver main                                    # хук поднимет всё
```

Сиды (один раз, идемпотентные):

```bash
cd /var/www/Loyalty
node scripts/seed-loyalty.mjs                 # tenants prohook/bunker + правила
node scripts/seed-admin.mjs -- --login <login> --password '...'
```

## 5. systemd и nginx

```bash
sudo install deploy/loyalty.service /etc/systemd/system/loyalty.service
sudo systemctl daemon-reload && sudo systemctl enable --now loyalty

sudo cp deploy/nginx-loyalty.conf /etc/nginx/sites-available/loyalty
sudo ln -sf /etc/nginx/sites-available/loyalty /etc/nginx/sites-enabled/
sudo nginx -t
# TLS (после DNS-записей шага 0):
sudo certbot --nginx -d loyalty.xn--j1ahceql.xn--p1ai -d loyalty.xn----8sbabcv8afu6axg.xn--p1ai
sudo systemctl reload nginx
```

## 6. Смоук

```bash
curl -fsS https://loyalty.xn--j1ahceql.xn--p1ai/health
# вебхук МойСклад: продажа на кассе → проводка в журнале операций админки
# OTP: привязка карты в @prohook_app_bot → заявка → approve → списание с кодом
```

## 7. После запуска

- Импорт базы Тейки (ProHook) и контрагентов МойСклад (Бункер) — через
  админку `POST /v1/imports/teyca` (файл) и `POST /v1/imports/moysklad`
  (сначала dryRun=true).
- ЛК сайтов переводится на `GET /v1/integrations/website/balance`
  (env `LOYALTY_API_URL` в проектах сайтов) — блокер: в Loyalty нужны
  термины программы (курсы ₽↔баллы) и импортированные балансы, иначе
  у всех клиентов нули.
- Монитор-пробки в MonitorBot, баннинг SSH.

## 8. Бэкапы и восстановление

Ежедневный pg_dump через контейнер compose (формат `-Fc`), ротация
14 дневных + 8 воскресных копий, опциональная офсайт-копия на myserver.

**Установка (один раз):**

```bash
sudo install -m 755 deploy/backup-loyalty.sh /usr/local/bin/backup-loyalty.sh
sudo install -m 644 deploy/loyalty-backup.service deploy/loyalty-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now loyalty-backup.timer
# первый прогон вручную и проверка:
sudo systemctl start loyalty-backup.service && journalctl -u loyalty-backup -n 20
ls -lh /var/backups/loyalty/
```

**Офсайт-копия (настоятельно рекомендуется):** на vapeserver
`ssh-keygen -t ed25519 -f ~/.ssh/id_backup -N ""`, публичный ключ — в
`~/.ssh/authorized_keys` на myserver, затем drop-in:

```bash
sudo systemctl edit loyalty-backup.service
# [Service]
# Environment=BACKUP_REMOTE=<user>@130.49.149.189:/srv/backups/loyalty
# (на myserver: sudo mkdir -p /srv/backups/loyalty && chown <user>)
sudo systemctl daemon-reload
```

rsync без --delete: удалённая копия — надёжное сверх-множество, чистить
её на myserver по мере надобности.

**Проверка дампа:** `docker compose -f /var/www/Loyalty/compose.yaml exec -T db pg_restore --list < <файл> | head`.

**Восстановление (полное):**

```bash
ssh vapeserver
sudo systemctl stop loyalty
cd /var/www/Loyalty
# поднять ПУСТУЮ базу (текущую не удалять до успешного restore):
docker compose exec -T db psql -U postgres -c "drop database loyalty_restore" || true
docker compose exec -T db psql -U postgres -c "create database loyalty_restore"
docker compose exec -T db pg_restore -U postgres -d loyalty_restore --no-owner < /var/backups/loyalty/<файл>.dump
# проверка, затем переключение:
docker compose exec -T db psql -U postgres -c "alter database loyalty rename to loyalty_broken"
docker compose exec -T db psql -U postgres -c "alter database loyalty_restore rename to loyalty"
sudo systemctl start loyalty && curl -fsS localhost:3100/health
```

**Ограничение:** это снапшоты на момент копирования (ночью), не PITR.
Теряется до суток данных; для до-минутного восстановления нужен
wal-archiving — заведём позже, если потребуется.

## 9. Мониторинг

Приложение само делает ночную сверку ledger (04:00, после бэкапа):
балансы = Σ проводок = Σ активных лотов по каждой сети. Результат —
в таблице `system_checks` и в блоке `lastNightlyCheck` отчекта
`GET /v1/cutover/readiness`; при расхождении — ERROR в journald.

Что добавить во внешний MonitorBot (myserver, раз в час):

- `GET https://loyalty.прохук.рф/health` → 200;
- `GET https://loyalty.бункер-табак.рф/health` → 200;
- свежесть бэкапов на vapeserver: файл в `/var/backups/loyalty/` моложе
  26 часов (можно локальной cron-пробкой, отправляющей алерт боту);
- (опционально) алерт при `journalctl -u loyalty -p err --since "1 hour ago"`
  непуст.

MonitorBot — отдельный проект вне этого репозитория; проверки добавляются
в его конфиг руками.

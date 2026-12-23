# Деплой Loyalty на vapeserver (5.63.158.22)

Паттерн сайтов vapeserver: bare-репозиторий + post-receive + systemd + nginx
(см. `docs/architecture/EXISTING_SYSTEM_AUDIT.md` §9). Всё из этого каталога
копируется/используется на сервере; в git файлы хранятся как источник.

Статус (24.12.2026): прямой SSH работает с IP рабочей машины без VPN
(`5.16.162.167` — он в `ignoreip` fail2ban, `/etc/fail2ban/jail.d/sshd.local`).
Выходные IP VPN ловят бан/обрыв до баннера на порту 22222 — в эти сессии
рабочий путь был джамп через myserver: `ssh -J myserver vapeserver`
(конфиг в ~/.ssh/config, ключ `id_ed25519_vps`). sudo на vapeserver — под
паролем admin; рестарт `loyalty.service` разрешён NOPASSWD (sudoers).

## 0. DNS — ГОТОВО 29.11.2026

Владелец добавил A-записи (проверено через 8.8.8.8; префикс `loyalty.*`
выбран им при создании записей):

```
loyalty.прохук.рф      → 5.63.158.22   (loyalty.xn--j1ahceql.xn--p1ai)
loyalty.бункер-табак.рф → 5.63.158.22  (loyalty.xn----8sbabcv8afu6axg.xn--p1ai)
loyalty.dmbugaev.ru    → 5.63.158.22   (временный домен ProHook, 24.12.2026)
```

.env (`MOYSKLAD_WEBHOOK_URL_BASE_*`) и nginx приведены к `loyalty.*`.

### Временный домен ProHook — loyalty.dmbugaev.ru (24.12.2026)

Бонусная система ProHook переключена на личный домен `loyalty.dmbugaev.ru`:
nginx vhost `/etc/nginx/sites-available/loyalty-dmbugaev` (копия в
`deploy/nginx-loyalty-dmbugaev.conf`) ведёт на тот же апстрим
127.0.0.1:3100 — БД, аккаунты и акции общие, меняется только публичный
адрес. В МойСкладе перезаписаны loyalty-настройки кассы и вебхуки скриптом
`scripts/ms-loyalty-domain.mjs <base> --apply`; откат — тот же скрипт со
старым адресом `https://loyalty.прохук.рф`. Дескриптор
(`deploy/moysklad/descriptor.xml`) в кабинете вендора тоже переводится на
новый домен. Старые домены остаются рабочими на время перехода.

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
# (путь /usr/bin/systemctl — как в bootstrap.sh; sudo сопоставляет
# канонический путь из secure_path, /bin/systemctl не совпадёт)
echo 'admin ALL=(root) NOPASSWD: /usr/bin/systemctl restart loyalty.service' \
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
MOYSKLAD_WEBHOOK_URL_BASE_PROHOOK=https://loyalty.прохук.рф, PORT=3100
(приложение читает именно `PORT` — src/main.ts; nginx проксирует на
127.0.0.1:3100, health-check в post-receive тоже берёт `PORT`).

Голосовой OTP-канал (ADR 0024): `EXOLVE_API_KEY` (API-ключ приложения из
личного кабинета МТС Exolve), `EXOLVE_SOURCE_NUMBER` (арендованный номер
отправителя, `7XXXXXXXXXX`). Пустые значения отключают звонки — при попытке
доставки код голосом будет ошибка в `otp.lastError`. Опционально:
`EXOLVE_VOICE`, `EXOLVE_SPEED`, `EXOLVE_CALLS_PER_PHONE_PER_HOUR` (лимит
платных звонков на телефон в час, по умолчанию 5).

POSTGRES_PORT (порт docker-PG на 127.0.0.1) должен быть свободен на хосте —
на vapeserver 5432 может быть занят чужим PostgreSQL — и совпадать с портом
в DATABASE_URL. Проверка до bootstrap: `ss -ltn | grep 5432`.

## 4. Первый деплой и сиды

```bash
git remote add vapeserver vapeserver:repos/loyalty.git  # локально
git push vapeserver main                                    # хук поднимет всё
```

Сиды (один раз, идемпотентные). Скрипты читают `DATABASE_URL` из окружения
и сами `.env` НЕ загружают — сначала source:

```bash
cd /var/www/Loyalty
set -a; . ./.env; set +a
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

**Установка (один раз):** (предусловия — admin в группе docker и каталог
`/var/backups/loyalty` — уже делает `bootstrap.sh`)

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

## 9. Откат

Порядок деплоя в post-receive: build → **миграции → рестарт**. Миграции
Drizzle идут только вперёд (down-миграций нет), поэтому:

- **Код** откатывается повторным деплоем предыдущей ревизии:
  `git revert <bad> && git push vapeserver main` — хук пересоберёт и
  рестартует как обычно. Миграции при этом НЕ откатываются: схема должна
  быть обратно совместима хотя бы на одну версию кода назад (expand-only:
  новые колонки nullable/default, удаления — отдельным релизом после
  стабилизации).
- **Данные** (если миграция/релиз испортил данные) — восстановление из
  дампа по §8; потеря — с момента последнего ночного бэкапа.
- Если health-check после рестарта упал, post-receive завершится ошибкой,
  но сервис останется в crash-loop: смотреть `journalctl -u loyalty -n 50`,
  чинить и пушить фикс (или откат по пункту выше).

## 10. Мониторинг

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

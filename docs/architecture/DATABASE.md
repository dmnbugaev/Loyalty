# Модель данных Loyalty

Версия: 1.1 (2026-12-14). Источник решений: ADR 0002 (PostgreSQL), 0004
(мультиарендность), 0005 (ledger, целочисленные баллы, uuidv7), 0010 (карты),
0014 (пуш контрагентов), 0019 (роли сотрудников и самостоятельная регистрация).
Схема описана для Drizzle (`src/database/schema.ts`); миграции — SQL в `drizzle/`.

## Принципы

- PK — `uuid` c `uuidv7()` (нативная в PostgreSQL 18; в dev на PostgreSQL 16
  создаётся совместимая функция с тем же именем). Time-ordered, без
  фрагментации индексов, безопасны для внешнего API.
- Все временные поля — `timestamptz`. Перечисления — `text` + CHECK
  (расширяемость без ALTER TYPE). Имена — snake_case.
- Каждая бизнес-сущность несёт `tenant_id` (кроме платформенных
  employees-суперадминов и system_settings). Внешние ключи индексируются.
- Деньги — копейки `bigint`, баллы — `integer` (ADR 0005).
- Резервирование баллов (hold) на этапе заявки НЕ используется: заявка
  живёт минуты, баланс проверяется повторно в момент подтверждения в той
  же транзакции, что и проводка.

## ER-диаграмма (основные сущности)

```mermaid
erDiagram
    tenants ||--o{ stores : "торговые точки"
    tenants ||--o{ members : "участники"
    tenants ||--o{ employees : "сотрудники"
    tenants ||--o{ loyalty_rules : "правила"
    tenants ||--o{ promotions : "акции"
    tenants ||--o{ import_batches : "импорт"

    members ||--|| accounts : "1:1 бонусный счёт"
    members ||--o{ member_identities : "telegram/max"
    members ||--o{ member_consents : "согласия"
    members ||--o{ purchases : "покупки"

    accounts ||--o{ ledger_entries : "проводки"
    accounts ||--o{ redemption_requests : "заявки"

    stores ||--o{ ledger_entries : "где прошла"
    stores ||--o{ purchases : "где куплено"
    stores ||--o{ redemption_requests : "где списание"
    employees ||--o{ ledger_entries : "инициатор"
    employees ||--o{ redemption_requests : "создал"
    employees ||--o{ audit_logs : "действия"

    redemption_requests ||--o{ verification_challenges : "коды"
    member_registrations ||--o{ verification_challenges : "коды регистрации"
    member_identities ||--o{ verification_challenges : "куда доставлен"
    verification_challenges ||--o{ verification_attempts : "попытки"
    members ||--o| member_registrations : "карточка после подтверждения"

    promotions ||--o{ promotion_rules : "механики"
    promotions ||--o{ promotion_stores : "магазины"
    promotions ||--o{ promotion_combinations : "разрешённые партнёры (selected)"
    promotions ||--o{ promotion_applications : "срабатывания"
    ledger_entries ||--o{ promotion_applications : "применены (стекинг, ADR 0011)"

    loyalty_rules ||--o{ ledger_entries : "snapshot в проводке"
    purchases ||--o{ ledger_entries : "начисления по чеку"
    import_batches ||--o{ imported_records : "строки"
```

## Таблицы

### Ядро арендаторов и людей

| Таблица | Назначение / ключевые поля |
| --- | --- |
| `tenants` | сети: `slug` (уникальный), `name`, `status`, `settings` jsonb (курсы/лимиты по умолчанию; с этапа I — ещё ключ `rfm`: окно дней, режим auto/manual, границы сегментов) |
| `stores` | точки: `tenant_id`, `external_id` (UUID МойСклад; уникален в рамках сети), `name`, `address`, `city`, `status` (active/closed — физически не удаляем) |
| `employees` | сотрудники: `login` (уникальный), `password_hash` (argon2id), `role` (`super_admin`/`tenant_admin`/`director`/`marketer`/`smm`/`cashier`; роль `manager` удалена миграцией 0013, ADR 0019), `tenant_id` NULL только у super_admin, `status` (active/disabled). Partial unique `employees_singleton_role_active_key` — не более одного активного `tenant_admin`/`director`/`marketer`/`smm` на сеть |
| `employee_store_access` | назначенные магазины кассира (PK: employee_id+store_id); у кассира пустой список означает запрет операций РМК (ADR 0019) |
| `employee_login_history` | история входов (ip, user_agent, success) |
| `members` | участники: `tenant_id`+`phone` (уникальная пара, телефон `7XXXXXXXXXX`), ФИО (nullable — импорт/саморегистрация в боте могут не знать), `birth_date`, `status` (active/blocked), `source` (в т.ч. `miniapp_telegram` при регистрации в боте), `card_number` (номер карты покупателя: 7 цифр от 1000001, уникален в сети `members_tenant_card_number_key`, выдаётся в транзакции создания как `max+1` с ретраем на гонки — ADR 0010), `external_refs` jsonb (`{teycaUserId, msCounterpartyId}`) |
| `member_identities` | привязки мессенджеров: `tenant_id` NOT NULL (миграции 0013–0014), `provider` (telegram/max), `provider_user_id`, `verified_at`; уникально `(member_id, provider)` и `(tenant_id, provider, provider_user_id)` (`member_identities_tenant_provider_user_key`); уникальность аккаунта НЕ глобальна — один Telegram может быть участником обеих сетей |
| `identity_requests` | историческая таблица заявок на ручную привязку (`pairing_code`, `status`, `reviewed_by`): публичные эндпоинты заявок и одобрение персоналом удалены (ADR 0019), таблица сохранена только для старых записей, новые не создаются |
| `member_consents` | согласия с версией и отзывом (`granted_at`, `revoked_at`) |
| `member_registrations` | заявки кассира на регистрацию участника (ADR 0024): `tenant_id`, `store_id`, `employee_id`, `phone` (`7XXXXXXXXXX`), ФИО (nullable), `status` (`pending_verification`/`confirmed`/`cancelled`/`expired`), `member_id` (карточка, созданная при подтверждении), `expires_at` (TTL 15 мин), `cancel_reason`. Partial unique `member_registrations_active_phone_key` — одна активная заявка на `(tenant_id, phone)` |

### Учётная_core (ledger)

| Таблица | Назначение / ключевые поля |
| --- | --- |
| `accounts` | бонусные счета: 1:1 с member, `tenant_id`, `status`, `balance_points integer >= 0`. Инвариант: `balance_points = Σ points` по ledger_entries |
| `purchases` | ручные записи о покупках: `external_ref` (номер чека; уникален в рамках `(tenant_id, store_id)` — защита от повторного начисления), `amount_minor bigint` (копейки), `basket` jsonb (позиции продажи РМК — база возврата по товарам, этап H), `purchased_at`, `recorded_by` |
| `ledger_entries` | append-only проводки: `entry_type` (accrual/redemption/refund/adjustment/expire/import_opening), `points` (целое со знаком ≠ 0), `balance_before`, `balance_after` + CHECK `balance_after = balance_before + points`, `store_id`, `employee_id`, `source`, `idempotency_key` (уникальный partial), `related_entry_id` (компенсация), `reason` (для adjustment), `rule_snapshot` jsonb (версия правила на момент применения), ссылки на purchase/redemption_request |
| `redemption_requests` | заявки на списание: `account_id`, `store_id`, `employee_id`, `purchase_amount_minor`, `points_requested`, `basket` jsonb (позиции для проверки мин. цен), `min_price_cap_points` (зафиксированный потолок, ADR 0008), `status` (pending_verification/confirmed/cancelled/expired/rejected), `expires_at`, `idempotency_key`, `purchase_id` (ссылка назад на покупку продажи РМК — для возврата списанных баллов, этап H) |
| `purchase_refunds` | акты возврата по чеку (этап H): `purchase_id`, `amount_minor`, `points_reversed` (откат начисления), `points_returned` (возврат списанных), `lines` jsonb (возвращённые позиции), `reason`; из сумм строки считаются допустимые остатки возврата |
| `verification_challenges` | коды подтверждения (ADR 0024 — два скоупа): `purpose` (`redemption`/`registration`), nullable `redemption_request_id` и `registration_request_id` (CHECK-и фиксируют соответствие purpose ↔ заполненному FK), `channel` (`telegram`/`max`/`voice`), nullable `member_identity_id` (мессенджеры) и `phone` (голос; CHECK «voice ⟺ phone NOT NULL ⟺ identity NULL»), `provider_message_id` (id у провайдера, напр. Exolve `call_id`), `code_hash` (только хеш!), `attempts_used`/`max_attempts`, `expires_at`, `consumed_at`; partial unique «один активный код на скоуп» для обоих скоупов |
| `verification_attempts` | журнал попыток (ok/wrong_code/expired/no_attempts/cancelled + ip) |
| `member_period_stats` | траты месяца (ADR 0006): PK (member, период 'YYYY-MM'), `spend_minor bigint` — только денежная часть покупок; инкремент в транзакции проводки accrue |
| `point_lots` | партии баллов со сроком годности (ADR 0007): `source_entry_id` (проводка-источник; NULL только у backfill), `earned_period`, `expires_at` (конец месяца M+2), `original_points`/`remaining_points`, `status` active/expired, `expired_entry_id`. Инвариант: `balance_points = Σ remaining_points` активных партий. Partial-индексы: FIFO-выборка `(account_id, expires_at) WHERE remaining > 0 AND active` и скан sweeper'а `expires_at WHERE remaining > 0 AND active` |

### Правила и акции

| Таблица | Назначение / ключевые поля |
| --- | --- |
| `loyalty_rules` | базовые правила сети (процент начисления, лимиты списания): `rule_type`, `parameters` jsonb, `priority`, `status`, `valid_from/to`, `version` — в проводке хранится snapshot |
| `promotions` | акции: `title`, `status` (draft/scheduled/active/suspended/finished/archived), `starts_at/ends_at`, `timezone`, `priority` (меньше = выше), `combination_mode` none/all/selected (ADR 0011), `limits` jsonb (по участнику/всего), `audience` jsonb, `version` |
| `promotion_stores` | точки действия акции |
| `promotion_rules` | механики акции (`rule_type`, `parameters`) |
| `promotion_combinations` | партнёры акции в режиме `selected` (ADR 0011): `promotion_id`+`allowed_promotion_id` (PK); пара стекуется, только если обе стороны разрешают |
| `promotion_applications` | срабатывания: `promotion_id`+`promotion_version`, `ledger_entry_id` (1:N при стекинге — строка на каждую применённую акцию), `member_id` — историческая точность |
| `system_settings` | платформенные настройки (`key` PK, `value` jsonb): `promotions.max_active = 20` (изменяемо без правки кода), TTL кодов и т.п. |

### Сквозные службы

| Таблица | Назначение |
| --- | --- |
| `audit_logs` | журнал действий сотрудников/системы: actor, action, entity, details jsonb, ip, `event_key` (nullable unique для идемпотентных событий). Акции: before/after, lifecycle, применения баллов/скидок, ошибки и retry. Индекс `(entity_type, entity_id, created_at)` |
| `moysklad_products` | снапшост каталога МойСклад (ADR 0008): uniq (tenant, `external_id`), `min_price_minor` («минимальная цена» — потолок списания по позиции), `sale_price_minor`, `data_hash` (пропуск неизменённых при sync), `archived_at` (исчезнувшие не удаляются — на них ссылаются корзины) |
| `import_batches` / `imported_records` | миграция из Тейки/МойСклад: источник, dry_run, статистика; каждая строка с исходными данными, исходом и ссылкой на созданного member/проводку |
| `outbox_events` | транзакционный outbox: событие фиксируется в БД в той же транзакции, воркер доставляет (otp.send, `moysklad.discount_apply` и др.) с ретраями. `dedupe_key` nullable с частичным unique для pending/processing/failed |
| `idempotency_keys` | идемпотентность HTTP API: ключ, хеш запроса, снапшот ответа, TTL |

## Роли и контроль доступа (ADR 0019)

- `FULL_ACCESS_ROLES` = `super_admin` (все сети), `tenant_admin` и `director`
  (полный доступ строго в своей сети).
- `MARKETING_ROLES` = `marketer`, `smm`; вместе с полными образуют
  `OFFICE_ROLES`: акции (create/edit/status/clone), аналитика
  overview/sales/stats, агрегированный RFM и чтение настроек RFM, чтение
  магазинов. Доступ к покупателям, спискам RFM, журналу операций, экспортам,
  сотрудникам, правилам, импортам/интеграциям, аудиту, сверке, cutover и
  `/ops` закрыт.
- `RMK_ROLES` = `super_admin`, `tenant_admin`, `director`, `cashier`. Кассир
  дополнительно ограничен назначенными магазинами из `employee_store_access`
  (проверка в `assertStoreAccess`), точным поиском покупателя по телефону/карте
  и правом подтверждать/отменять только свои заявки на списание; `entries`,
  `summary`, ручные корректировки и создание покупателей ему запрещены.
- Создание покупателей персоналом (`POST /v1/members`) отсутствует.
- `JwtAuthGuard` на каждом запросе перечитывает `role`, `tenant_id`, `status`
  из `employees`: изменение роли или блокировка действуют немедленно.

## Ключевые транзакции

### Самостоятельная регистрация / привязка в боте (`POST /v1/integrations/bot/register`, ADR 0019)

Вызов авторизован `X-Service-Token` сети; бэкенд бота передаёт `phone` и
`contactUserId` из нативного Telegram Contact, сервер требует
`contactUserId = telegramUserId` и нормализует телефон к `7XXXXXXXXXX`.

```
Предпроверки (без блокировок):
  1. Есть member_identities (tenant_id, 'telegram', telegramUserId)?
     → 200 already_bound (memberId, cardNumber)
  2. Есть members (tenant_id, phone)?
     → если у участника уже есть другой Telegram → 409
     → иначе INSERT member_identities (tenant_id, member_id, 'telegram', …)
       → 200 linked_existing (конфликт unique ⇒ повтор разрешения)
Новый телефон — одна транзакция (гонки card_number → до 3 ретраев):
BEGIN
  1. nextCardNumber: max(card_number) + 1 по tenant_id
  2. INSERT members (tenant_id, phone, card_number, source = 'miniapp_telegram')
  3. INSERT accounts (member_id, tenant_id, balance_points = 0)
  4. INSERT member_identities (member_id, tenant_id, 'telegram', provider_user_id, verified_at = now())
  5. INSERT outbox_events ('member.sync_moysklad')   -- пуш контрагента, ADR 0014
COMMIT → 200 created (memberId, cardNumber); аудит identity.bound (system)
```

Приветственные баллы (`welcome_bonus`, ADR 0009) в этой ветке не начисляются.
Параллельные запросы по одному телефону или Telegram сериализуются уникальными
индексами `members_tenant_phone_key` и `member_identities_tenant_provider_user_key`
с повторным разрешением результата (до 4 попыток).

### Начисление (кассир, по чеку)

```
BEGIN
  1. SELECT * FROM accounts WHERE member … FOR UPDATE        -- сериализация
  2. Проверки: member/account active, employee имеет доступ к store,
     eligibility правила, лимиты
  3. INSERT INTO purchases (tenant, store, external_ref …)   -- UNIQUE
     конфликт ⇒ 409/возврат существующего результата (идемпотентно)
  4. UPSERT member_period_stats (spend += amount, после replay-проверок) -- ADR 0006
  5. Расчёт points по активным loyalty_rules/promotions; для tiered_cashback
     процент персональный (от трат месяца с учётом текущей покупки, snapshot)
  6. INSERT INTO ledger_entries (accrual, +points, before, after,
     idempotency_key, rule_snapshot) + INSERT point_lots (партия, ADR 0007)
  7. UPDATE accounts SET balance_points = after
  8. INSERT audit_logs (ledger + promotion.accrual_applied для каждой акции,
     event_key = ledger_entry:promotion)
  9. INSERT promotion_applications + outbox points.*
COMMIT
```

Выбор акций выполняется на `purchasedAt`, а не на время обработки чека.
Повреждённые legacy-правила исключаются до стекинга и аудируются как
`promotion.rule_rejected`; продажа использует валидные правила.

### Применение скидки МойСклад

```
1. Получить документ и выбрать discount_percent на doc.moment
2. Recompute-and-diff позиций (без HTTP внутри DB transaction)
3. PUT только изменённых позиций; ошибка → promotion.discount_failed
   + outbox moysklad.discount_apply, БЕЗ начисления
4. Перечитать итог и записать promotion.discount_applied (event_key)
5. Начисление на фактическую сумму обычной ledger-транзакцией
```

Outbox повторяет весь `syncSaleDoc`, поэтому частичный patch сходится без
двойной скидки. После failed возможен tenant-scoped ручной retry.

### Списание (с подтверждением кодом)

```
Этап 1 — заявка:
BEGIN
  1. INSERT redemption_requests (pending_verification, expires_at = now()+TTL)
  2. INSERT verification_challenges (code_hash, expires 3 мин, max_attempts 5)
     + деактивация предыдущих кодов заявки
  3. INSERT outbox_events ('otp.send')                       -- доставка воркером
COMMIT

Этап 2 — подтверждение (ввод кода кассиром):
BEGIN
  1. SELECT request FOR UPDATE; статус pending? не истекла?
  2. SELECT challenge FOR UPDATE; активен? attempts < max? hash совпал?
     иначе: attempts_used++, INSERT verification_attempts, COMMIT, отказ
  3. SELECT account FOR UPDATE; balance >= points_requested?   -- повторная проверка
     + повторная проверка min_price_cap_points (ADR 0008)
  4. INSERT ledger_entries (redemption, −points, before, after)
     + FIFO-расход point_lots (старейшие по expires_at, ADR 0007)
  5. UPDATE accounts, request → confirmed, challenge → consumed
  6. INSERT audit_logs
COMMIT
```

Этап 3 — отмена до привязки к покупке:
BEGIN
  1. SELECT request FOR UPDATE; pending_verification → cancelled без проводки
  2. Для confirmed проверить purchase_id IS NULL; иначе отказ, нужен возврат по чеку
  3. SELECT account FOR UPDATE; найти исходную redemption-проводку
  4. INSERT ledger_entries (adjustment, +points, related_entry_id = redemption)
     + новая активная партия point_lots по ADR 0007
  5. UPDATE accounts, request → cancelled
COMMIT

Блокировки request → account сериализуют подтверждение и отмену. Повторная или
параллельная отмена видит статус cancelled и не создаёт вторую компенсацию.

Одновременные списания двух кассиров: обе заявки могут получить коды, но
проводки сериализуются блокировкой счёта; вторая упрётся в
`balance < points_requested` и завершится безопасным отказом. Повтор POST —
idempotency_key. Истёкшие заявки/коды закрывает sweeper-задача
(`@nestjs/schedule`).

### Возврат по чеку (РМК, этап H; частичный или полный)

```
BEGIN
  1. SELECT * FROM purchases … FOR UPDATE; поиск account по member
  2. SELECT … FOR UPDATE accounts (сериализация, как в accrue)
  3. Сумма возврата: из корзины (Σ qty × цена позиции, с учётом уже
     возвращённого по каждой позиции) либо прямая; контроль «не больше
     остатка чека» по Σ purchase_refunds.amount_minor
  4. Сначала ВОЗВРАТ списанных баллов этой продажи:
     по redemption_requests.purchase_id = чек, status = confirmed →
     компенсирующая проводка adjustment +points (своя партия на 3 мес,
     ADR 0007), пропорционально сумме возврата — баланс растёт первым,
     чтобы полный возврат не упёрся в нехватку баллов
  5. Откат начисления: проводка refund −points = round(баллы × сумма
     возврата / сумма чека), не больше ещё не откаченного; партия своей
     проводки гасится первой, остаток FIFO
  6. INSERT INTO purchase_refunds (акт возврата: суммы, позиции, причина)
  7. audit_logs
COMMIT — инварианты balance = Σ ledger = Σ активных партий сохраняются
```

### Сгорание партий (sweeper, ежечасно; ADR 0007)

```
BEGIN (на каждый счёт с просроченными партиями)
  1. SELECT account FOR UPDATE
  2. SELECT point_lots WHERE active AND remaining > 0 AND expires_at <= now()
     FOR UPDATE (ORDER BY expires_at)
  3. INSERT ledger_entries (expire, −Σ remaining, reason «партии …»)
  4. UPDATE point_lots → expired, remaining = 0, expired_entry_id
COMMIT
```

Идемпотентность по состоянию: сгоревшая партия не содержит баллов,
повторный прогон не находит работы.

### Сверка (инварианты ledger и партий)

```sql
-- баланс = сумма проводок (ADR 0005)
SELECT a.id FROM accounts a
JOIN (SELECT account_id, SUM(points) s FROM ledger_entries
      GROUP BY account_id) l ON l.account_id = a.id
WHERE a.balance_points <> l.s;   -- ожидаемо пусто; джоба + отчёт

-- баланс = сумма активных партий (ADR 0007)
SELECT a.id FROM accounts a
LEFT JOIN (SELECT account_id, SUM(remaining_points) s FROM point_lots
      WHERE status = 'active' GROUP BY account_id) pl ON pl.account_id = a.id
WHERE a.balance_points <> COALESCE(pl.s, 0);
```

## Индексная стратегия

- FK-колонки — индексы везде (PostgreSQL не создаёт их сам).
- Горячие выборки: `ledger_entries (account_id, created_at DESC)`,
  `ledger_entries (tenant_id, created_at DESC)`,
  `members (tenant_id, phone) UNIQUE`,
  `members (tenant_id, card_number) UNIQUE` (номер карты, ADR 0010 — btree
  не считает NULL равными, поэтому nullable-колонка безопасна),
  `member_identities (tenant_id, provider, provider_user_id) UNIQUE` (ADR 0019 —
  один Telegram внутри сети, без глобальной блокировки между сетями),
  `employees (tenant_id, role) UNIQUE WHERE status = 'active' AND role IN
  ('tenant_admin','director','marketer','smm')` (partial unique),
  `redemption_requests (status, expires_at)`
  (sweeper), `outbox_events (status, next_attempt_at)`.
- Partial unique: `idempotency_key` (WHERE NOT NULL),
  `purchases (tenant_id, store_id, external_ref)` (WHERE NOT NULL),
  один активный `verification_challenges` на заявку (WHERE consumed_at IS NULL),
  `point_lots.source_entry_id` (WHERE NOT NULL).
- Партии баллов: partial-индексы `(account_id, expires_at)` (FIFO-выборка) и
  `expires_at` (скан sweeper'а сгорания), оба — `WHERE remaining_points > 0
  AND status = 'active'`.

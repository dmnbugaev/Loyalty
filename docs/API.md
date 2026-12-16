# Loyalty API

Версия: 1 (актуально на 2026-12-14, роли и регистрация — ADR 0019). Все эндпоинты — JSON, базовый префикс `/v1`, кроме `/health`.
Ошибки — стандартная форма Nest (`statusCode`, `message`, `error`), сообщения
клиентских ошибок на русском. Изменяющие операции принимают
`idempotencyKey` (8–128 символов): повтор запроса с тем же ключом возвращает
уже созданный результат без дублирования.

## Аутентификация

| Канал | Механизм | Кому |
| --- | --- | --- |
| Сотрудники (админка/РМК) | `Authorization: Bearer <JWT>` из `POST /v1/auth/login` | админ-панель, РМК |
| Mini App серверы | проверка подписи Telegram initData на каждом запросе | бэкенды мини-приложений |
| Боты (сервис-сервис) | `X-Service-Token` + `tenantSlug` (тот же токен, что у сайтов) | бэкенды `@prohook_app_bot` / `@bunker_app_bot` |
| Сайты (личные кабинеты) | `X-Service-Token` + `tenantSlug` (токен выдаётся в env Loyalty) | бэкенды сайтов |

`JwtAuthGuard` проверяет подпись токена и на каждом запросе читает из БД
актуальные `role`, `tenantId` и `status = 'active'` сотрудника: значения из
JWT-payload не используются для авторизации, а заблокированный или удалённый
сотрудник получает 401 сразу (ADR 0019).

## Интеграции (этап E)

### Mini App — данные участника

Mini App бэкенд проксирует запрос, передавая `initData` как есть. Loyalty
проверяет подпись токеном бота этой сети (`TELEGRAM_BOT_TOKEN_<SLUG>`) и
находит участника по привязанному Telegram (см. «Привязки» ниже).

```
POST /v1/integrations/miniapp/loyalty
  { "tenantSlug": "prohook", "initData": "..." }
→ 200
  { "status": "bound",
    "member": { "id", "phone", "firstName", "lastName", "middleName", "birthDate", "status" },
    "account": { "balancePoints", "status" },
    "progress": {                                   // этап G: статус «Лои» (ADR 0006/0007)
      "tier": { "key": "friend|insider|boss", "name": "Друг|Свой|Босс" } | null,
      "cashback": { "percent": 4, "nextStepProgress": 0.5 } | null,   // null при капе
      "expiry": [ { "earnedPeriod": "2026-11", "points": 450, "expiresAt": "2027-01-31T21:00:00Z" } ] },
    "history": [ { "id", "entryType", "points", "balanceAfter", "createdAt", "reason" } ],  // последние 20
    "pendingRedemption": { "id", "pointsRequested", "expiresAt", "storeName" } | null }
→ 200 { "status": "not_bound", "message": "…нажмите «Поделиться номером» в боте…" }  // Telegram не привязан
→ 401 неверная подпись initData; 503 бот сети не настроен
```

`pendingRedemption` показывает покупателю, что прямо сейчас запрошено
списание — защита от несанкционированных операций. Блок `progress` — для
шкалы клиентского интерфейса: только проценты и даты, **без сумм** (сколько
потратить — не сообщается, требование заказчика); `tier` — по тратам
прошлого месяца, `cashback.percent` — текущий процент, `expiry` — сгорающие
партии по месяцам.

### Mini App — обновление профиля участником

```
POST /v1/integrations/miniapp/profile
  { "tenantSlug", "initData", "firstName?", "lastName?", "middleName?", "birthDate?" }
→ 200 { "status": "updated" }
```

### Mini App — привязка Telegram (ADR 0019)

Эндпоинт `POST /v1/integrations/miniapp/identity-requests` и одобрение заявок
персоналом (`POST /v1/identity-requests/:id/approve|reject`) удалены. Привязка
и регистрация карты выполняются автоматически через нативный Telegram Contact
в боте — см. `POST /v1/integrations/bot/register` ниже.

### Сайты — баланс и история (личный кабинет)

Вызывается бэкендом сайта только для его авторизованного пользователя;
телефон сам по себе ничего не раскрывает — сервисный токен обязателен.

```
GET /v1/integrations/website/balance?tenantSlug=prohook&phone=79001112233
  X-Service-Token: <WEBSITE_API_TOKEN_PROHOOK>
→ 200 { "balancePoints", "status", "memberStatus",
        "member": { "phone", "firstName", "lastName", "middleName" },
        "progress": { …как в miniapp/loyalty… },
        "program": { "name", "earnRateRoublesToPoint", "spendRatePointsToRouble",
                     "maxPaidRatePercents", "earnWhileRedeeming" } | null,
        "updatedAt" }
→ 404 участник не найден

GET /v1/integrations/website/history?tenantSlug=prohook&phone=…&limit=20
  X-Service-Token: …
→ 200 { "items": [ { "id", "entryType", "points", "balanceAfter", "createdAt", "reason" } ] }
```

`program` — термины программы из `tenants.settings.programTerms`
(маркетинговая формулировка курсов для кабинетов сайтов; сеется
`scripts/seed-loyalty.mjs`, правится админом). Не заданы → `null`, сайты
прячут блок правил. `progress.tier.name` — уровень («Друг»/«Свой»/«Босс»).

Токены: `WEBSITE_API_TOKEN_PROHOOK`, `WEBSITE_API_TOKEN_BUNKER` в env Loyalty
и в env бэкенда сайта; ротация — перевыпуск env с обеих сторон.

### Боты — карта Лоя в чате (служебный блок, этап I)

Вызывается бэкендом Mini App-бота (`@prohook_app_bot` / `@bunker_app_bot`)
только для своих апдейтов; тот же сервисный токен, что и у сайтов.
Витрины бонусов здесь нет (решения заказчика в обоих ботах) — только
статус привязки и самостоятельная регистрация/привязка по Telegram Contact,
без которых коды подтверждения списаний не доставить.

```
POST /v1/integrations/bot/loyalty
  X-Service-Token: <WEBSITE_API_TOKEN_…>
  { "tenantSlug", "telegramUserId", "historyLimit"? }
→ 200 { "status": "bound", "member", "account", "progress", "history", "pendingRedemption" }
→ 200 { "status": "not_bound", "message" }

POST /v1/integrations/bot/register          // ADR 0019
  X-Service-Token: <WEBSITE_API_TOKEN_…>
  { "tenantSlug", "telegramUserId", "contactUserId", "username"?, "phone" }
→ 200 { "status": "created", "memberId", "cardNumber" }         // новый покупатель
→ 200 { "status": "linked_existing", "memberId", "cardNumber" } // телефон найден, добавлена привязка
→ 200 { "status": "already_bound", "memberId", "cardNumber" }   // повторный вызов
→ 400 contactUserId ≠ telegramUserId; 401 неверный токен; 404 неизвестная сеть
→ 409 к участнику уже привязан другой Telegram; 429 лимит 10 запросов/час
```

`phone` и `contactUserId` бэкенд берёт из нативного `message.contact`
Telegram (кнопка «Поделиться номером»); обязательно
`contactUserId === telegramUserId` — чужой контакт не доказывает владение
номером. Для нового телефона одной транзакцией создаются участник
(`source = miniapp_telegram`), счёт, 7-значный номер карты, привязка
`member_identities` и outbox-событие пуша контрагента в МойСклад (ADR 0014).
Уникальность привязки — `(tenant_id, provider, provider_user_id)`: один и тот
же Telegram может быть участником обеих сетей. Старый эндпоинт
`POST /v1/integrations/bot/identity-requests` удалён. Лимиты: 30 запросов/час
на пользователя для снапшота, 10/час для регистрации.

## Основные группы и роли (ADR 0019)

Роль `manager` удалена. Группы ролей (`src/auth/roles.ts`):

- **Полный доступ (`FULL_ACCESS_ROLES`)**: `super_admin` (все сети), `tenant_admin` и `director` (равный полный доступ только внутри своей сети).
- **Маркетинг (`MARKETING_ROLES`)**: `marketer` и `smm` (равные права).
- **Офис (`OFFICE_ROLES`)**: полный доступ + маркетинг.
- **РМК (`RMK_ROLES`)**: `super_admin`, `tenant_admin`, `director`, `cashier`. Кассир работает только в назначенных магазинах (`employee_store_access`); пустой список магазинов = запрет всех операций.

| Группа | Эндпоинты | Роли |
| --- | --- | --- |
| Аутентификация | `POST /v1/auth/login` (public), `GET /v1/auth/me` | — |
| Сети | `POST/GET/PATCH /v1/tenants` | super_admin (управление), полный доступ (просмотр своей) |
| Магазины | `POST/GET/PATCH /v1/stores` | полный доступ (управление); чтение — офис + cashier |
| Сотрудники | `POST/GET /v1/employees`, `PATCH …/:id/status|password|stores` | полный доступ |
| Покупатели | `GET /v1/members/search`, `GET /v1/members/:id` | РМК; кассир — только точный поиск по `phone`/`card` и сокращённый DTO карточки |
| Покупатели (правка) | `PATCH /v1/members/:id(/status)` | полный доступ. `POST /v1/members` удалён — сотрудники не создают покупателей (саморегистрация в боте, импорт, вебхуки) |
| РМК: начисления и списания | `POST /v1/ops/accruals` (+`/preview`), `POST /v1/ops/redemptions` (+`/confirm`, `/resend`, `/cancel`), `GET /v1/ops/redemptions/:id` | РМК; кассир — только собственные заявки и назначенные магазины |
| РМК: карточка и возвраты | `GET …/accounts/:memberId/purchases`, `GET …/accounts/:memberId/progress`, `POST /v1/ops/purchases/:purchaseId/refund` | РМК; кассир — только назначенные магазины. `…/entries` и `…/summary` кассиру запрещены (полный доступ) |
| Возвраты/коррекции | `POST /v1/ops/refunds`, `POST /v1/ops/adjustments` | полный доступ |
| Правила | `POST/GET/PATCH /v1/loyalty-rules` (+`/status`) | полный доступ |
| Акции | `POST/GET/PATCH /v1/promotions` (+`/status`, `/clone`), `GET /v1/promotions/slots` | офис (включая marketer/smm) |
| Аналитика | `GET /v1/admin/analytics?from&to&tenantId`, `GET /v1/admin/analytics/sales?from&to&storeId&groupBy`, `GET /v1/admin/analytics/stats` | офис (включая marketer/smm) |
| Операции (журнал) | `GET /v1/admin/operations?from&to&storeId&action&q&page`, `GET /v1/admin/operations/export` | полный доступ |
| RFM | `GET /v1/admin/rfm`, `GET /v1/admin/rfm/settings` — офис; `GET /v1/admin/rfm/members?segment`, `POST /v1/admin/rfm/settings` — полный доступ | marketer/smm видят только агрегированный отчёт и читают настройки |
| Экспорты | `GET /v1/admin/export/members`, `GET /v1/admin/export/operations` | полный доступ |
| Сверка / Cutover | `GET /v1/admin/reconciliation`, `GET /v1/cutover/readiness` | полный доступ |
| Импорты / интеграции | `/v1/moysklad/*` (кроме чтения каталога в РМК), `/v1/teyca/sync` | полный доступ |
| Аудит | `GET /v1/audit-logs?action&entityType&entityId&actorId&from&to&page&limit` (`action` — по части имени; строки включают `actor` с логином и ФИО сотрудника) | полный доступ |
| Здоровье | `GET /health` (без префикса, public) | — |

## Сценарий списания (главный)

1. `POST /v1/ops/redemptions` — кассир указывает покупателя, назначенный ему
   магазин, сумму покупки и баллы. Создаётся заявка + 6-значный код
   подтверждения уходит покупателю по каскаду (ADR 0024): Telegram → MAX →
   голосовой звонок на телефон, если мессенджеры не привязаны (outbox с
   ретраями). Ответ: `{ id, status: "pending_verification", expiresAt,
   channel, message }`.
2. Покупатель диктует 6-значный код кассиру. `POST /v1/ops/redemptions/:id/confirm
   { "code": "123456" }` (доступен только `RMK_ROLES`, кассир — только по
   своей заявке в назначенном магазине) — одна транзакция: проверка кода
   (5 попыток, TTL 180 сек), погашение кода, проводка. Успех:
   `{ status: "confirmed", balanceAfter }`. Подряд идущие попытки также
   ограничены per-IP троттлом (30/мин confirm, 10/мин resend — 429 сверх).
3. Ошибки: неверный код (409, «осталось попыток: N»), истёкший код (409),
   недостаточно баланса (409), лимит списания (422). Отдельного 422 «нет
   мессенджера» больше нет — каскад всегда доходит до звонка.
4. `GET /v1/ops/redemptions/:id` возвращает заявку с блоком
   `otp: { channel, status, sentAt, lastError }` — статус доставки кода:
   `pending` (отправляется), `sent` (доставлен), `failed` (последняя
   попытка доставки не удалась — outbox может ретраить; причина в
   `lastError`; для `voice` — включая сработавший лимит звонков на телефон).
   РМК поллит этот эндпоинт и показывает кассиру, если код не доходит.
   Канал указывает фактическую доставку: `telegram`/`max`/`voice`.
5. `POST /v1/ops/redemptions/:id/resend` — повторный код (лимит 4 на заявку,
   кулдаун 30 с). Если доставка кода в мессенджер не удавалась, resend
   переключается на звонок (каскадный фолбэк ADR 0024).
6. `POST /v1/ops/redemptions/:id/cancel` отменяет pending-заявку без проводки.
   Для confirmed, ещё не связанной с покупкой, в той же транзакции создаётся
   компенсирующая `adjustment +points` с `related_entry_id`; после привязки к
   покупке отмена отклоняется — баллы возвращаются через возврат по чеку.

## Регистрация участника через кассира (ADR 0024)

Карточку можно создать прямо на кассе: телефон подтверждается звонком с кодом,
карточка создаётся только после подтверждения. Права — `RMK_ROLES`, кассир —
в назначенном магазине и только со своими заявками.

1. `POST /v1/ops/member-registrations { "phone": "+79001112233", "storeId":
   "…", "firstName"?: "…", "lastName"?: "…", "middleName"?: "…" }` (лимит
   6/мин/IP). Создаёт заявку и вызывает голосовой звонок. Ответ 201:
   `{ id, phone, status: "pending_verification", expiresAt, otp:
   { channel: "voice", status: "pending" } }`.
   Ошибки: карточка с таким телефоном уже есть (409 — найдите по телефону),
   активная заявка на телефон уже есть (409).
2. `GET /v1/ops/member-registrations/:id` — заявка + `otp: { channel, status,
   sentAt, lastError }` для поллинга РМК (как у списаний).
3. Клиент слышит звонок от «Лоя», код проговаривается дважды. Кассир вводит:
   `POST /v1/ops/member-registrations/:id/confirm { "code": "123456" }`
   (30/мин/IP) — одна транзакция: проверка кода, создание карточки (номер
   карты, счёт, контрагент МойСклад). Успех: `{ status: "confirmed",
   memberId, cardNumber, balancePoints, replay }`. Повторный confirm после
   успеха отвечает тем же memberId c `replay: true`. Карточка получает
   приветственный бонус, если активно правило `welcome_bonus`.
4. `POST /v1/ops/member-registrations/:id/resend` (10/мин/IP, кулдаун 30 с,
   не больше 4 кодов на заявку) и `POST …/cancel { "reason"? }` — повторный
   звонок и отмена. Заявки старше 15 минут закрываются sweeper'ом (`expired`).


## Правила начисления/списания (v1)

- `accrual_percent`: `percent` 0–100, `rounding` floor|round|ceil,
  `maxPointsPerPurchase?`. Баллы = floor(сумма_в_копейках × % / 10000).
- `tiered_cashback` (этап G, ADR 0006): персональный процент «Лои» —
  `basePercent` (3), `stepMinor` (300000), `stepPercent` (1), `maxPercent?`,
  `tiers: [{ key, name, thresholdMinor }]` (Друг/Свой/Босс). Процент =
  база + 1% за каждые полные 3 000 ₽ трат месяца (с учётом текущей
  покупки); траты — только денежная часть, списанные баллы не считаются.
  Между собой `accrual_percent` и `tiered_cashback` конкурируют по
  `priority` — активен один.
- `redemption_cap`: `maxPercentOfPurchase?` (доля покупки, %),
  `maxPointsPerPurchase?`.
- `welcome_bonus` (этап H, ADR 0009): `points` — приветственные баллы,
  один раз при ручном создании покупателя с источником `admin_panel`/`manual`
  (публичное создание через `POST /v1/members` удалено в ADR 0019);
  саморегистрация в боте, импорт и вебхуки их не выдают.
- Активная акция с правилом `accrual_percent` для магазина перекрывает
  базовое правило; версия акции фиксируется в проводке.
- Соединение акций (ADR 0011): у каждой акции `combinationMode`
  `none`/`all`/`selected` (+`combinesWith` — партнёры для `selected`).
  Акции применяются по `priority` (меньше = выше, тай-брейк `createdAt`);
  каждая следующая стекуется, только если обе стороны разрешают друг друга.
  Начисления соединённых акций складываются (по каждой своё округление и
  cap), сумма не превышает 100% суммы чека; в проводке — массив
  `promotions` снапшота и строка в `promotion_applications` на каждую.
- Параметры акций строго валидируются: `accrual_percent` — integer 0–100,
  `discount_percent` — integer 1–100; опционально `targetExternalIds`
  (до 200 товаров) — процент применяется только к перечисленным позициям
  чека, без него — ко всему чеку. Даты — ISO 8601 с явным offset;
  магазины и партнёры — только своей сети. No-op PATCH не меняет версию,
  конкурентный PATCH возвращает 409.
- Период акции применяется на дату продажи (`doc.moment` для МойСклад).
  Применения видны в аудите как `promotion.accrual_applied` и
  `promotion.discount_applied`, изменения конфигурации — с `before/after`.
- Нет активного правила — начисление невозможно (422): баллы не
  начисляются «по умолчанию».


## Этап I: аналитика, журнал операций, RFM, карты

### Продажи

```
GET /v1/admin/analytics/sales?from&to&storeId&groupBy=day|week|month&tenantId
```

Выручка по покупкам, проведённым через программу (РМК и начисления из МойСклад), за вычетом возвратов. Ответ:

```json
{
  "range": { "from": "...", "to": "..." },
  "groupBy": "day",
  "storeId": null,
  "revenueNetMinor": 320000,
  "refundedMinor": 30000,
  "avgCheckMinor": 106666,
  "clientsCount": 2,
  "accrualPoints": 175,
  "redemptionPoints": 0,
  "salesCount": 3,
  "returnsCount": 1,
  "series": [
    { "bucket": "2026-11-24", "revenueMinor": 150000, "salesCount": 2, "changePercent": null },
    { "bucket": "2026-11-25", "revenueMinor": 200000, "salesCount": 1, "changePercent": 33.3 }
  ]
}
```

Возвраты приписываются к магазину чека (`purchase_refunds → purchases.store_id`), поэтому фильтр `storeId` честно режет обе стороны. `changePercent` — изменение к предыдущему ведёрку серии.

### Статистика

```
GET /v1/admin/analytics/stats?tenantId
```

Сводка базы: `{ membersTotal, boundIdentities (привязки Telegram/MAX — аналог «установленных карт»), activeMembers, blockedMembers, bySource[] (источники регистрации — аналог охвата устройств), byTenant[] (разбивка по сетям, только для super_admin) }`.

### Журнал «Операции»

```
GET /v1/admin/operations?from&to&storeId&action&q&page&limit&tenantId
GET /v1/admin/operations/export?…   → XLSX
```

Лента событий лояльности: проводки Ledger (начисление/списание/возврат/корректировка/сгорание/перенос) плюс «Создание клиента», с суммой чека (`purchase_id → purchases.amount_minor`), каналом и магазином. `q` ищет по телефону (фрагмент), № карты и UUID покупателя. `action` — один из `accrual|redemption|refund|adjustment|expire|import_opening|member_created`. Экспорт — тот же набор фильтров, до 100 000 строк.

### RFM-анализ

```
GET /v1/admin/rfm?tenantId&days&mode        → отчёт по сегментам
GET /v1/admin/rfm/members?segment&page      → участники сегмента
GET /v1/admin/rfm/settings?tenantId         → сохранённые настройки
POST /v1/admin/rfm/settings?tenantId        ← { days, mode, thresholds? }
```

Окно по умолчанию 360 дней (30..1095). Режим `auto` — ранговое скоринговое: каждое измерение R/F/M ранжируется по различающимся значениям, верхняя треть получает 3, средняя 2, нижняя 1. Режим `manual` — явные границы `thresholds` (`recencyLow/High` в днях, `frequencyLow/High` в покупках, `monetaryLow/High` в копейках; в API копейки, в интерфейсе — рубли). Коды 111–333 переводятся таблицей в 10 сегментов Тейки: Чемпионы, Активные, Лояльные, Перспективные, Первые покупки, Новые / Нельзя терять, Разовые, В спячке, Потерянные. Покупатели, зарегистрированные в окне без покупок, попадают в «Новые». Настройки хранятся в `tenants.settings.rfm`.

### Карты покупателя (ADR 0010)

`members.cardNumber` — 7-значный номер, уникальный в сети. Поиск: `GET /v1/members/search?card=1000001`; операции принимают номер вместо memberId/phone:

```json
POST /v1/ops/accruals
{ "cardNumber": 1000001, "storeId": "…", "amountMinor": 150000 }
```

Для super_admin разрешение по номеру недоступно (номера сетей совпадают) — только `memberId`. QR карты кодирует UUID покупателя: сканер РМК распознаёт его из ссылки/текста, ЛК печатает карту («Показать QR», «Печать карты»).

## Этап H: РМК, возвраты по чеку, экспорт

### Корзина при начислении (для возвратов по товарам)

`POST /v1/ops/accruals` принимает необязательные `basket` (те же позиции,
что при списании) и `redemptionRequestId` — подтверждённое списание этой же
продажи: покупка связывается с заявкой (`redemption_requests.purchase_id`),
чтобы возврат вернул покупателю списанные баллы. Продажа «на сумму» без
номера чека получает сгенерированный `externalRef` (`РМК-…`), чтобы покупка
существовала и была доступна для возврата.

Для retry РМК сохраняет один `externalRef` и один `idempotencyKey` на всю
логическую продажу. Проверка idempotency выполняется в транзакции под блокировкой
счёта: повтор или параллельный запрос возвращает исходный результат и не создаёт
вторую покупку, проводку или изменение статистики. Ключ привязан к счёту; попытка
использовать его для другого покупателя отклоняется с 409.

### Покупки покупателя (выбор чека в РМК «Возврат»)

```
GET /v1/ops/accounts/:memberId/purchases?page=&limit=
→ 200 { "items": [ { "id", "purchasedAt", "storeName", "storeCity",
       "externalRef", "amountMinor", "accruedPoints", "spentPoints",
       "refundedAmountMinor", "refundedPoints", "returnedPoints",
       "refundablePoints", "refundableAmountMinor",
       "basket": [ { "productId", "qty", "unitPriceMinor" } ] | null,
       "returnedQty": { "<productId>": <qty> } } ], "total", "page", "limit" }
```

### Возврат по чеку (частичный или полный)

```
POST /v1/ops/purchases/:purchaseId/refund
  { "amountMinor": 50000 }                     // возврат на сумму
  | { "lines": [ { "productId", "qty" } ] }    // возврат по товарам (сумма из корзины)
  + "reason" (5..500 символов)
→ 201 { "refund": { "id", "amountMinor", "pointsReversed", "pointsReturned",
                    "lines", "createdAt" },
        "entries": [ …проводки… ] }
```

Роли: `RMK_ROLES` (cashier/tenant_admin/director/super_admin); кассир — только
покупки назначенного магазина. Семантика: пропорциональный
откат начисления (`баллы × сумма возврата / сумма чека`, не больше ещё не
возвращённого), возврат списанных в этой продаже баллов (партия на 3 мес),
компенсирующие проводки — ничего не удаляется (ADR 0005), инварианты
`баланс = Σ проводок = Σ партий` сохраняются. Превышение остатка чека или
количества по позиции → 409; «сумма + позиции» или «ни то ни другое» → 422.
Каждый акт возврата фиксируется в `purchase_refunds`. Старый
`POST /v1/ops/refunds` (полный возврат проводки) остаётся для совместимости.

### Сводка для карточки покупателя

```
GET /v1/ops/accounts/:memberId/summary
→ 200 { "purchasesCount", "totalSpendMinor", "avgCheckMinor", "lastPurchaseAt", "entriesCount" }
```

### Экспорт «Экспорт данных» (XLSX)

```
GET /v1/admin/export/members                       // вся база покупателей с балансами
GET /v1/admin/export/operations?memberId&from&to   // журнал операций (XLSX)
→ 200 application/vnd…spreadsheetml.sheet, Content-Disposition: attachment
```

Роли: полный доступ (`super_admin`, `tenant_admin`, `director`); суперадмин
указывает `tenantId`. Лимит выгрузки операций — 100 000 строк.

### Каталог МойСклад: группы товаров

```
GET /v1/moysklad/products/groups          → { "groups": [ "Жижа", … ] }
GET  /v1/moysklad/products?group=&search= // фильтр по группе (панель «Группы» РМК)
```

Группа синхронизируется из `productFolder` (expand=productFolder).

## Этап G: статус «Лои», срок годности, МойСклад

### Прогресс для персонала (с суммами)

```
GET /v1/ops/accounts/:memberId/progress
→ 200 { "tier": { "key", "name" } | null,          // по тратам прошлого месяца
       "cashback": { "percent", "nextStepProgress" } | null,
       "expiry": [ { "earnedPeriod", "points", "expiresAt" } ],  // сгорающие партии
       "monthSpendMinor", "previousMonthSpendMinor" }
```

### Корзина при списании (минимальные цены, ADR 0008)

`POST /v1/ops/redemptions` принимает необязательный `basket`:
`[ { "productId": <moysklad_products.id>, "qty", "unitPriceMinor" } ]`.
Сервер считает потолок `Σ max(0, цена − мин.цена) × шт / 100` **в баллах**,
фиксирует его в заявке (`minPriceCapPoints`) и перепроверяет при
подтверждении. Превышение → 422 `Redemption limit violated: below_min_price`
(цена позиции не может уйти ниже минимальной цены МойСклад — проблема
Тейки исключена). Товар не из каталога → 404.

### Каталог МойСклад

```
POST /v1/moysklad/products/sync   { "tenantId?", "dryRun"?: true }
→ 201 { "created", "updated", "unchanged", "archived", "dryRun" }   // dryRun по умолчанию
GET  /v1/moysklad/products?search=&limit=      // для корзины в кассовой панели
```

Ночной sync — каждый день в 03:00; исчезнувшие товары архивируются.

### Вебхуки МойСклад (ADR 0008)

```
POST /v1/webhooks/moysklad/:secret      // MOYSKLAD_WEBHOOK_SECRET_<SLUG>
  [ { "meta": { "type": "counterparty|product|demand|retaildemand", "href": "…" },
      "action": "CREATE|UPDATE|DELETE" } ]
→ 200 { "received", "processed", "skipped", "errors", "details": [] }
```

Контрагент в бонусной программе → участник создаётся автоматически;
продажа с контрагентом-участником → начисление кешбэка (идемпотентно по
id документа); товар → обновление снапшоста каталога. Списания бонусов
через МойСклад автоматически НЕ проводятся — только кодом покупателя.
Токен API: `MOYSKLAD_TOKEN_<SLUG>` (обязателен для работы интеграции).

### Опрос МойСклад без вебхуков (ADR 0012)

Основной механизм приёма — poller: раз в `MOYSKLAD_POLL_INTERVAL_MS`
(дефолт 5 мин, включён в production, `MOYSKLAD_POLL_ENABLED` — явный
оверрайд) каждая активная сеть забирает контрагентов и продажи,
изменённые с прошлого прохода (`updatedFrom`), и прогоняет их через ту
же логику синхронизации с той же идемпотентностью
(`moysklad:<entity>:<docId>`). Ручной прогон:

```
POST /v1/moysklad/poll
→ 201 { "ranAt", "tenants": [ { "slug", "counterparties": {…}, "sales": {…}, "cursor" } ] }
```

Для `super_admin` прогон охватывает все активные сети; для `tenant_admin`
и `director` — только их сеть. Прогон идемпотентен, вызывать можно в любой
момент (например, для ручного догоняния после простоя).

### Доставка скидок и восстановление (ADR 0018)

При активной `discount_percent` скидка применяется до начисления. Ошибка
изменения позиции, получения свежей суммы или записи аудита создаёт durable
outbox `moysklad.discount_apply`; начисление по исходной сумме запрещено.
Повторы используют recompute-and-diff и прежний ledger idempotency key.

```
GET /v1/moysklad/discount-deliveries?status=pending|processing|failed&tenantId=
→ 200 { "items": [ { "id", "payload", "status", "attempts", "nextAttemptAt",
                     "lastError", "createdAt", "sentAt" } ] }

POST /v1/moysklad/discount-deliveries/:id/retry
→ 200 { "id", "status": "pending" }
```

Супер-админ/tenant_admin с изоляцией сети. Retry разрешён для pending/failed
(409 при processing), сбрасывает attempts/nextAttemptAt, записывает действие
сотрудника в аудит и немедленно запускает outbox. Ошибки и успешное применение
остаются в истории акции после завершения доставки.

### Пуш участников → контрагенты МойСклад (ADR 0014)

Обратное направление: участник, созданный в Лое (админка, синк Тейки),
автоматически регистрируется контрагентом в аккаунте сети — через
transactional outbox (событие `member.sync_moysklad` пишется в транзакции
создания, доставляется с ретраями, обычно ≤ 3–5 с). Поиск по телефону:
существующий контрагент связывается (`msCounterpartyId` в `externalRefs`)
и получает флаг бонусной программы, отсутствующий создаётся. Балансы в
МойСклад пишет отдельный пуш (ADR 0026, ниже) — Лоя остаётся источником правды.

Для существующей базы — backfill (prerequisite переключения с Тейки,
ADR 0013):

```
POST /v1/moysklad/counterparties/link
  { "tenantId?", "dryRun"?: true, "limit"?: 2000 }
→ 201 { "slug", "dryRun", "membersWithoutLink", "linked", "created",
        "createLimitReached", "remainingWithoutLink", "errors", "errorSamples" }
```

Фаза 1 — связывание с контрагентами аккаунта по нормализованным цифрам
телефона; фаза 2 — создание недостающих (лимит на прогон, докатывается
повторными запусками; идемпотентно — связь пишется только при отсутствии).

### Пуш балансов → МойСклад (ADR 0026)

Чтобы касса МойСклад показывала кассиру баланс покупателя («списываем,
копим?»), Лоя раз в 5 минут пишет балансы связанных участников в
`counterparty.bonusPoints` (bulk PUT чанками по 500). Дельта — участники,
чей счёт двигался с прошлого прохода; первый проход — все связанные с
балансом > 0. Идемпотентно (значение — текущий баланс). Включается явным
allowlist'ом `MOYSKLAD_BALANCE_PUSH_TENANTS` (пусто = выключено); у сети
должна быть активная бонусная программа **без автоначислений**
(`earnRateRoublesToPoint = 0`, `maxPaidRatePercents = 0` — списания только
через РМК Лои), иначе витрина осциллирует между пушами.

```
POST /v1/moysklad/balances/push
→ 200 { "ranAt", "tenants": [ { "slug", "mode": "initial|delta",
         "pushed", "batches", "mark", "skippedReason"? } ] }

GET /v1/moysklad/balances/push
→ 200 { "enabled", "tenants": [...], "lastReport", "running" }
```

`super_admin` — все сети из allowlist; `tenant_admin`/`director` и прочие
полнодоступные роли — только своя сеть (вне allowlist — пустой прогон).
Кассир — 403.

После устранения причины HTTP 412 можно безопасно повторить окончательно
failed доставки `member.sync_moysklad` (OTP и скидки не затрагиваются):

```
POST /v1/moysklad/member-sync/retry
  { "tenantId?", "dryRun"?: true }
→ 200 { "eventType", "tenantId", "dryRun", "matched", "retried", "items": [...] }
```

Роли: `FULL_ACCESS_ROLES`; `tenant_admin` и `director` ограничены своей
сетью. Dry-run по умолчанию, apply сбрасывает failed в pending с нулевыми попытками.

### Синк складов МойСклад (ADR 0014)

Маппинг складов аккаунта в `stores` по `external_id` — без него чеки по
незамапленному складу пропускаются («store not mapped»):

```
POST /v1/moysklad/stores/sync   { "tenantId?", "dryRun"?: true }
→ 201 { "slug", "dryRun", "total", "skippedArchived", "matched", "created", "samples" }
```

Существующие записи не трогаются; для новых складов address/city — «—»,
заполняется вручную при необходимости.

### Зеркало Тейки → Лоя (ADR 0013)

До переключения Тейка остаётся системой-источником для ПроХука: синхронизатор
каждые 12 часов (и по ручному запуску) обходит `/v1/{token}/passes` API Тейки,
регистрирует новые карты как участников (ФИО, телефон, дата рождения) и
держит балансы Лои в шаге с Тейкой через идемпотентные коррекции ledger
(`teyca:<userId>:<было>-<стало>`). Запись в Тейку не выполняется никогда.

```
POST /v1/teyca/sync   { "maxPasses"?: 200 }   // ручной прогон (можно ограниченный)
→ 200 { "ranAt", "durationMs", "passes", "sourceSize", "complete", "duplicateCards",
        "membersCreated", "openingGiven", "adjusted", "reconciled", "staleCardsRemoved",
        "unchanged", "skippedPhone", "errors", "errorSamples": [] }
→ 409 прогон уже выполняется
```

Супер-админ/tenant_admin. День переключения: последний полный прогон →
`TEYCA_SYNC_ENABLED=false` → Лоя — система-источник (план в ADR 0013).
Отчёт каждого прохода сохраняется в `system_settings`
(`teyca:lastSyncReport`) — его читает readiness ниже.

### Готовность к переключению (cutover readiness, ADR 0013)

```
GET /v1/cutover/readiness?tenantId=<uuid>   // своя сеть; super_admin без tenantId — все активные
→ 200 { "generatedAt", "tenants": [ {
        "tenantId", "slug", "ready", "blockers": [ ... ],
        "members":    { "total", "withMsCounterparty", "withoutMsCounterparty", "withoutSamples": [],
                        "duplicateMsCounterparty": 0, "failedMoyskladSync": 0 },
        "stores":     { "moyskladTotal", "skippedArchived", "mapped", "unmapped": [ { "id", "name" } ] },
        "mirror":     { "configured", "enabled", "lastSyncReport": { ... } | null,
                        "duplicateTeycaCards": 0,
                        "drift": { "checked", "mismatchCount", "mirrorSum", "balanceSum" } },
        "ledger":     { "accountsChecked", "mismatchCount", "lotsMismatchCount" } } ] }
```

Агрегирует пред-flight проверки дня X (читает БД и МойСклад, ничего не
меняет): участники без `msCounterpartyId` (их продажи poller пропустит),
склады МойСклад без маппинга в `stores`, полноту, свежесть (не старше 24 ч)
и дрейф зеркала Тейки (пока `TEYCA_SYNC_ENABLED` включён), failed outbox-события связи контрагентов
и reconciliation ledger. `ready=true` — все блокеры закрыты; после cutover
дрейф от замороженного зеркала не считается блокером. Runbook перехода —
`docs/operations/CUTOVER-2026-12.md`.

### Управление подписками вебхуков (админ)

```
POST   /v1/moysklad/webhooks   { "tenantId?", "baseUrl": "https://loyalty.example" }
→ 201 { "registered": 6, "skipped": 0, "webhooks": [...] }   // идемпотентно
GET    /v1/moysklad/webhooks   → { "items": [ { "id", "url", "entityType", "action" } ] }
DELETE /v1/moysklad/webhooks/:id  { "tenantId?" } → { "removed": id }
```

Регистрирует шесть подписок (counterparty/product × CREATE/UPDATE,
demand/retaildemand × CREATE) на `/v1/webhooks/moysklad/<secret>` под
заданным `baseUrl` (или env `MOYSKLAD_WEBHOOK_URL_BASE`). Доступно на
странице админки «Интеграции»; там же видно чужие подписки аккаунта —
например, вебхуки Тейки на аккаунте ProHook, которые стоит удалить при
переходе на «Лою».

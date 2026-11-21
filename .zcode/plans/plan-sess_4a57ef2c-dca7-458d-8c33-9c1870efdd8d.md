# Этап G: тиры «Лои», персональный кешбэк, срок годности баллов, интеграция МойСклад

## Контекст

Заказчица описала финальную механику программы лояльности (название «Ло́я / Loya»):

1. **Тиры** Друг / Свой / Босс с ежемесячным циклом: тир показывается по тратам **прошлого** месяца (ноябрь 20к → декабрь «Босс»; декабрь 10к → январь «Свой»; 0 → «Друг»).
2. **Персональный кешбэк**: 3% база + 1% за каждые полные 3 000 ₽ трат текущего месяца.
3. **Срок годности баллов — 3 месяца.**
4. **Шкала прогресса** в мини-аппе: красиво, но **без сумм** («сколько нужно потратить» не показываем — только проценты).
5. **МойСклад**: регистрация контрагента → участник попадает в Loya автоматически (как было с Тейкой); кассиры работают через МойСклад; **минимальные цены** из МойСклад должны ограничивать списание (Тейка пробивала ниже мин. цены — за это заплатили).
6. Реферальная программа — **в будущем**, сейчас не делаем (в архитектуре не блокирует).
7. Название «Лоя / Loya» — зафиксировать в брендинге и GLOSSARY.

Сейчас в системе этого нет: tier — только термин в GLOSSARY; `entryType 'expire'` зарезервирован в CHECK, но не создаётся; помесячной агрегации трат нет; МойСклад — только ручной pull контрагентов (`src/imports/moysklad.client.ts`), без товаров/цен/вебхуков, токен `MOYSKLAD_TOKEN_<SLUG>` в `.env` не заведён.

## Принятые допущения (вопросы остались без ответов — дефолты, поменять легко)

| # | Допущение | Альтернатива |
|---|---|---|
| 1 | «Свой» от 10 000 ₽/мес, «Босс» от 20 000 ₽/мес (последнее явное подтверждение заказчицы: «11к → пишем Свой») | 12 000 ₽ (её первая фраза) |
| 2 | Процент на момент покупки считается **с учётом** текущей покупки (покупка на 3 000 ₽ сразу под 4%) | «до покупки» |
| 3 | Срок годности — календарный: баллы месяца M действуют **до конца M+2** (ноябрьские сгорают 1 февраля) | M+3 / ровно 90 дней |
| 4 | Траты месяца и кешбэк считаются от суммы, **оплаченной деньгами** (чек минус списанные баллы) — баллы не генерируют баллы | от полного чека |
| 5 | Кап процента — настраиваемый в правиле, по умолчанию без капа | задать, напр. 10% |
| 6 | Тир — производная от трат прошлого месяца, **вычисляется на лету** (джоба не нужна, нет рассинхрона) | материализованная таблица тиров |
| 7 | **Списания остаются через OpsPage с кодом подтверждения клиента**. Автоматическое списание из МойСклад без кода убирает защиту от недобросовестного кассира (заказчица уже платила за дыры Тейки) — вынести на обсуждение с ней отдельно | списания вебхуком без кода |

Пороги/шаг — не хардкод, а параметры правила на сеть.

## Этапы (каждый — отдельный коммит)

### G1. Схема БД + миграция (скил `supabase-postgres-best-practices`, схема до кода)

`src/database/schema.ts` + `npm run db:generate`:

- **`member_period_stats`** — PK (memberId, period `'YYYY-MM'`), tenantId, `spendMinor bigint`, purchasesCount, updatedAt. Траты по месяцам, инкремент в транзакции проводки.
- **`point_lots`** (партии баллов) — id uuidv7, tenantId, accountId, `sourceEntryId` FK→ledger_entries **nullable** (null = backfill), `earnedPeriod`, `expiresAt`, originalPoints (>0), remainingPoints (>=0, CHECK), status active/expired, expiredEntryId. Индекс `(accountId, expiresAt)` WHERE remaining > 0 — FIFO-выборка.
- **`moysklad_products`** — tenantId + externalId (uniq per tenant), name, article, `minPriceMinor bigint nullable`, salePriceMinor, dataHash, updatedAt, archivedAt.
- **`redemption_requests`** + колонка `basket` jsonb (позиции [{productId, qty, unitPriceMinor}]).
- Инвариант `accounts.balancePoints = Σ remaining активных point_lots` поддерживаем транзакционно + сверкой в `reconciliation`.

### G2. Персональный кешбэк + статистика месяца

- `src/ledger/rules-engine.ts`: новый `TieredCashbackParams` (`ruleType: "tiered_cashback"`, basePercent=3, stepMinor=300 000, stepPercent=1, maxPercent?, rounding?, tiers: [{key: friend/insider/boss, name, thresholdMinor}]) и чистые функции `computeCashbackPercent(spendMinor, params)` = base + floor(spend/step), `tierFromSpend(spendMinor, tiers)`. Только integer/bigint математика (ADR 0005). Unit-тесты в `rules-engine.spec.ts`.
- `loyalty-rules.dto.ts` + `loyalty-rules.service.ts`: новый тип правила с валидацией, версионирование как у существующих.
- `LedgerService.accrue` (`src/ledger/ledger.service.ts:102`): ветка tiered_cashback — в транзакции проводки upsert `member_period_stats` (spendMinor += amountMinor), процент от накопленной суммы **включая текущую покупку**, баллы через `computeAccrualPoints` с персональным процентом; в `ruleSnapshot` дополнительно `{cashbackPercent, spendSoFarMinor, tier}`. Promotion-оверрайд поверх базового правила остаётся как есть. Тир на лету: `tierFromSpend(траты прошлого месяца)`.
- E2E (`test/ledger.e2e-spec.ts`): рост процента по шагам 3к/6к/12к, инкремент статистики, replay-идемпотентность.
- `admin/src/pages/RulesPage.vue`: форма редактирования tiered_cashback (база, шаг, пороги тиров, кап).

### G3. Срок годности: FIFO-партии + sweeper сгорания + backfill

- Lots-логика в модуле ledger (создание лота при accrual/import_opening/adjustment(+), FIFO-расход при redemption/adjustment(−), уменьшение лота по `sourceEntryId` при refund — всё в тех же транзакциях `insertEntry`).
- `ExpirySweeper` (@nestjs/schedule, @Cron ежечасно, по образцу `src/ledger/sweeper.service.ts`): истёкшие лоты с remaining>0 → expire-проводка (`points = -Σ остатков`, idempotencyKey `expire:<period>:<accountId>` — защита от двойного сгорания), лок аккаунта, лоты → expired.
- Backfill-скрипт/джоба: текущие баллы мигрируемого участника → лот (earnedPeriod = текущий месяц, expiresAt = конец M+2, sourceEntryId = null) + запись в audit_logs.
- `reconciliation`: сверка баланса с суммой лотов.
- E2E: сгорание в конце месяца, идемпотентность sweeper, refund после сгорания, FIFO-порядок, CHECK-инварианты.

### G4. МойСклад: каталог товаров + минимальные цены

- `MoySkladClient` (`src/imports/moysklad.client.ts`): метод продуктов (`entity/product`, пагинация как у counterparties): id, name, article, minPrice, salePrices.
- `MoyskladCatalogService`: периодический sync + ручной `POST /v1/moysklad/products/sync` (админ), сравнение dataHash, аудит. Токен `MOYSKLAD_TOKEN_<SLUG>` завести в `.env` (сейчас отсутствует — **блокер, нужен от заказчицы**, у Бункера точно есть, у ProHook уточнить).
- Списание: `checkRedemptionLimits` (`rules-engine.ts`) + новый violation `below_min_price`: если передан basket → max допустимого списания = Σ max(0, unitPrice − minPrice)·qty по позициям. Проверка в create и complete (как существующие капы).
- `admin/src/pages/OpsPage.vue`: опциональный ввод позиций корзины (товар из каталога + qty + цена), показ «максимум к списанию с учётом мин. цен».

### G5. Вебхуки МойСклад (регистрации + продажи → начисления)

- `POST /v1/webhooks/moysklad/:secret` (@Public, секрет per tenant в env, rate limit). Уведомление МойСклад содержит только id/тип — данные дотягиваем GET-ом:
  - `counterparty.create/update` → если bonusProgram включён → создать участника (переиспользовать строчную логику `ImportService`/маппинг `moysklad.client.ts`);
  - `product.update` → точечное обновление каталога;
  - продажа (`demand`/`retaildemand`) create → допул документа; если контрагент — наш участник: `accrue` с `externalRef` = id документа (существующая идемпотентность uniq tenant+store+externalRef защищает от дублей) и `amountMinor` = сумма − списанные бонусы.
- Регистрация вебхуков через API МойСклад — админ-действие «включить» (кнопка на странице интеграций).
- **Списание бонусов из МойСклад автоматически НЕ проводим** (допущение 7) — покупатель подтверждает кодом, как сейчас. Если заказчица подтвердит обратное — отдельный подэтап с флагом риска.
- `admin/src/pages`: раздел «Интеграции» — статус sync, лог вебхуков (из audit_logs), ручные запуски.

### G6. Клиентский прогресс, брендинг, документация

- `miniapp-loyalty.controller.ts` + `website-loyalty.controller.ts`: блок `progress` = `{tier: {key, name}, cashback: {percent, nextStepProgress 0..1}, expiry: {pointsByMonth}}` — **без абсолютных сумм** (требование заказчицы); админский `GET /v1/members/:id` — полные данные (тир, траты месяца, процент, лоты).
- `admin/src/components/AppLayout.vue` — заголовок «Лоя / Loya»; MemberCardPage — тир и шкала трат.
- Документация: ADR 0006 (tier + tiered cashback, ежемесячный цикл), ADR 0007 (срок годности: партии, FIFO, expire-проводки), ADR 0008 (интеграция МойСклад: вебхуки, каталог, мин. цены); GLOSSARY: Program Name «Лоя/Loya», Friend/Insider/Boss, Point Lot, Monthly Spend, Minimum Price; `docs/API.md` — новые поля и вебхук; `docs/architecture/DATABASE.md` — новые таблицы и транзакции.

## Открытые вопросы заказчице (не блокируют G1–G3)

1. Пороги: подтвердить 10к/20к и шаг 3к (или 12к?).
2. Кап процента кешбэка (предложение: без капа либо 10%).
3. Списания через МойСклад без кода подтверждения — допустима ли потеря OTP-защиты.
4. API-токены МойСклад для обеих сетей (для ProHook — там Тейка).

## Верификация

- `npm run db:migrate` (база `loyalty_test` на PG16:5433), `npx tsc --noEmit`, `npm run lint`, `npm test`, `npm run test:e2e` — все зелёные.
- Ручной сценарий в dev-окружении: участник с покупками 3к → 4%, 10к → тир «Свой», 20к → «Босс»; смена месяца (SQL-сдвиг period_stats) → тир пересчитался; сгорание партии (сдвиг expiresAt) → expire-проводка и баланс снизился ровно на остаток; списание с корзиной ниже мин. цены → 422 `below_min_price`.
- Вебхук: локальный POST эмуляции уведомления МойСклад → создался участник, продажа дала начисление без дублей.
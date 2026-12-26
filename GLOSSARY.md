# Loyalty

Программа лояльности «Ло́я / Loya» (сети ProHook и Бункер): начисление и списание баллов, уровни участников, вознаграждения. Глоссарий фиксирует канонические термины домена — английское имя используется в коде, русское — в обсуждении.

## Language

### Программа

**Program Name** (название программы):
«Ло́я / Loya» — клиентское имя программы лояльности в обеих сетях.
_Avoid_: Loyalty (в клиентских поверхностях), «Бонусы»

### Сети и люди

**Tenant** (торговая сеть):
Розничная сеть, участвующая в программе лояльности независимо от других сетей (ProHook, Бункер).
_Avoid_: company, brand, network, client

**Store** (торговая точка):
Физический магазин сети, где операции с покупателями выполняют сотрудники.
_Avoid_: shop, outlet, branch

**Employee** (сотрудник):
Работник сети с учётной записью, ролью (`super_admin`, `tenant_admin`, `director`, `marketer`, `smm`, `cashier`; роль `manager` удалена, ADR 0019) и доступом к определённым магазинам.
_Avoid_: staff, worker, user

**Director** (директор):
Роль сотрудника (`director`) с равным `Tenant Admin` полным доступом строго внутри своей сети: магазины, сотрудники, покупатели, правила, акции, аналитика, RFM, журнал операций и РМК (ADR 0019).
_Avoid_: manager, tenant manager

**Marketer** (маркетолог):
Роль сотрудника (`marketer`) с равными `SMM Specialist` маркетинговыми правами: полное управление акциями, аналитика overview/sales/stats, агрегированный RFM-отчёт, чтение настроек RFM и магазинов; без доступа к покупателям, спискам участников RFM, журналу операций, экспортам и РМК (ADR 0019).
_Avoid_: marketing manager

**SMM Specialist** (SMM-специалист):
Роль сотрудника (`smm`) с теми же маркетинговыми правами, что и `Marketer` (ADR 0019).
_Avoid_: social media manager, marketer (как синоним роли)

**Member** (участник):
Клиент, участвующий в программе лояльности конкретной сети и имеющий баланс Points.
_Avoid_: user, customer, client

**Self-service Member Registration** (самостоятельная регистрация участника):
Создание новой карты или привязка существующего участника по инициативе покупателя в Telegram-боте через нативный контакт (`POST /v1/integrations/bot/register`): бот передаёт собственный контакт пользователя (`contactUserId = telegramUserId`), а Loyalty атомарно создаёт Member (`source = miniapp_telegram`), Account, номер карты, привязку мессенджера и событие пуша контрагента; одобрение кассиром или администратором не требуется, создание покупателей сотрудниками отсутствует (ADR 0019).
_Avoid_: staff member creation, identity request approval

**Tier** (уровень):
Статус Member, определяющий условия начисления и доступные Reward. В «Лое» — Friend / Insider / Boss, присваивается по Monthly Spend предыдущего календарного месяца.
_Avoid_: level, rank, status

**Anonymization** (анонимизация):
«Удаление клиента» в админке (`DELETE /v1/members/:id`, ADR 0025): в одной транзакции стираются личные данные Member — телефон, ФИО, дата рождения, привязки мессенджеров, OTP-челленджи, заявки кассирской регистрации, teyca-refs; Member и Account остаются в учёте заблокированными (`anonymized_at`), Ledger не трогается. Балансовые операции по анонимизированному отклоняются; обнуление баланса делается до анонимизации.
_Avoid_: delete (для участника), hard delete, GDPR erase

**Friend** (Друг):
Базовый Tier: 0 ₽ Monthly Spend, стартовый Cashback Percent без надбавок.
_Avoid_: basic, default

**Insider** (Свой):
Tier за Monthly Spend от 10 000 ₽/мес (порог правила, не код).
_Avoid_: regular, member-tier

**Boss** (Босс):
Верхний Tier за Monthly Spend от 20 000 ₽/мес.
_Avoid_: vip, gold

### Учёт баллов

**Account** (бонусный счёт):
Счёт Points конкретного Member в программе конкретного Tenant; балансы разных сетей раздельны.
_Avoid_: wallet, card

**Points** (баллы):
Единица ценности, которую Member получает за действия в программе и тратит на Reward.
_Avoid_: bonuses, balls

**Balance** (баланс):
Текущая сумма доступных Points у конкретного Member.
_Avoid_: score, total

**Ledger** (журнал операций):
Неизменяемый хронологический журнал всех изменений балансов Accountов.
_Avoid_: history, log, transactions

**Ledger Entry** (проводка):
Одна запись изменения баланса в Ledger; содержит баланс до и после.
_Avoid_: transaction, operation

**Accrual** (начисление):
Событие увеличения Balance Member по правилам программы.
_Avoid_: earning, top-up, bonus

**Welcome Bonus** (приветственные бонусы):
Баллы, выдаваемые один раз при ручном создании Member (правило `welcome_bonus`, ADR 0009); импорт и вебхуки МойСклад их не выдают.
_Avoid_: sign-up bonus, registration gift

**Cashback Percent** (процент кешбэка):
Персональный процент начисления «Лои»: база 3% + 1% за каждые полные 3 000 ₽ Monthly Spend текущего месяца (параметры правила `tiered_cashback`).
_Avoid_: rate, bonus percent

**Monthly Spend** (траты месяца):
Денежная часть покупок Member за календарный месяц (Europe/Moscow); списанные Points не считаются. Основа для Cashback Percent и Tier.
_Avoid_: turnover, spend volume

**Point Lot** (партия баллов):
Порция Points, заработанная за месяц и имеющая общий срок годности: партия месяца M действительна до конца месяца M+2, затем сгорает проводкой Expiry.
_Avoid_: bucket, batch

**Expiry** (сгорание):
Проводка сжигания Points с истёкшим сроком годности; компенсации не подлежит.
_Avoid_: burn (в значении списания), forfeiture

**Redemption** (списание):
Событие обмена Points на Reward; уменьшает Balance.
_Avoid_: spending, burn, write-off

**No-Earn on Redemption** (чек со списанием не начисляет):
Правило программы (ADR 0028): продажа, к которой привязано Redemption, не приносит Accrual — записывается purchase и траты месяца, проводки начисления нет. Канал не важен: POS МойСклад (LoyaltyAPI) или legacy-интейк с патчем чека.
_Avoid_: earnWhileRedeeming (термин публичных условий сайта), zero-accrual

**Purchase Refund** (возврат по чеку):
Частичный или полный возврат покупки: пропорциональный откат Accrual и возврат списанных в этой продаже Points компенсирующими проводками (этап H).
_Avoid_: reversal, chargeback

**Reward** (вознаграждение):
То, на что Member обменивает Points: скидка, купон, подарок.
_Avoid_: prize, gift, benefit

**Program** (программа):
Набор правил, по которому начисляются Points, назначаются Tier и выдаются Reward.
_Avoid_: loyalty system, project

### Подтверждение списаний

**Redemption Request** (заявка на списание):
Заявка сотрудника на Redemption, требующая подтверждения покупателем до проведения проводки.
_Avoid_: order, hold

**Verification Code** (код подтверждения):
Одноразовый код, доставляемый Member по каскаду каналов — Telegram, затем MAX, затем голосовой звонок (ADR 0024) — для подтверждения Redemption Request или Registration Request.
_Avoid_: OTP, password, pin

**Voice OTP** (звонок с кодом):
Канал доставки кода голосом: исходящий звонок через МТС Exolve, синтез речи проговаривает код дважды. Используется, когда у Member нет привязанного мессенджера, и для Registration Request (ADR 0024).
_Avoid_: voice message, robocall, звонок-секретарь

### Регистрация

**Registration Request** (заявка на регистрацию):
Заявка кассира на создание карточки Member: телефон подтверждается Voice OTP, карточка создаётся только после ввода кода (ADR 0024). Одна активная заявка на телефон сети, TTL 15 минут.
_Avoid_: draft member, lead

### Акции

**Promotion** (акция):
Ограниченная по времени кампания, изменяющая условия покупки для выбранных магазинов и аудиторий.
_Avoid_: campaign, offer, deal

**Accrual Promotion / accrual_percent** (акция начисления):
Акция, увеличивающая баллы за покупку; перекрывает базовое правило начисления (ADR 0011).
_Avoid_: bonus promotion, cashback promo

**Discount Promotion / discount_percent** (акция-скидка):
Акция, снижающая цена чека в МойСкладе: при пробое номера покупателя позиции продажи автоматически дисконтируются (ADR 0016). Баллы начисляются на фактически оплаченную сумму.
_Avoid_: price rule, sale (омоним с розничной продажей)

**Fixed Accrual / accrual_fixed** (фиксированное начисление):
Правило акции: начислить фиксированное число баллов за подходящий чек; `expiresAfterDays` переопределяет срок сгорания лота (строгое правило — минимум среди применённых). Кап 100% чека на фиксированные баллы не действует (ADR 0023).
_Avoid_: bonus grant (в смысле Welcome Bonus), flat points

**Fixed Discount / discount_fixed** (фиксированная скидка):
Правило акции: снизить цену каждой подходящей позиции на фиксированную сумму в копейках; перечень целей (`targetExternalIds`) может не совпадать с триггером — позиция может запускать акцию, не получая скидку (ADR 0023).
_Avoid_: ruble discount per receipt, coupon

**Promotion Conditions** (условия акции):
Триггеры уровня чека в `promotions.conditions` (ADR 0023): товарное условие (`products` — перечень External Id + `minQtyPerItem`, порог по ОДНОЙ позиции, «ИЛИ» между позициями) и день недели (`daysOfWeek`, ISO 1..7 в таймзоне сети). Чек без данных о позициях товарное условие не выполняет (fail-safe).
_Avoid_: eligibility filter, audience, product filter (в смысле целей скидки)

**Per-member Limit** (лимит на клиента):
Ограничение `limits.perMember { count, period }` — сколько раз акция применяется одному участнику за `all_time|per_day|per_week|per_month` (календарные окна в таймзоне сети); считается по Promotion Applications, скидки пишут применения с `receipt_key` для дедупа повторов (ADR 0023).
_Avoid_: usage cap, quota

**Stacking** (соединение акций):
Одновременное применение нескольких акций к одной покупке (ADR 0011): их начисления складываются между собой, но не складываются с базовым правилом — акции его перекрывают.
_Avoid_: combining, merge, sum (как синонимы-жаргон)

**Combination Mode** (режим соединения):
Настройка акции: `none` — не соединяется ни с какой, `all` — со всеми, `selected` — только с перечисленными (`promotion_combinations`). Пара соединяется, только если каждая акция разрешает другую (ADR 0011).
_Avoid_: stackable flag, compatibility flag

**Audit Event** (событие аудита):
Неизменяемая запись `audit_logs` о действии сотрудника или системы. Для акции включает before/after, статусы, применения к покупкам и ошибки; nullable `event_key` предотвращает дубли системных результатов (ADR 0018).
_Avoid_: mutable history, application log

**Discount Delivery** (доставка скидки):
Процесс применения Discount Promotion к Sale Document в МойСклад: вычисление цен, идемпотентный PUT позиций, подтверждение суммы и запись результата. Ошибка создаёт `moysklad.discount_apply` в outbox и не разрешает Accrual до восстановления (ADR 0018).
_Avoid_: fire-and-forget discount, silent patch

**Eligibility Policy** (политика допустимости):
Правила, определяющие допустимость товара или операции для участия в программе с учётом законодательных ограничений.
_Avoid_: restrictions, filter

### Интеграция МойСклад

**Product Snapshot** (снапшот каталога):
Локальная копия товаров МойСклад (`moysklad_products`), из которой берутся Minimum Price для проверки списаний.
_Avoid_: catalog copy, cache

**Minimum Price** (минимальная цена):
Поле товара в МойСклад, ниже которого цена продажи не должна опускаться; ограничивает списание Points по позициям корзины (ADR 0008).
_Avoid_: floor price, base price

**Basket** (корзина списания):
Состав продажи (товар, количество, цена штуки), передаваемый с Redemption Request для проверки Minimum Price.
_Avoid_: cart, order lines

**Counterparty Push** (пуш контрагента):
Регистрация участника Лоя контрагентом в аккаунте МойСклад его сети: search-by-phone → link или create, связь `msCounterpartyId` в externalRefs — ключ, по которому Sale Document резолвится в участника для Accrual (ADR 0014). Балансы не пишутся (ADR 0008).
_Avoid_: member export, two-way sync

### Карты и аналитика (этап I)

**Member Card** (карта покупателя):
Идентификатор Member для кассира: короткий номер (7 цифр, уникален в рамках Tenant) и QR с UUID Member; не является кошелёком и не имеет собственного баланса (ADR 0010).
_Avoid_: plastic card, wallet, pass

**Sales Report** (отчёт «Продажи»):
Аналитика выручки по покупкам, проведённым через программу (продажи РМК и начисления из МойСклад), за вычетом возвратов.
_Avoid_: cash register revenue, turnover

**Operations Journal** (журнал «Операции»):
Лента событий лояльности для персонала: проводки Ledger плюс создание покупателей, с фильтрами периода/точки/действия.
_Avoid_: audit trail, action log

**RFM Segments** (RFM-сегменты):
Десять сегментов покупателей по давности/частоте/сумме покупок (Чемпионы, Активные, Лояльные, Перспективные, Первые покупки, Новые / Нельзя терять, Разовые, В спячке, Потерянные); коды R-F-M ∈ 1..3.
_Avoid_: cohorts, clusters

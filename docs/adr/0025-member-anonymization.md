# 0025. Анонимизация участника («удаление клиента» в админке)

Дата: 2026-12-16

## Контекст

Персоналу нужна кнопка «удалить клиента» во вкладке «Клиенты» (запрос заказчицы 2026-12-16: удалять, списывать баллы и т.д.). Списание баллов уже есть — отрицательная корректировка (`POST /v1/ops/adjustments`), но deletion участника не существовало вовсе, и хард-делит невозможен:

- `accounts`, `purchases`, `ledger_entries`, `redemption_requests`, `point_lots`, `promotion_applications`, `member_registrations` ссылаются на `members.id` с `onDelete: restrict`;
- журнал проводок append-only (ADR 0005) — историю нельзя удалять или переписывать;
- MoySklad-контрагент участника удалить нельзя (в клиенте МойСклад нет delete), а после удаления строки poller нашёл бы по `msCounterpartyId` ничего и мог бы пере-линковать контрагента на нового участника.

## Решение

**«Удаление» = анонимизация (soft delete).** Участник исчезает для персонала как личность, учётная запись и деньги остаются в учёте.

`DELETE /v1/members/:id`, роли `HISTORY_ROLES` (`super_admin`, `tenant_admin`, `director`) — самые разрушительные действия сотрудников доступны только тем, кто и так видит журнал операций; `marketer`/`smm`/`cashier` получают 403.

Одна транзакция (`MembersService.anonymize`):

1. удаляются `verification_challenges` по identities участника **и по его redemption-заявкам** (voice-челленджи несут телефон без identity-ссылки), каскадом стираются `verification_attempts` (IP);
2. удаляются `member_registrations` участника (телефон и ФИО заявки) вместе с их челленджами;
3. удаляются `member_identities` (привязки Telegram/MAX);
4. у `members` обнуляются `phone`, `last_name`, `first_name`, `middle_name`, `birth_date`; `status='blocked'`; ставится `anonymized_at`; из `external_refs` убираются `teycaUserId`/`teycaUserIds`;
5. счёт (`accounts`) блокируется; баланс и `ledger_entries` не трогаются;
6. обязательный аудит `member.anonymized` внутри транзакции (`audit.recordTx`) с актёром и списком очищенных полей.

Повторный вызов — 409. Схема: `members.phone` стал nullable (CHECK `members_phone_format` на NULL проходит по правилам SQL; unique `(tenant_id, phone)` с NULL-ами различим — много анонимизированных на тенант допустимо).

### Следствия, зафиксированные в коде

- После анонимизации любые балансовые операции отклоняются существующим guard-ом `lockAccount` (`Member account is blocked`, 409): обнуление баланса делается **до** удаления.
- Отложенные outbox-события `member.sync_moysklad` анонимизированного участника закрываются без пуша (guard в `MoyskladCounterpartySyncService.syncMember`: `anonymized_at IS NOT NULL OR phone IS NULL`); backfill исключает участников без телефона.
- `msCounterpartyId` сохраняется нарочно: контрагент в МойСкладе остаётся с прежним телефоном (ограничение API), а сохранённая ссылка не даёт intake-poller привязать его к новому участнику.
- Поиск: анонимизированный не находится по телефону, находится по номеру карты; в выдачах `search`/`get` появляется `anonymizedAt` для UI-пометки.
- RFM и экспорт участников выводят пустой телефон вместо `'null'`.

## Альтернативы

- **Хард-делит** — отвергнут: restrict-FK и append-only журнал, потеря учёта движений баллов.
- **Только блокировка** (статус `blocked` уже есть) — оставляет телефон и ФИО в базе и в поиске кассира; не отвечает на запрос «удалить».

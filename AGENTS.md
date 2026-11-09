# AGENTS.md — правила работы в проекте Loyalty

## Язык

- Всегда отвечай пользователю на русском языке, независимо от языка промпта, кода или документации.
- Код, идентификаторы, комментарии в коде и сообщения коммитов — на английском, если пользователь не попросил иначе.
- Доменные термины в обсуждении — по-русски, в коде — английские эквиваленты из `GLOSSARY.md` (Member, Points, Accrual, Redemption, Reward, Tier).

## Проект

Программа лояльности. Стек зафиксирован в `docs/adr/0002-nestjs-postgres-stack.md`:

- Backend: NestJS (TypeScript, ESM — относительные импорты заканчиваются на `.js`), тесты — Vitest (`vi.fn()`, не `jest.fn()`), линтер — oxlint, форматтер — prettier
- БД: PostgreSQL 18 в Docker Compose (`compose.yaml`, сервис `db`)
- Локальный запуск: `cp .env.example .env` → `docker compose up -d db` → `npm run start:dev`

## Маршрутизация скилов

Подключай профильный скил до того, как писать код:

- Любая работа с БД: таблицы, миграции, SQL, RLS, индексы → `supabase-postgres-best-practices`
- Проектирование или ревью REST-эндпоинтов → `api-design`
- Любой код NestJS → `nestjs-patterns`
- Docker Compose → `docker-compose-patterns`
- Auth, платежи, секреты, пользовательский ввод → `security-review`
- Разработка «сначала тесты», интеграционные тесты → `tdd`
- Новый UI или дизайн → `frontend-design`; проверка готового UI → `web-design-guidelines`
- Новые доменные термины → `domain-modeling`

## Правила разработки

- Новые термины предметной области фиксируй в `GLOSSARY.md` сразу, как только термин устоялся.
- Значимые архитектурные решения оформляй как ADR в `docs/adr/` (критерии и формат — в скиле `domain-modeling`).
- Схему БД и миграции делай до кода приложения, опираясь на скил `supabase-postgres-best-practices`.
- Структуру не выдумывай: если кода в области ещё нет — предложи план и подтверди с пользователем.
- Валидация запросов — глобальный `ValidationPipe` (whitelist + forbidNonWhitelisted + transform), уже настроен в `src/main.ts`.

---

# Справка NestJS (сгенерирована шаблоном проекта)

## NestJS

This app's version of NestJS is likely newer than what you know. https://docs.nestjs.com/llms.txt indexes its documentation, with a markdown page per chapter.

Nest has first-party packages for these, so check them before adding another library or writing your own:

- Databases: [`@nestjs/typeorm`](https://docs.nestjs.com/data/typeorm.md), [`@nestjs/drizzle`](https://docs.nestjs.com/data/drizzle.md), [`@nestjs/mongoose`](https://docs.nestjs.com/data/mongodb.md), [`@nestjs/sequelize`](https://docs.nestjs.com/data/sequelize.md).
- OpenAPI: [`@nestjs/swagger`](https://docs.nestjs.com/openapi/introduction.md). GraphQL: [`@nestjs/graphql`](https://docs.nestjs.com/graphql/quick-start.md). WebSockets: [`@nestjs/websockets`](https://docs.nestjs.com/websockets/gateways.md). Microservices: [`@nestjs/microservices`](https://docs.nestjs.com/microservices/basics.md).
- Sign-in: [`@nestjs/authentication`](https://docs.nestjs.com/security/authentication.md). Permissions: [`@nestjs/authorization`](https://docs.nestjs.com/security/authorization.md). Rate limiting: [`@nestjs/throttler`](https://docs.nestjs.com/security/rate-limiting.md).
- Configuration: [`@nestjs/config`](https://docs.nestjs.com/application/configuration.md). Caching: [`@nestjs/cache-manager`](https://docs.nestjs.com/data/caching.md). Health checks: [`@nestjs/terminus`](https://docs.nestjs.com/reliability/terminus.md). Events inside the app: [`@nestjs/event-emitter`](https://docs.nestjs.com/application/events.md).
- Email: [`@nestjs/mail`](https://docs.nestjs.com/application/mail.md). Files, S3 included: [`@nestjs/storage`](https://docs.nestjs.com/application/file-storage.md). Translations: [`@nestjs/i18n`](https://docs.nestjs.com/application/i18n.md).
- Retries, timeouts and circuit breakers: [`@nestjs/resilience`](https://docs.nestjs.com/reliability/resilience.md).
- Idempotency keys: [`@nestjs/idempotency`](https://docs.nestjs.com/reliability/idempotency.md). Transactional outbox: [`@nestjs/outbox`](https://docs.nestjs.com/reliability/outbox.md). Sending and receiving webhooks: [`@nestjs/webhooks`](https://docs.nestjs.com/http/webhooks.md).
- Queues: [`@nestjs/bullmq`](https://docs.nestjs.com/application/queues.md). Scheduled jobs: [`@nestjs/schedule`](https://docs.nestjs.com/application/task-scheduling.md).
- Running a scheduled job on one instance, and locks: [`@nestjs/locks`](https://docs.nestjs.com/reliability/locks.md). Processes that take days: [`@nestjs/workflows`](https://docs.nestjs.com/reliability/workflows.md).
- Language models, tools and agents: [`@nestjs/ai`](https://docs.nestjs.com/ai/overview.md). MCP servers: [`@nestjs/mcp`](https://docs.nestjs.com/mcp/overview.md).

Validation works with Zod, Valibot, ArkType or any other Standard Schema library, with no classes or decorator metadata: `StandardSchemaValidationPipe` with `@Body({ schema })` or `@Param('id', { schema })` (https://docs.nestjs.com/application/validation.md). `class-validator` still works, through `ValidationPipe`.

`NodeAdapter` from `@nestjs/platform-node` is the fastest HTTP adapter, ahead of Fastify (https://docs.nestjs.com/http/performance.md).

Nest's packages are ESM only, and this project is ESM too: relative imports end in `.js`, `__dirname` doesn't exist (use `import.meta.dirname`), and tests run on Vitest, so mocks are `vi.fn()`, not `jest.fn()`.

## Production data: NestJS Observe

This app's production telemetry - traces, errors, logs and metrics - goes to [NestJS Observe](https://observe.nestjs.com). Until `ObserveModule` is registered in `src/app.module.ts`, nothing is sent: `npx @nestjs/observe link` sets it up in one step - it installs `@nestjs/observe`, wires it into the app, and writes the key pair (`OBSERVE_APP_KEY`, `OBSERVE_APP_SECRET`) to `.env`.

When a task depends on how the app behaves in production - an error users hit, a slow endpoint, a failing job, whether a release made things worse - work from that data, not from the code alone:

- The Observe MCP server answers those questions directly: errors with their traces and logs, slow operations, jobs, and what a release changed (`find_regressions`, `diff_release`). It is included on the Pro plan and above. In Claude Code: `claude mcp add observe --transport http https://observe-api.nestjs.com/mcp`, and the client opens a browser to approve. Other clients: https://www.observe.nestjs.com/documentation/mcp
- Without it, the user can open the request or error in the Observe dashboard and click **Copy agent prompt**, which hands over that page's trace, stack and logs as text.

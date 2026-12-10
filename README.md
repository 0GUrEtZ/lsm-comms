<img src="assets/icon.svg" width="64" height="64" alt="">

# LSM.Comms

Корпоративная коммуникационная платформа на базе **FOSS**-решений (`Apache-2.0 / MIT`): ВКС поверх **LiveKit**, персистентный корпоративный мессенджер, прямые звонки с дозвоном и стандартизированный коннектор для ИИ-агентов (**AI Agent Connector v1**).

## Быстрый старт (локальный Docker PoC)

### Требования
- Docker Desktop (или совместимый Docker Engine + Compose v2)
- Node.js 22+ и `pnpm`

### 1. Конфигурация и зависимости
```bash
cp .env.example .env
pnpm install
```

### 2. Запуск инфраструктуры (PostgreSQL, Redis, SeaweedFS S3, LiveKit)
```bash
# Базовый стек (без Egress-записи):
pnpm infra:up

# Или с профилем серверной записи (LiveKit Egress -> SeaweedFS S3):
pnpm infra:up:recording
```

### 3. Применение схемы БД и запуск приложений
```bash
pnpm db:push
pnpm dev
```

После запуска доступны:
- **Web-клиент:** `http://localhost:5173`
- **Core API:** `http://localhost:4000/health`
- **Mock AI Agent (эталонный коннектор):** `http://localhost:4100/health`
- **SeaweedFS Filer UI (файлы и записи):** `http://localhost:8888` (S3 API на порту `8333`)

### Что уже можно проверить в Phase 0 PoC
1. Зарегистрировать первого пользователя (автоматически получит роль `admin`) и создать встречу.
2. Скопировать **гостевую ссылку** (`/m/<slug>`) и открыть в окне инкогнито — войти внешним гостем без регистрации.
3. Проверить аудио/видео, показ экрана и **персистентный чат встречи** (история сохраняется в PostgreSQL и видна на дашборде после выхода из звонка).
4. Нажать **«Позвать ИИ»** — `apps/api` отправит подписанный HMAC-SHA256 webhook в `apps/mock-ai-agent` с LiveKit-токеном и scoped Chat API токеном, а агент сменит статус и напишет в чат встречи (и саммари при отключении).
5. При запущенном профиле `recording` — проверить кнопку **«Запись»** (`LiveKit Egress` → `MinIO`).

## Документация

- [AGENTS.md](AGENTS.md) — правила работы с проектом и контекст для агентов.
- [docs/SPEC.md](docs/SPEC.md) — продуктовая и техническая спецификация.
- [docs/research/01-foss-stack-analysis.md](docs/research/01-foss-stack-analysis.md) — анализ FOSS-стеков и open-core ограничений.
- [docs/research/02-fork-vs-greenfield-and-architecture.md](docs/research/02-fork-vs-greenfield-and-architecture.md) — сравнение форка vs сборки на FOSS-движках и контракт `AI Agent Connector v1`.
- [docs/adr/0001-composable-foss-architecture.md](docs/adr/0001-composable-foss-architecture.md) — ADR-0001 (принятая архитектура).

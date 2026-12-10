<img src="assets/icon.svg" width="64" height="64" alt="LSM.Comms">

# LSM.Comms

**Русский** | [English](README.en.md)

Корпоративная self-hosted коммуникационная платформа на базе **FOSS**-решений (`Apache-2.0 / MIT`):
- **ВКС (видеоконференцсвязь)** поверх **LiveKit SFU**: встречи с внутренними участниками и внешними гостями по ссылке, адаптивная видеосетка, показ экрана, персистентный чат встречи, серверная запись (`LiveKit Egress` → `SeaweedFS S3`), сворачивание звонка в мини-плеер (PiP).
- **Корпоративный мессенджер**: личные чаты 1-на-1, группы, каналы, папки, файлы и медиа с предпросмотром, реакции, закрепление, Web Push и системные уведомления.
- **Прямые звонки и дозвон из созвона**: входящий рингтон на всех устройствах, добавление коллег на лету прямо из активного созвона.
- **Календарь и Почта (Exchange EWS)**: двусторонняя синхронизация с On-Premise Microsoft Exchange, Scheduling Assistant и встроенный почтовый клиент.
- **ИИ-агенты (`AI Agent Connector v1`)**: подключение внешних ИИ-агентов как полноценных участников встречи (real-time аудиопоток LiveKit + scoped Chat API + HMAC-SHA256 webhooks).
- **Клиенты и Self-Hosted автообновление**: Web / Mobile PWA (`apps/web`), Desktop Electron macOS/Windows (`apps/desktop`) и нативный Android-клиент на React Native / Expo (`apps/mobile`) с собственной системой распространения и проверки `SHA-256` обновлений.

---

## Быстрый старт (локальный Docker Compose)

### Требования
- Docker Desktop (или Docker Engine + Compose v2)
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
- **Web / PWA клиент:** `http://localhost:5173`
- **Core API:** `http://localhost:4000/health`
- **Mock AI Agent (эталонный коннектор):** `http://localhost:4100/health`
- **SeaweedFS Filer UI (файлы и записи):** `http://localhost:8888` (S3 API на порту `8333`)

> Первый зарегистрированный пользователь автоматически получает роль `admin`.

---

## Развертывание в Production (Self-Hosted)

Платформа поставляется с готовым production-стеком [`docker-compose.prod.yml`](docker-compose.prod.yml) и примером конфигурации Caddy [`infra/caddy/Caddyfile.example`](infra/caddy/Caddyfile.example).

### Минимальные шаги на Linux-сервере (Ubuntu 24.04 LTS / Debian 12)
1. **Настройте DNS (2 A-записи):**
   - `comms.<your-domain>` — Web/PWA, REST API, Socket.IO, Self-Hosted Release Hub
   - `rtc.<your-domain>` — LiveKit SFU WebSocket (`wss://rtc.<your-domain>`) и STUN/TURN
2. **Откройте порты в фаерволе:**
   - `80/tcp`, `443/tcp+udp` (Caddy TLS / HTTP/2 / HTTP/3 / WSS)
   - `7881/tcp` (WebRTC over TCP fallback), `7882/udp` (WebRTC UDP mux), `3478/udp` (STUN/TURN), опционально `5349/tcp` (TURN over TLS)
3. **Подготовьте `.env` и production-конфиги:**
   ```bash
   cp .env.example .env
   cp infra/livekit/livekit.prod.yaml.example infra/livekit/livekit.prod.yaml
   cp infra/livekit/egress.prod.yaml.example infra/livekit/egress.prod.yaml
   cp infra/seaweedfs/s3.config.json infra/seaweedfs/s3.prod.config.json
   ```
   Задайте уникальные production-секреты (`JWT_SECRET`, `EXCHANGE_ENCRYPTION_KEY`, `POSTGRES_PASSWORD`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`) и публичные URL (`WEB_URL`, `API_PUBLIC_URL`, `LIVEKIT_PUBLIC_URL`). В режиме `NODE_ENV=production` API блокирует запуск с dev-секретами по умолчанию.
4. **Соберите, примените схему БД и запустите стек:**
   ```bash
   docker compose -f docker-compose.prod.yml up -d --build
   docker compose -f docker-compose.prod.yml exec api pnpm --filter @lsm/api db:push

   # Опционально: включить серверную запись встреч (LiveKit Egress)
   docker compose -f docker-compose.prod.yml --profile recording up -d
   ```
5. **Сборка и публикация обновлений Desktop / Android:**
   ```bash
   pnpm version:bump 0.2.0
   npm --prefix apps/desktop run pack:mac   # или pack:win / pack:all
   npm --prefix apps/mobile run build:android
   pnpm release:publish
   ```

Подробная инструкция (включая автодеплой через `systemd` + read-only Deploy Key, настройку Caddy и квот): **[docs/DEPLOY_VDS.md](docs/DEPLOY_VDS.md)** ([English](docs/DEPLOY_VDS.en.md)).

---

## Масштабируемость

Архитектура **LSM.Comms** разделяет stateless-обработку и stateful-данные, позволяя масштабироваться поэтапно без переписывания кода:

| Этап | Нагрузка | Рекомендуемая топология |
|---|---|---|
| **Пилот / Малая команда** | До 30–50 пользователей, 5–10 созвонов | 1 сервер (`4–8 vCPU / 8–16 ГБ RAM`), Docker Compose, аудиозапись `audio_only` |
| **Production (100 сотрудников)** | ~100 пользователей + гости, до 20 одновременных созвонов | **Вариант A:** 1 сервер (`16 vCPU / 32 ГБ RAM / 1 ТБ NVMe`, 1 Гбит/с)<br>**Вариант B (высокий SLA):** Node 1 Core+SFU (`8–12 vCPU / 16–24 ГБ`) + Node 2 выделенный `livekit-egress` (`8–12 vCPU / 16 ГБ`) |
| **Средний масштаб (250–500)** | 40–60 одновременных созвонов | Кластер из 2+ узлов `livekit-server` поверх общего Redis, 2+ воркера `livekit-egress`, выделенные PostgreSQL (+ PgBouncer), Redis Sentinel, распределённый SeaweedFS / корпоративный S3 |
| **Крупный масштаб (1000+ / HA)** | Высокий SLA, филиалы | Kubernetes (Helm-чарты LiveKit SFU/Egress + HPA для `api`/`web`), 2–4 реплики `api` с `@socket.io/redis-adapter`, PostgreSQL HA (Patroni), Redis Cluster, S3 с репликацией (Ceph/SeaweedFS), геораспределённые SFU |

Полный расчёт CPU/RAM/сети/дисков, матрица фаервола, резервное копирование, мониторинг и триггеры масштабирования: **[docs/PRODUCTION_INFRA_REQUEST.md](docs/PRODUCTION_INFRA_REQUEST.md)** ([English](docs/PRODUCTION_INFRA_REQUEST.en.md)).

---

## Документация

- **Развертывание и эксплуатация:**
  - [docs/DEPLOY_VDS.md](docs/DEPLOY_VDS.md) / [docs/DEPLOY_VDS.en.md](docs/DEPLOY_VDS.en.md) — пошаговое развертывание (Docker Compose + Caddy TLS + автодеплой + релизы клиентов).
  - [docs/PRODUCTION_INFRA_REQUEST.md](docs/PRODUCTION_INFRA_REQUEST.md) / [docs/PRODUCTION_INFRA_REQUEST.en.md](docs/PRODUCTION_INFRA_REQUEST.en.md) — сайзинг Production-инфраструктуры, ИБ, бэкапы, мониторинг и план масштабирования.
- **Архитектура и спецификация:**
  - [docs/SPEC.md](docs/SPEC.md) — продуктовая и техническая спецификация.
  - [docs/adr/0001-composable-foss-architecture.md](docs/adr/0001-composable-foss-architecture.md) — ADR-0001: композитная FOSS-архитектура.
  - [docs/adr/0002-self-hosted-client-auto-updates.md](docs/adr/0002-self-hosted-client-auto-updates.md) — ADR-0002: self-hosted автообновление Desktop- и Android-клиентов.
  - [docs/research/01-foss-stack-analysis.md](docs/research/01-foss-stack-analysis.md) — анализ FOSS-стеков и open-core ограничений.
  - [docs/research/02-fork-vs-greenfield-and-architecture.md](docs/research/02-fork-vs-greenfield-and-architecture.md) — форк vs сборка и контракт `AI Agent Connector v1`.
  - [AGENTS.md](AGENTS.md) — правила работы с проектом и контекст для разработчиков/агентов.

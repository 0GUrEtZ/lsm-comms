# Форк FOSS-базы vs Сборка с нуля на FOSS-движках (для разработки ИИ + DevOps)

> **Дата:** 2026-12-09  
> **Контекст:** ~100 сотрудников (типовые встречи 5–20, редкий пик до 100), старт **Web + Desktop + Mobile WebApp (PWA)** (нативные iOS/Android — Фаза 2), ресурсы: **нейросеть (ИИ-кодогенерация) + DevOps**, ИИ-агент — отдельный сервис через коннектор.

---

## 1. Главный ответ на дилемму: «Дорабатывать FOSS-базу или писать с нуля?»

**Вердикт: НЕ форкать существующий мессенджер/ВКС-монолит. Собирать собственное приложение с нуля поверх готовых FOSS-движков (Composable FOSS Architecture).**

Ключевое разделение:
- **Инфраструктурный и медиа-слой (80% реальной инженерной сложности) — берем готовым FOSS**, ничего не пишем с нуля:
  - `LiveKit Server` (Apache-2.0) — WebRTC SFU, Simulcast, SVC, адаптивный битрейт, встроенный TURN.
  - `LiveKit Egress` (Apache-2.0) — серверная запись комнат и отдельных аудио-треков в S3.
  - `@livekit/components-react` + `livekit-client` (Apache-2.0) — готовые React-примитивы для видеосетки, показа экрана, выбора устройств, индикации говорящего.
  - `PostgreSQL` + `Redis` + `MinIO/SeaweedFS` — хранение, кэш, pub/sub, файлы и записи.
- **Продуктовый слой (единый бэкенд чатов/звонков/встреч + единый Web/Desktop/PWA клиент + AI Connector) — пишем с нуля с помощью ИИ** в чистом, строго типизированном монорепозитории.

---

## 2. Почему глубокая доработка существующих FOSS-баз проигрывает в режиме «ИИ + DevOps»

### 2.1. Аудит потенциальных FOSS-баз под форк

| Кандидат на форк | Стек и лицензия | Что есть | Почему глубокий форк под наши требования — плохая идея |
|---|---|---|---|
| **Matrix (Synapse + Element Web + Element Call)** | Python + React/TS + Rust (`AGPL-3.0`) | Чаты, звонки (через LiveKit), гости, мобильные клиенты | **Кошмар для глубокой доработки ИИ:** 500k+ строк, сложнейшая криптография (Olm/Megolm E2EE), Sliding Sync, MatrixRTC MSCs. Чтобы добавить нормальные стикерпаки, кнопки записи Egress, кастомный AI-коннектор и каналы, придется ломать абстракции Element и конфликтовать с E2EE. Главный плюс Element — готовый мобильный CallKit — **не нужен на Фазе 1**. Плюс вирусная `AGPL-3.0`. |
| **La Suite Meet** (`suitenumerique/meet`) | Django + React + LiveKit (`MIT`) | Отличный ВКС (100+ чел., лобби, запись, транскрибация) | **Нет мессенджера и нет дозвона вообще** (только временный чат внутри звонка). Вы все равно будете писать с нуля 70% продукта (чаты 1-на-1, группы, каналы, файлы, стикеры, дозвон), но будете зажаты в чужой Django-каркас. Лучше использовать как **источник идей и референс конфигов LiveKit**, а не как форк. |
| **PlugNMeet** | Go + NATS + React + LiveKit (`MIT`) | ВКС, запись, whiteboard, AI-агенты | Заточен под онлайн-образование / LMS (вебинары, доски, опросы). Нет корпоративного мессенджера, персистентных чатов, групп/каналов и системы прямых звонков с дозвоном. |
| **Sharkord** | Bun/TS + React + SQLite + Mediasoup (`MIT`) | Легкий Discord-клон, 4K шаринг экрана | Построен на **SQLite** и **Mediasoup** (не LiveKit). Пересадка на LiveKit (ради Egress, 100 участников и AI-коннектора) + PostgreSQL + внешние гости + дозвон обойдется дороже, чем чистый старт. |
| **Revolt / Stoat** | Rust + MongoDB + TS + Vortex (`AGPL-3.0`) | Discord-подобный мессенджер | AGPL-3.0, MongoDB, проприетарно-сложный voice-стек (не LiveKit), нет ВКС для внешних гостей, нет записи и дозвона 1-на-1. |
| **Tailchat** | Node.js + MongoDB + React (`MIT`) | Плагинный чат | Своеобразная плагинная архитектура, MongoDB, нет LiveKit ВКС, записи, дозвона и гостевых встреч. |
| **Tinode** | Go + React (`Apache-2.0`) | Headless IM-сервер | Свой нестандартный протокол поверх WS, слабый современный UI, нет ВКС/LiveKit/записи/дозвона. Для 100 пользователей свой простой API на Postgres понятнее и гибче в 10 раз. |
| **Mattermost / Rocket.Chat / Zulip** | Go / Node / Python | Корпоративные чаты | Mattermost и Rocket.Chat — open-core ловушки (гости/SSO/пуши за paywall) + тяжелое легаси; Zulip — нет звонков с дозвоном и ВКС, жесткая модель топиков. |

### 2.2. Эффект «ИИ-разработчик + DevOps»
При разработке с помощью ИИ действуют особые законы продуктивности:
1. **Контекст и предсказуемость важнее «готовых 30% UI»:** в чужом форке на 200k строк ИИ тратит 80% усилий на борьбу с неочевидными сайд-эффектами и историческим кодом, а при обновлении апстрима все ломается. В собственном чистом монорепозитории (15–35k строк) ИИ держит всю архитектуру в голове и добавляет фичи (стикеры, закрепы, каналы, реакции, лобби) за часы, а не недели.
2. **Единая модель данных убирает «швы»:** в готовых связках «чат + отдельный ВКС» всегда больно склеивать права доступа, историю чата встречи, файлы и дозвон. В своей модели `Conversation` — единая сущность для DM, группы, канала и встречи ВКС.
3. **Строгая сквозная типизация:** один язык (**TypeScript**) на фронтенде, бэкенде, воркерах и Desktop-обертке + общая схема контрактов (Zod / OpenAPI / typed WS events) позволяет компилятору и тестам автоматически ловить почти все ошибки ИИ до деплоя.

---

## 3. Рекомендуемая архитектура и стек LSM.Comms

### 3.1. Схема системы

```mermaid
flowchart TB
    subgraph Clients["Клиенты (Фаза 1) + Задел на Фазу 2"]
        Web["Web App + Mobile PWA\n(React + Vite + Tailwind + LiveKit UI)"]
        Desk["Desktop Client\n(Electron: macOS / Win / Linux)"]
        Mob2["[Фаза 2] Native Mobile\n(React Native / Flutter + CallKit / FCM)"]
    end

    subgraph Core["LSM.Comms Application (TypeScript Monorepo, MIT)"]
        API["Core API & Realtime Server\n(Fastify / Hono + Socket.IO/WS)"]
        Worker["Media & Jobs Worker\n(BullMQ: превью фото/видео, вебхуки)"]
        Connector["AI Agent Connector\n(Webhooks + Scoped Tokens + Dispatch)"]
    end

    subgraph Media["Медиа-движок (Apache-2.0)"]
        LK["LiveKit Server (SFU + TURN/TLS)"]
        Egress["LiveKit Egress (Запись MP4/OGG)"]
    end

    subgraph Infra["Хранилище и Auth (FOSS)"]
        PG["PostgreSQL 16+\n(чаты, встречи, звонки, права)"]
        Redis["Redis\n(WS Pub/Sub, BullMQ, LiveKit, presence)"]
        S3["MinIO / SeaweedFS\n(файлы, фото/видео, записи, стикеры)"]
        Auth["Auth: Local + OIDC/SSO\n(Keycloak / AD / Google опционально)"]
    end

    ExtAI["Внешний сервис ИИ-агента\n(отдельный проект)"]

    Web & Desk -.-> API
    Mob2 -.-> API
    Web & Desk & Mob2 <== "WebRTC (SRTP)" ==> LK

    API <--> PG & Redis & S3 & Auth
    API <--> LK
    API --> Egress --> S3
    Worker <--> Redis & S3 & PG

    Connector -- "1. Webhook: session.start\n(LiveKit JWT + Chat Token)" --> ExtAI
    ExtAI <== "2. WebRTC участник" ==> LK
    ExtAI -- "3. REST API: сообщения / саммари" --> Connector
```

### 3.2. Выбор технологий (проверено на подводные камни)

| Слой | Выбор | Лицензия | Почему именно это |
|---|---|---|---|
| **Монорепозиторий** | `pnpm` workspaces + `TypeScript` | MIT | Единый язык и общие типы (`packages/shared`) между сервером, Web, Desktop и SDK коннектора. Идеально для ИИ-разработки. |
| **Медиа-сервер (SFU)** | **LiveKit Server** | Apache-2.0 | Промышленный стандарт WebRTC, легко держит 100 участников, Simulcast/SVC, Adaptive Stream, встроенный TURN over TLS (443). |
| **Запись встреч** | **LiveKit Egress** | Apache-2.0 | Композитная MP4-запись и/или отдельные аудио-треки напрямую в S3/MinIO. Управляется через API, присылает webhook о готовности. |
| **Backend API + Realtime** | **Node.js (Fastify) + Socket.IO (с Redis Adapter)** | MIT | Простой, сверхбыстрый, нативная поддержка комнат, автоматический реконнект, acks для звонков (`ringing`/`accepted`), легкое масштабирование. |
| **БД и ORM** | **PostgreSQL 16 + Drizzle ORM** | PostgreSQL / Apache-2.0 | Полнотекстовый поиск (`pg_trgm` / `tsvector`) из коробки без ElasticSearch; Drizzle дает 100% SQL-контроль и строгие TS-типы без магии. |
| **Очереди и Presence** | **Redis + BullMQ** | BSD / MIT | Один Redis обслуживает LiveKit, Socket.IO Pub/Sub, статусы онлайн (`presence`), таймеры таймаута звонков и фоновые задачи (генерация превью видео/фото, доставка вебхуков ИИ). |
| **Файлы и медиа** | **MinIO / SeaweedFS (S3)** + `sharp` / `ffmpeg` | Apache-2.0 | Прямая загрузка/выдача через presigned URLs (бэкенд не становится бутылочным горлышком), стриминг видео с HTTP Range-запросами. |
| **Frontend (Web + Mobile PWA)** | **React 19 + Vite + Tailwind + shadcn/ui + `@livekit/components-react`** | MIT / Apache-2.0 | Адаптивный интерфейс (на мобильном браузере работает как Telegram Web / Meet PWA + Web Push уведомления). |
| **Desktop-клиент** | **Electron** (тонкая оболочка над Web-клиентом) | MIT | **Критически важный выбор:** в отличие от **Tauri v2**, где на macOS (`WKWebView`) сломан стандартный `getDisplayMedia` (показ экрана требует нативного Rust-плагина ScreenCaptureKit), а на Linux (`WebKitGTK`) ломается WebRTC без системных пакетов GStreamer, **Electron** дает единый Chromium с идеальным WebRTC, `desktopCapturer` (показ экрана + системный звук), нативными уведомлениями, треем и автообновлением на всех 3 ОС. |
| **Reverse Proxy / TLS** | **Caddy** или **Traefik / Nginx** | Apache-2.0 / MIT | Авто-SSL (Let's Encrypt), проксирование WebSocket и LiveKit. |

---

## 4. Ключевые архитектурные решения

### 4.1. Единая модель данных (ВКС + Чат + Дозвон)

```text
User (id, email, name, avatar, role: employee | guest | admin | ai_agent)
  │
Conversation (id, type: 'dm' | 'group' | 'channel' | 'meeting', title, is_external_allowed, settings)
  ├── ConversationMember (conversation_id, user_id, role: 'owner' | 'admin' | 'member' | 'readonly', muted_until)
  ├── Message (id, conversation_id, sender_id, reply_to_id, content, type: 'text'|'file'|'media'|'sticker'|'gif'|'call_log'|'system', pinned_at)
  │     ├── Attachment (id, message_id, s3_key, thumb_s3_key, mime, size, width, height, duration)
  │     └── Reaction (message_id, user_id, emoji)
  └── CallSession (id, conversation_id, livekit_room_name, kind: 'direct_call' | 'meeting', status: 'ringing'|'active'|'ended',
                   lobby_enabled, invite_slug, started_by, started_at, ended_at)
        ├── CallParticipant (call_id, user_id_or_guest_name, joined_at, left_at, is_ai_agent)
        └── Recording (id, call_id, egress_id, status, s3_key, duration_sec, created_by)
```

**Что дает эта модель:**
- **Персистентный чат встречи (`VCS-05`)** работает сам собой: каждая встреча либо привязана к существующему чату/группе, либо создает свой `Conversation(type='meeting')`. Все сообщения, файлы, ссылки на записи и резюме от ИИ-агента навсегда остаются в истории и доступны в списке чатов/встреч.
- **Прямой звонок (`CALL-01..05`)** в DM-чате создает `CallSession(kind='direct_call', status='ringing')`:
  1. Сервер шлет `call:incoming` по Socket.IO на все открытые вкладки/Electron собеседника + Web Push (для свернутого браузера/PWA).
  2. Ставится отложенная задача в Redis/BullMQ на 40 сек (если не ответили → статус `missed`, пишется сообщение `call_log` в чат, клиентам летит `call:ended`).
  3. При нажатии «Принять» сервер шлет `call:answered_elsewhere` остальным устройствам абонента и выдает обоим LiveKit JWT-токены в комнату `livekit_room_name`.
  4. Прямо во время звонка 1-на-1 можно добавить 3-го коллегу, включить запись или пригласить ИИ-агента — комната LiveKit уже запущена!

### 4.2. Масштабирование на 100 участников (All-Hands)
Чтобы встреча на 100 человек работала плавно на одном сервере (8–16 vCPU, 16–32 GB RAM, 1 Gbps):
1. **LiveKit Simulcast + Dynacast + Adaptive Stream** включены по умолчанию (клиенты не качают HD-видео для маленьких плиток и вообще не качают скрытые плитки).
2. **Пагинация сетки на клиенте:** максимум 12–16 видеоплиток на странице; активные докладчики автоматически всплывают на первую страницу.
3. **Режим большой встречи (автоматически при >20 участниках или по переключателю хоста):** новые участники заходят с выключенными микрофоном и камерой; кнопка «Поднять руку» и права хоста на mute-all / выдачу слова.
4. **Изоляция `LiveKit Egress`:** контейнер записи ограничивается по CPU (`cpus` в Docker) или выносится на отдельную ноду, чтобы кодирование видео (до 4 vCPU на одну запись) никогда не просаживало качество звука/видео у SFU.

### 4.3. Задел на Фазу 2 (нативные iOS / Android с CallKit)
Поскольку вся бизнес-логика и сигналинг инкапсулированы в чистом REST + Socket.IO API, переход к нативным мобильным приложениям на Фазе 2 не потребует переделки ядра:
- Добавляется таблица `DeviceToken (user_id, platform: 'web' | 'ios_voip' | 'ios_apns' | 'android_fcm', token)`.
- Модуль `PushNotifier` (который на Фазе 1 шлет Web Push) получает два адаптера: `ApnsVoipAdapter` (будит iOS **CallKit**) и `FcmHighPriorityAdapter` (будит Android **ConnectionService**).
- Мобильный клиент использует официальный `livekit-client` для React Native или Flutter.

---

## 5. Спецификация коннектора для ИИ-агента (`AI Agent Connector v1`)

ИИ-агент разрабатывается как **полностью независимый внешний сервис** (на Python с `livekit-agents` / `Pipecat`, на Node.js или любом другом стеке). LSM.Comms предоставляет ему стабильный двусторонний контракт.

### 5.1. Регистрация агента (в конфиге/админке LSM.Comms)
```json
{
  "agentId": "lsm-meeting-assistant",
  "displayName": "ИИ-Ассистент",
  "avatarUrl": "/assets/ai-avatar.png",
  "webhookUrl": "https://ai-agent.internal/v1/lsm-hook",
  "webhookSecret": "whsec_...",
  "capabilities": ["voice_listen", "voice_speak", "chat_read", "chat_write"],
  "defaultMode": "passive_notetaker"
}
```

### 5.2. Жизненный цикл подключения агента к встрече

1. **Запуск (LSM.Comms → AI Service):**
   Организатор нажимает в комнате «Подключить ИИ-агента» (выбирая режим: `passive_notetaker` или `active_voice`) или включает автоподключение. LSM.Comms отправляет подписанный (`X-LSM-Signature: sha256=...`) запрос:
   ```http
   POST {webhookUrl}/sessions
   ```
   ```json
   {
     "event": "agent.session.requested",
     "sessionId": "ags_01J...",
     "callId": "call_01J...",
     "conversationId": "conv_01J...",
     "mode": "active_voice",
     "livekit": {
       "url": "wss://rtc.company.internal",
       "roomName": "call_01J...",
       "token": "<LiveKit JWT с identity='agent:lsm-meeting-assistant', metadata={isAiAgent:true}, canSubscribe:true, canPublish:true>"
     },
     "api": {
       "baseUrl": "https://comms.company.internal/api/v1/connector",
       "bearerToken": "<scoped JWT только на эту встречу/чат, TTL 4h>"
     },
     "participants": [
       { "identity": "usr_42", "name": "Иван Петров", "isExternal": false },
       { "identity": "guest_9a", "name": "Анна (Клиент)", "isExternal": true }
     ]
   }
   ```

2. **Подключение к медиа и работа в комнате (AI Service → LiveKit + LSM.Comms API):**
   - Внешний сервис подключается к LiveKit по `livekit.url` + `livekit.token` (1 строчка в `livekit-agents` или любом LiveKit SDK).
   - UI LSM.Comms видит участника с `metadata.isAiAgent = true`, отображает его особую плитку/бейдж **«ИИ»**, индикатор «Слушает / Говорит» и кнопку для хоста «Выключить микрофон ИИ / Удалить ИИ».
   - Через **LiveKit DataChannel** (топик `lsm.agent.control`) клиенты могут слать агенту сигналы в реальном времени (например, `{ "type": "set_mode", "mode": "passive_notetaker" }` или `{ "type": "push_to_ask", "from": "usr_42" }`).
   - Через **Connector REST API** агент может:
     - `GET /api/v1/connector/conversations/{conversationId}/messages` — прочитать историю чата встречи;
     - `POST /api/v1/connector/conversations/{conversationId}/messages` — опубликовать ответ, заметку, Markdown-саммари или action items прямо в персистентный чат встречи;
     - `POST /api/v1/connector/sessions/{sessionId}/status` — обновить статус в UI (`listening`, `thinking`, `speaking`, `summarizing`).

3. **Завершение и события после встречи (LSM.Comms → AI Service):**
   - Если хост удаляет агента со встречи → LSM.Comms принудительно отключает его через `LiveKit RoomService.removeParticipant` и шлет webhook `agent.session.terminated`.
   - По окончании встречи → webhook `call.ended`.
   - Когда `LiveKit Egress` завершает запись → webhook `recording.ready` с временной (presigned) ссылкой на аудио/видеофайл, если агенту нужна постобработка полной записи.

**Плюсы такого коннектора:**
- Полная независимость стеков: ИИ-агент можно писать на Python, менять модели (OpenAI/Gemini/локальный Whisper+vLLM) и перезапускать без единой правки в LSM.Comms.
- Безопасность по умолчанию: токен агента ограничен **только одной конкретной комнатой и ее чатом**, хост всегда может кикнуть агента в один клик, а все участники видят явный индикатор присутствия ИИ.

---

## 6. Дорожная карта реализации (Phased Plan)

### Phase 0 — Инфраструктурный PoC (Media + Recording + Mock AI Connector)
- `docker-compose.yml`: `postgres`, `redis`, `minio`, `livekit`, `livekit-egress`.
- Минимальный бэкенд выдачи LiveKit-токенов + тестовая веб-страница встречи.
- Тестовый mock-сервис ИИ-агента, подключающийся по контракту `AI Agent Connector v1` (входит в комнату как участник, слушает треки и пишет сообщение в чат).
- Проверка на реальных сетях сотрудников (VPN, корпоративный NAT, мобильный браузер, запись в MinIO).

### Phase 1 — Ядро ВКС + Персистентный чат + Внешние гости
- Авторизация (локальные учетки + OIDC/SSO), профили, управление внешними гостями.
- Полноценные встречи ВКС: ссылки, комната ожидания (лобби), камеры (сетка + пагинация до 100 чел. + speaker view), показ экрана со звуком, шумодав/выбор устройств, серверная запись с публикацией в чат встречи.
- Персистентный чат встречи (сообщения, файлы, фото/видео с inline-просмотром, реакции, закрепление).
- Готовый `AI Agent Connector v1` в UI встречи.

### Phase 2 — Корпоративный мессенджер + Прямые звонки + Админка + Post-meeting Webhooks + Пилотный деплой
- Личные чаты 1-на-1 (внутренние и изолированные внешние), группы, каналы (broadcast/read-only), поиск по сообщениям, папки, голосовые и отложенные сообщения.
- Стикерпаки (свои + загрузка админом), эмодзи-пикер, GIF (локальная база), закрепление нескольких сообщений, календарь и интеграция с Exchange/Outlook (EWS + `.ics` + Почта).
- Прямые звонки 1-на-1 и групповые из чата: полноценный рингтон, экран «Принять/Отклонить», синхронизация между вкладками/устройствами, пропущенные звонки, бесшовное расширение в ВКС.
- Адаптивный Mobile WebApp (PWA + Web Push).
- **Админ-панель** (управление ролями/блокировкой пользователей, квоты хранилища и записей, журнал аудита, управление ИИ-агентами) и **Post-meeting webhooks** (`call.ended`, `recording.ready` с ретраями).
- Пилотный деплой (Docker Compose + Caddy TLS). Корпоративный SSO (OIDC/SAML/LDAP) отложен до промышленного внедрения (Production).

### Phase 3 (Фаза 2 продукта) — Desktop-клиент + Нативные мобильные приложения (iOS / Android)
- Сборка **Electron Desktop** (macOS / Windows / Linux) для нативного трея и системного аудио при показе экрана.
- Нативные клиенты (iOS / Android) на React Native / Flutter поверх существующего API + LiveKit SDK.
- Интеграция APNs VoIP Push + CallKit (iOS) и FCM + ConnectionService (Android) для нативного дозвона на заблокированный экран.

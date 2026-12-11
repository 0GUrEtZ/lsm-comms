# ADR 0003: Гибридная архитектура ИИ-агента «Плюшкин» с локализацией STT на клиентах и Heartbeat-оркестрацией

- **Статус:** Принято (2026-12-10)
- **Контекст:** Требуется внедрить корпоративного ИИ-агента **«Плюшкин»** в LSM.Comms в двух режимах:
  1. **Постобработка (`passive_notetaker`)** — локальная транскрибация записи встречи (если запись была включена) и генерация структурированного нейро-саммари в персистентный чат.
  2. **Активный режим (`active_voice`)** — риалтайм-прослушивание с детекцией имени-активатора **«Плюшкин»** (мгновенная реакция на фразу после имени), периодический **heartbeat** раз в 20–30 секунд (обновление rolling summary и решение о проактивной помощи), локальный синтез речи (TTS), соблюдение очереди речи без перебивания коллег (turn-taking & barge-in) и выполнение действий в **Jira**, **Confluence** и **LSM.Comms**.
- **Инфраструктурное ограничение:** Пилотные и продакшен-серверы LSM.Comms рассчитаны на ограниченный бюджет RAM/CPU (11–16 GiB RAM, зачастую без GPU). Декодирование и серверная риалтайм-транскрибация 10–20 одновременных аудиопотоков LiveKit на CPU перегрузит бэкенд и создаст проблемы с диаризацией говорящих.

## Принятое решение

### 1. Архитектура STT (обновлено 2026-12-11): Клиентский VAD → Серверный STT (GigaAM ONNX / OpenAI-compatible API)
- **Отказ от браузерного Whisper ONNX (`whisper-tiny`):** модель `whisper-tiny` в WASM давала неприемлемо низкое качество русского языка (~35–45% WER), требовала скачивания весов с CDN и не работала на Mobile.
- **Активный режим (Вариант 1 — Клиентский VAD → Серверный STT):**
  - На клиентах Web/Desktop выполняется только сверхлёгкий адаптивный RMS-VAD с 250 мс pre-roll буфером по **собственному включённому микрофону** участника. По окончании фразы (пауза 650 мс) клиент кодирует 16kHz 16-bit mono WAV в памяти и отправляет его на `POST /api/v1/meetings/:id/transcript/audio-chunk`.
  - На Mobile (`apps/mobile`) пользователь записывает голосовую фразу через нативный `expo-audio` и отправляет на тот же серверный STT-эндпоинт (`source: "client_mobile"`).
  - На сервере `apps/ai-agent` (`src/stt/transcriber.ts` + `scripts/stt_worker.py`) фрагмент распознаётся с ограничением параллелизма (`PLUSHKIN_STT_MAX_CONCURRENCY=2`) по цепочке:
    1. **OpenAI-compatible STT API** (`serverSttUrl` — `faster-whisper`/`speaches`, выделенный GPU-узел или внешний Whisper API), если задан URL.
    2. **Локальный GigaAM v3 E2E / v2 ONNX int8 (`onnx-asr`)** — оптимизирован под обычные CPU-серверы (4–8 vCPU AVX2 без GPU: ~0.2–0.4 с на 5-сек фразу, ~450 MiB RAM, пунктуация и регистр из коробки, автоматическая выгрузка из RAM через 10 мин простоя).
    3. **Локальный `whisper.cpp` CLI** — как опциональный локальный движок.
  - **Выигрыш на обычном CPU-сервере:**
    - **0% нагрузки CPU в тишине** (сервер не декодирует постоянные WebRTC-потоки).
    - **100% точность определения спикера** без диаризации (по JWT отправителя).
    - Единое высокое качество русского языка на **Web, Desktop и Mobile** + опциональный fallback на Web Speech API в браузере.
- **Режим постобработки (`passive_notetaker`):**
  - Во время встречи агент молчит, но сохраняет приходящие реплики.
  - При завершении записи (`recording.ready` webhook, если запись действительно включалась) `apps/ai-agent` использует тот же `transcribeMediaFile` (OpenAI-compatible API / GigaAM ONNX с нарезкой на 24-сек окна / `whisper.cpp`), объединяет с клиентскими репликами и публикует `type: "ai_summary"` с проверкой `transcriptAccess`.

### 2. Двухконтурная оркестрация: Wake-Word + Heartbeat + Turn-Taking
- **Быстрый контур (Wake-Word «Плюшкин»):**
  - Общая функция `detectWakeWord` в `@lsm/shared` распознаёт имя «Плюшкин» (включая русские склонения и латиницу `Plushkin`) как на клиенте, так и на сервере агента.
  - Фраза, идущая после имени, немедленно отправляется агенту с приоритетом `direct`, запуская LLM + tool calling (Jira / Confluence / Comms) без ожидания heartbeat.
- **Фоновый контур (Heartbeat раз в 20–30 секунд):**
  - Раз в `heartbeatIntervalSec` (по умолчанию 25 сек) при наличии новых реплик агент обновляет rolling summary встречи и оценивает, стоит ли ему вмешаться (`decision: "silent" | "speak" | "act" | "speak_and_act"`, `confidence: 0..1`).
  - Агент вступает проактивно **только** если `confidence >= proactiveConfidenceThreshold` (по умолчанию `0.78`) и его помощь действительно полезна (ответ из Confluence/Jira, создание согласованной задачи, назначение встречи).
- **Не перебивать коллег (Floor Control / Barge-in):**
  - Клиенты транслируют активных говорящих (`POST /api/v1/meetings/:id/agent/floor`).
  - Если в комнате кто-то говорит, Плюшкин переходит в статус `waiting_for_silence` и ждёт паузу (`silenceWaitMs`, по умолчанию 1.4 сек). При превышении `maxSilenceWaitMs` (9 сек) публикует ответ только в чат, не перебивая дискуссию.
  - Если человек начинает говорить во время озвучки Плюшкина, клиенты мгновенно останавливают воспроизведение (`barge_in`) и уведомляют агента.

### 3. Локальный синтезатор речи (TTS) с graceful fallback
- Сервис `apps/ai-agent` синтезирует речь локально по приоритетной цепочке:
  1. **Piper TTS** (локальный ONNX-движок, ~60 МБ RAM, русские модели `ru_RU-*` быстрее реального времени на CPU) → WAV base64.
  2. **OpenAI-compatible Local TTS** (Kokoro / Silero / OpenedAI-Speech `/v1/audio/speech`).
  3. **OS Local TTS** (`say` на macOS / `espeak-ng` на Linux).
  4. **Client Browser/Native Fallback** (`speechSynthesis` / мобильный аудиоплеер) — гарантирует работу голоса из коробки даже без установленных серверных моделей.

### 4. Универсальный LLM-роутер (в стиле Hermes и T3 Code)
- Поддержка всех основных способов подключения LLM с хранением секретов в PostgreSQL под AES-256-GCM и управлением из Админ-панели:
  - **Universal OpenAI-compatible** (Ollama, vLLM, llama.cpp, OpenAI, корпоративные прокси).
  - **OpenRouter** (спец-заголовки + цепочка fallback-моделей).
  - **ModelProxy** (маршрутизация через ModelProxy с выбором `routeProfile`, `providerHeader`, кастомных заголовков и fallback-моделей).
  - **OAuth 2.0 подписка любого провайдера** (Authorization Code + PKCE, ручной обмен кода/токена, авто-обновление `refresh_token`, пресеты для OpenAI / Anthropic / Google / Custom OAuth2 + выбор wire-протокола `openai | anthropic | gemini`).
  - **Нативные Anthropic Messages и Google Gemini**.
  - **Локальный эвристический режим (`local_heuristic`)** — детерминированный fallback без внешнего LLM для оффлайн-стендов и E2E-тестов.

### 5. Интеграция инструментов Jira, Confluence и LSM.Comms
- **Jira и Confluence:** единый клиент для **On-Premise Server / Data Center** (PAT / Basic, REST API v2 / `/rest/api`, опция `allowSelfSignedTls`) и **Atlassian Cloud** (Email + API Token, REST API v3 ADF / `/wiki/rest/api`).
- **LSM.Comms:** расширение AI Agent Connector v2 скоупированными эндпоинтами поиска сотрудников, просмотра и создания встреч, чтения/записи персистентного чата. Все вызовы инструментов логируются в `ai_agent_tool_logs` и `audit_logs`.

### 6. Динамический пул воркеров и масштабирование на несколько параллельных встреч
- Сервис `apps/ai-agent` работает как **Pool Supervisor (`src/pool-supervisor.ts`)**, управляющий изолированными дочерними процессами воркеров (`src/worker.ts` через `child_process.fork`) с индивидуальным V8-хипом и sticky-маршрутизацией (`sessionId -> workerId`, `meetingId -> workerId`).
- **Режимы масштабирования (управляются из Админ-панели в реальном времени):**
  - `auto` (Autoscaling): удерживает `minWorkers`, автоматически поднимает нового воркера при заполнении слотов или достижении порога `scaleUpUtilizationPct` (до `maxWorkers`), и мягко освобождает простаивающих пустых воркеров через `scaleDownIdleSec`.
  - `manual`: поддерживает точное число `desiredWorkers` и позволяет мгновенно нажимать `+1 Плюшкин` / `-1 воркер` / `Drain` в Админ-панели (Web/Desktop) и в мобильных настройках администратора (`apps/mobile`).
- **Защита RAM на VDS (11 GiB без swap):** контейнер `ai-agent` ограничен `mem_limit: 1024m`, а очередь постобработки записей ограничена `maxConcurrentPostProcess` (по умолчанию 2 одновременных ffmpeg/Whisper-задачи).

## Последствия
- **Плюсы:**
  - Сервер LSM.Comms остаётся лёгким (укладывается в 11–16 GiB RAM даже с активным ИИ-агентом).
  - Точная атрибуция спикеров без тяжёлой серверной диаризации.
  - Гибкость по LLM (локальные модели, OpenRouter, ModelProxy, OAuth-подписки) и по Atlassian (Server/DC и Cloud).
  - Синхронная поддержка в Web/PWA, Desktop (Electron) и Mobile (React Native).
- **Компромиссы и риски:**
  - Если у отдельного участника браузер не поддерживает Web Speech и отключён локальный Whisper WASM, его реплики в активном режиме попадут в транскрипт только через быструю текстовую команду или при постобработке серверной записи.
  - На мобильных устройствах (Expo) фоновая непрерывная локальная Whisper-транскрибация ограничена нативными возможностями ОС без кастомного C++ модуля — реализован ближайший нативный эквивалент (панель «Плюшкин» с живым транскриптом, отправкой реплик/команд, heartbeat-сводкой, floor-контролем и воспроизведением голоса).

---

## Дополнение v2 (2026-12-11): Оптимизация задержек, естественный голос, fuzzy wake-word, управление комнатой и 3-уровневая безопасность

1. **Снижение задержек и надёжность LLM:**
   - Введена отдельная быстрая модель `llmFastModel` для риалтайм wake-word ответов и Heartbeat (при сохранении `llmModel` для глубокой постобработки записей), лимит токенов (`maxTokens`) и быстрые ретраи/автоматический fallback между моделями (включая `modelproxy`) при HTTP 429/5xx.
   - Синтез речи запускается параллельно с коротким ожиданием паузы тишины (ускоренный floor wait для прямых команд), а все статусы доставляются асинхронно без блокировки пайплайна.
   - Добавлена автоматическая реанимация сессий (`GET /api/v1/connector/sessions/:sessionId/bootstrap`) при перезапуске воркера/контейнера.
2. **Естественный голос и очистка речи от символов:**
   - В `Dockerfile.ai-agent` добавлен постоянный JSONL Python-воркер (`apps/ai-agent/scripts/tts_worker.py`) с виртуальным окружением `/opt/tts-venv` (`edge-tts` + `piper-tts`) и предзагруженными русскими моделями `ru_RU-dmitri-medium` / `ru_RU-irina-medium` в `/opt/piper-models` (warm in-memory загрузка без холодного респауна CLI).
   - Цепочка TTS: `edge_neural` (`ru-RU-DmitryNeural` / `ru-RU-SvetlanaNeural`) → warm `piper` ONNX → `openai_compatible` (`ttsModel`) → OS TTS → клиентский fallback (`SpeechSynthesis` на Web/Desktop с `autoplay-policy=no-user-gesture-required`; `expo-audio` + `expo-speech` на Mobile).
   - Реализована общая санитизация `sanitizeTextForSpeech` (удаление Markdown, URL, UUID, эмодзи, кавычек и спецсимволов) и человечный системный промпт без шаблонного перечисления возможностей в каждом ответе.
   - В Админ-панель добавлен эндпоинт и UI-кнопка «Прослушать голос» (`POST /api/v1/admin/ai-config/test-tts` -> `/tts/preview`).
3. **Надёжная детекция имени-активатора (Wake-Word & Barge-In):**
   - `detectWakeWord` дополнен фонетическими алиасами (`пюшкин`, `клюшкин`, `люшкин`, `блюшкин`, `плюшкен`), нормализацией `ё -> е` и нечётким сопоставлением (`Levenshtein <= 1`) со звательной защитой от ложных срабатываний на фамилию «Пушкин».
   - Web Speech (`apps/web/src/lib/clientStt.ts`) коммитит стабильную команду по wake-word через ~950 мс с дедупликацией и сбросом на `onend`, а Whisper VAD (`SILENCE_HANGOVER_MS = 700`) использует pre-roll буфер из 3 чанков.
   - Добавлена двухшаговая активация на голое имя («Плюшкин» → 750 мс пауза → «Да, слушаю!» + 10-сек follow-up окно) и пропуск wake-word barge-in даже во время воспроизведения ответа Плюшкина (эхо-фильтр через similarity).
4. **Полное управление комнатой (`room_control`) и 3-уровневая безопасность:**
   - Расширен `AI Agent Connector v2`: 7 эндпоинтов `/api/v1/connector/sessions/:sessionId/room/*` и 10 инструментов агента (`room_get_state`, `room_recording`, `room_mute_participant`, `room_mute_all`, `room_kick_participant`, `room_set_media_permissions`, `room_lobby_action`, `room_update_settings`, `room_invite_colleague`, `room_end_meeting`) + realtime-события `meeting:recording` и `meeting:room_updated` на всех клиентах.
   - Авторитетная проверка прав на уровне `apps/api` по JWT и PostgreSQL (`meeting-security.ts` + `meeting-control.ts`), дублируемая фильтрацией инструментов и промптом в `apps/ai-agent`:
     - **`organizer`** (организатор / админ): полный доступ ко всем инструментам комнаты и интеграциям.
     - **`internal`** (внутренний сотрудник): контекстная оценка запроса агентом с логированием причины; прямой запрет (`403`) на завершение встречи и модерацию организатора/админа.
     - **`external`** (внешний гость): запрет (`403`) на все `room_*` инструменты и корпоративные инструменты/каталог (`/comms/users`, `/comms/meetings`, Jira, Confluence); разрешены только базовые общие ответы и публичные реплики в чате встречи.

---

## Дополнение v2.1 (2026-12-11): Локальные нейросетевые движки TTS (`TeraTTSv2` + `Silero v5`) и выбор голоса

1. **Единый каталог голосов и роутинг:**
   - В `packages/shared/src/tts-voices.ts` зафиксирован единый каталог голосов (`TTS_VOICE_CATALOG`, `TERATTS_V2_VOICES`, `SILERO_V5_VOICES`, `inferTtsEngineFromVoice`, `getDefaultVoiceForEngine`): `TeraTTSv2` (`ru_m5`, `ru_m1`, `ru_f1`, `ru_f2` — 44.1 кГц ONNX) и `Silero TTS v5` (`eugene`, `aidar`, `xenia`, `baya`, `kseniya` — 48 кГц CPU), а также `Piper ONNX` и `Edge Neural`.
   - `ttsEngineSchema` расширен значениями `"teratts_v2"` и `"silero_v5"`, значение `ttsVoice` по умолчанию — `"ru_m5"`. В режиме `"auto"` `synthesizer.ts` автоматически определяет целевой движок по выбранному голосу (`inferTtsEngineFromVoice`) с цепочкой оффлайн-фолбэков.
2. **Оптимизация RAM для VDS (11–16 GiB без GPU) и сжатие аудио:**
   - Форкнутые Node-воркеры `apps/ai-agent` (`PLUSHKIN_WORKER_ID`) делегируют синтез речи супервизору через внутренний loopback-прокси `POST /tts/preview` — в контейнере всегда запущен **ровно один** Python-процесс `tts_worker.py`.
   - Тяжёлые движки (`TeraTTSv2` и `Silero v5`) загружаются взаимоисключающе: при переключении один явно выгружается (`_unload_silero` / `_unload_teratts` + `gc.collect()`), а фоновый таймер выгружает неиспользуемую модель после `PLUSHKIN_TTS_IDLE_UNLOAD_SEC` (900 с). `mem_limit` для `ai-agent` повышен до `2560m`, добавлен том `lsm_tts_models:/opt/tts-models`.
   - Сырой PCM 44.1/48 кГц кодируется в памяти через `ffmpeg` в **MP3 128 kbps** (в ~6 раз компактнее WAV 48 кГц) с безопасным fallback на WAV, для `Silero v5` поддерживается регулировка скорости через фильтр `atempo`.
3. **Лицензионная прозрачность и синхронизация клиентов:**
   - В интерфейсах Web/Desktop (`AdminAiConfigTab`, `PlushkinDrawer`) и Mobile (`SettingsScreen`, `PlushkinModal`, API `/tts/preview` / `/api/v1/ai/client-settings`) отображается лицензия выбранного голоса: `TeraTTSv2` — `Open RAIL-M` (коммерческое использование разрешено с атрибуцией), `Silero v5_ru` — `CC-BY-NC` (только некоммерческое использование; для коммерческого без атрибуции используется `TeraTTSv2` или `Piper` MIT).

---

## Дополнение v2.2 (2026-12-11): Публикация голоса Плюшкина в LiveKit-комнату и запись через Egress

1. **Проблема:** ранее голос Плюшкина отправлялся только через Socket.IO (`meeting:agent_speech`) как `audioBase64` и воспроизводился локально каждым клиентом (`AgentAudioPlayer` / `MobileAgentAudioPlayer`). Внутри самой LiveKit-комнаты у Плюшкина не было WebRTC-участника и аудиотрека, поэтому серверная запись LiveKit Egress (которая пишет композитный звук/видео LiveKit-комнаты) не содержала речи Плюшкина.
2. **Архитектура доставки через LiveKit (`apps/ai-agent/src/livekit-publisher.ts`):**
   - Подключён официальный FOSS SDK `@livekit/rtc-node` (Apache-2.0); `Dockerfile.ai-agent` переведён на `node:22-bookworm-slim` в builder-стадии для совпадения нативных биндингов `linux-*-gnu`.
   - При активной сессии (`active_voice`) Плюшкин входит в LiveKit-комнату под своим `livekitIdentity` (предпочитая внутренний `LIVEKIT_HOST` вроде `ws://livekit:7880`, с fallback на `LIVEKIT_PUBLIC_URL`, режим `autoSubscribe: false` / `dynacast: false`), публикует аудиотрек `plushkin-voice` (`48 кГц` mono `AudioSource` + `TrackSource.SOURCE_MICROPHONE`) и подаёт 100 мс тишины, чтобы LiveKit Egress и SFU сразу подписались на трек.
   - Синтезированный ответ декодируется через `ffmpeg` (`48 кГц s16le` + мягкая нормализация `volume=1.45,alimiter=limit=0.95`) и стримится 20-мс кадрами (`AudioFrame`); при `bargeIn` очередь `AudioSource.clearQueue()` мгновенно сбрасывается.
   - В `GET /api/v1/connector/sessions/:sessionId/bootstrap` добавлен перевыпуск LiveKit-токена для устойчивости при реанимации сессии и переключении режима в `active_voice`.
3. **Защита от двойного эха и мьют агента во всех клиентах:**
   - В `connectorSpeechSchema` и `AgentSpeechEventDTO` добавлено поле `deliveredViaLivekit?: boolean`. Когда звук успешно опубликован в LiveKit, `audioBase64` в сокете не передаётся (`null`), а `AgentAudioPlayer` (Web/Desktop) и `MobileAgentAudioPlayer` (Mobile) пропускают локальное аудиовоспроизведение (сохраняя `lastSpokenText` и индикацию говорения для эхоподавления). При недоступности LiveKit сохраняется автоматический откат на `socket_fallback` (`audioBase64`).
   - В `apps/web/src/components/MeetingRoom.tsx` кнопка «Заглушить голос агента» (`agentVoiceMuted`) дополнительно управляет `RemoteAudioTrack.setVolume(0|1)` и отображает бейдж `ИИ` на плитке агента; в `apps/mobile/src/screens/MeetingRoomScreen.tsx` управляет `pub.setSubscribed(!agentVoiceMuted)` на аудиотреках участника с `agent:` / `isAiAgent`.

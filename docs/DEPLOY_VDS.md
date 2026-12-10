# Пилотное и Production-развертывание LSM.Comms (Docker Compose + Caddy TLS)

**Русский** | [English](DEPLOY_VDS.en.md)

Этот документ описывает развертывание **LSM.Comms** на Linux-сервере с Docker и внешним reverse proxy (Caddy). Сайзинг серверов, матрица фаервола и план горизонтального масштабирования описаны в [docs/PRODUCTION_INFRA_REQUEST.md](PRODUCTION_INFRA_REQUEST.md).

## 1. Подготовка DNS и портов

Создайте 2 A-записи на IP сервера (например):
- `comms.<your-domain>` — Web-клиент, REST API, Socket.IO, PWA
- `rtc.<your-domain>` — LiveKit SFU WebSocket (`wss://rtc.<your-domain>`)

Откройте в фаерволе:
- `80/tcp`, `443/tcp+udp` — Caddy (TLS + HTTP/3)
- `7881/tcp` — WebRTC over TCP fallback
- `7882/udp` — WebRTC media UDP mux
- `3478/udp` — LiveKit STUN/TURN UDP

## 2. Подготовка секретов и конфигов на сервере

```bash
# 1. Создать .env с уникальными production-секретами
cp .env.example .env
# Задайте случайные значения для:
#   JWT_SECRET, EXCHANGE_ENCRYPTION_KEY, POSTGRES_PASSWORD,
#   S3_ACCESS_KEY, S3_SECRET_KEY, LIVEKIT_API_KEY, LIVEKIT_API_SECRET
#   WEB_URL=https://comms.<your-domain>
#   API_PUBLIC_URL=https://comms.<your-domain>
#   LIVEKIT_PUBLIC_URL=wss://rtc.<your-domain>

# 2. Создать production-конфиги LiveKit и SeaweedFS из шаблонов
cp infra/livekit/livekit.prod.yaml.example infra/livekit/livekit.prod.yaml
cp infra/livekit/egress.prod.yaml.example infra/livekit/egress.prod.yaml
cp infra/seaweedfs/s3.config.json infra/seaweedfs/s3.prod.config.json
# Обновите ключи и домен в этих файлах в соответствии с .env
```

> **Безопасность:** `NODE_ENV=production` в `apps/api/src/env.ts` принудительно запрещает запуск с dev-секретами по умолчанию.

## 3. Сборка, миграция БД и запуск

```bash
# Запуск базового пилотного стека (без тяжелого видеокодирования Egress):
docker compose -f docker-compose.prod.yml up -d --build

# Применение схемы БД (одноразово при деплое / обновлении):
docker compose -f docker-compose.prod.yml exec api pnpm --filter @lsm/api db:push

# Опционально: включить серверную запись (рекомендуется на пилоте разрешать audio_only в Админ-панели):
docker compose -f docker-compose.prod.yml --profile recording up -d
```

## 4. Настройка Caddy

Добавьте блоки из [`infra/caddy/Caddyfile.example`](../infra/caddy/Caddyfile.example) в `Caddyfile` на сервере (подставив свои поддомены) и перезагрузите Caddy (`caddy reload`).

## 5. Первичная настройка после запуска

1. Откройте `https://comms.<your-domain>` и зарегистрируйте первого пользователя — он автоматически получит роль `admin`.
2. Перейдите в **Админ-панель → Квоты и политики**:
   - Для пилота на сервере с ограниченным диском/RAM задайте глобальную квоту (например `10–15 ГБ`) и при необходимости отключите видеозапись (`audio_video`), оставив легкую аудиозапись (`audio_only`).
3. Проверьте `https://comms.<your-domain>/api/v1/push/vapid-public-key` (PWA Web Push заработает автоматически по HTTPS).

## 6. Сборка и публикация релизов Desktop и Android (Self-Hosted Release Hub)

Платформа включает встроенный Release Hub для распространения обновлений с проверкой `SHA-256` без зависимости от внешних сторов:

```bash
# 1. Поднять версию в манифестах Desktop и Android
pnpm version:bump 0.2.0

# 2. Собрать Desktop-дистрибутивы (macOS arm64 DMG / Windows x64 NSIS & Portable)
npm --prefix apps/desktop run pack:mac
npm --prefix apps/desktop run pack:win

# 3. Собрать подписанный Android APK (стабильный pilot keystore создаётся в ~/.lsm-comms/)
npm --prefix apps/mobile run build:android

# 4. Опубликовать релизы на сервер LSM.Comms (или загрузить через Админ-панель → Релизы)
pnpm release:publish
```

## 7. Автодеплой при пуше в `main` (systemd-поллер без GitHub Actions)

Для автоматического обновления сборки на сервере при каждом пуше в `main` используется локальный `systemd`-таймер на VDS (`infra/deploy/`), опрашивающий репозиторий каждые 60 секунд через **read-only GitHub Deploy Key** — без GitHub Actions и без открытия входящих вебхуков.

1. **Подготовьте каталоги и read-only Deploy Key на сервере:**
   ```bash
   sudo mkdir -p /var/lib/lsm-comms-autodeploy/{bin,ssh,state,repo,docker}
   sudo chown -R <deploy-user>:<deploy-user> /var/lib/lsm-comms-autodeploy
   chmod 700 /var/lib/lsm-comms-autodeploy/ssh

   ssh-keygen -t ed25519 -N "" -C "lsm-comms-vds-autodeploy" -f /var/lib/lsm-comms-autodeploy/ssh/id_ed25519
   ssh-keyscan -t ed25519 github.com > /var/lib/lsm-comms-autodeploy/ssh/known_hosts
   ```
   Добавьте содержимое `/var/lib/lsm-comms-autodeploy/ssh/id_ed25519.pub` в **Settings → Deploy keys** репозитория без права записи (`read-only`).

2. **Настройте конфиг и скрипты:**
   ```bash
   cp infra/deploy/autodeploy.env.example /var/lib/lsm-comms-autodeploy/config.env
   chmod 600 /var/lib/lsm-comms-autodeploy/config.env
   # Заполните REPO_URL=git@github.com:<org>/<repo>.git и HEALTHCHECK_URL=https://comms.<your-domain>/api/v1/auth/providers

   install -m 755 infra/deploy/autodeploy.sh infra/deploy/deploy-local.sh /var/lib/lsm-comms-autodeploy/bin/
   install -m 644 infra/deploy/rsync-exclude /var/lib/lsm-comms-autodeploy/bin/
   ```

3. **Установите `systemd`-юниты:**
   Скопируйте шаблоны из `infra/deploy/systemd/` в `/etc/systemd/system/` (подставив `<deploy-user>`), затем включите таймер:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now lsm-comms-autodeploy.timer
   ```

4. **Ручной запуск и проверка логов:**
   ```bash
   # Запустить внеплановую проверку/деплой вручную:
   sudo systemctl start lsm-comms-autodeploy.service

   # Посмотреть статус таймера и логи:
   systemctl list-timers lsm-comms-autodeploy.timer --no-pager
   journalctl -u lsm-comms-autodeploy.service -n 100 --no-pager
   ```

При обновлении `autodeploy.sh` переносит изменения в `/opt/lsm-comms`, сохраняя `.env`, `docker-compose.override.yml` и production-конфиги (`infra/deploy/rsync-exclude`), а `deploy-local.sh` пересобирает и перезапускает только `api` (после `db:push` и проверки `/health` + `APP_REVISION`) и `web` (`--force-recreate`), не затрагивая `postgres`, `redis`, `seaweedfs`, `livekit` и `livekit-egress`.

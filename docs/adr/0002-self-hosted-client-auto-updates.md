# ADR-0002: Полностью автономный (Self-Hosted) механизм автообновления клиентов

- **Статус:** Accepted (утверждено 2026-12-10)
- **Дата:** 2026-12-10
- **Связанные документы:** [docs/SPEC.md](../SPEC.md), [ADR-0001](./0001-composable-foss-architecture.md)

## Контекст

Для пилотной и промышленной эксплуатации корпоративной платформы **LSM.Comms** необходим единый механизм доставки обновлений на клиентские устройства:
- **Desktop:** macOS (`arm64` / `x64` `.dmg`, `.zip`) и Windows (`x64` NSIS Setup и Portable `.exe`);
- **Mobile:** Android (`arm64-v8a` `.apk`).

Корпоративные требования накладывают строгие ограничения:
1. Отсутствие зависимости от внешних проприетарных/облачных сервисов (GitHub Releases, Google Play, Microsoft Store, SaaS-обновляторы вроде Expo EAS Update) — решение должно работать внутри закрытого корпоративного контура (on-premise / air-gap).
2. Поддержка уже существующих неподписанных пилотных сборок macOS/Windows (которые нельзя бесшовно обновить встроенным `electron-updater`/Squirrel.Mac из-за требований Apple Code Signing + Notarization) с плавным переходом на подписанный канал в Production.
3. Неизменность криптографической подписи Android APK между релизами, иначе Android запретит обновление поверх установленного приложения.
4. Централизованный контроль администратором: публикация релизов, пометка критических обновлений (`mandatory` и `minSupportedVersion`), аудит действий и мгновенный откат (`isActive = false`).

## Рассмотренные варианты

1. **Только `electron-updater` + GitHub Releases / ручной nginx-каталог и обновление Android вручную:**
   - Ломает автономность (привязка к GitHub), не работает на macOS без Apple Developer ID подписи/нотаризации, не решает задачу централизованного обновления Android APK и не даёт единого UI в Админ-панели.
2. **Внешний сервер обновлений (Nucleus / Hazel / MinIO + ручные JSON-файлы):**
   - Требует отдельного сервиса, отдельной авторизации и ручной синхронизации метаданных с S3.
3. **Встроенный Self-Hosted Release Hub внутри `apps/api` + SeaweedFS S3 + нативные клиентские модули проверки/установки:**
   - Метаданные релизов (`client_releases`), правила обязательности и журнал аудита живут в PostgreSQL, сами бинарники стримятся в/из S3 (SeaweedFS) без буферизации в RAM;
   - Desktop и Android проверяют свой подключённый сервер (`serverUrl/api/v1/updates/check`) — обновления автоматически привязаны к выбранному окружению (пилот или прод);
   - Дополнительно предоставляются YAML-эндпоинты `/api/v1/updates/electron/:channel/latest*.yml` для нативной совместимости со стандартным `electron-updater` при подключении Code Signing сертификатов в Production.

## Решение

Выбрать **Вариант 3 (Self-Hosted Release Hub внутри LSM.Comms)**:

1. **Серверная часть (`apps/api` + SeaweedFS S3 + Nginx):**
   - Таблица `client_releases` в PostgreSQL с поддержкой платформ (`desktop_mac_arm64`, `desktop_mac_x64`, `desktop_win_x64`, `desktop_win_portable`, `android_arm64`, `android_universal`) и каналов (`stable`, `beta`).
   - Потоковая загрузка релизов через временный файл с подсчётом `SHA-256` (hex) и `SHA-512` (base64), последующей потоковой отправкой в SeaweedFS S3 и потоковой выдачей клиентам с поддержкой `HTTP Range (206)` и заголовком `X-Checksum-SHA256`.
   - Публичные эндпоинты проверки (`/api/v1/updates/check`, `/api/v1/updates/latest`, `/api/v1/updates/download/:id/:fileName`, `/api/v1/updates/electron/:channel/latest*.yml`) и защищённые правами `admin` маршруты управления (`/api/v1/admin/releases`) с записью в `audit_logs`.
   - Вкладки «Обновления клиентов» в Админ-панели и CLI-инструменты `pnpm release:bump` / `pnpm release:publish`.

2. **Desktop-клиент (`apps/desktop`):**
   - Гибридный self-hosted модуль `updater.ts` + изолированное окно `updater.html`:
     - Фоновая проверка с сервера + ручная проверка из меню/трея/веб-моста `window.lsmDesktop`.
     - Потоковое скачивание в `userData/updates/` со строгой проверкой происхождения URL (`serverUrl.origin`) и обязательной сверкой `SHA-256` (битый/подменённый файл удаляется).
     - Установка: на **macOS** при наличии `.app` вне `/Volumes/` и прав записи выполняется атомарная подмена `.app`-бандла через отсоединяемый shell-скрипт из смонтированного проверенного DMG (с резервной копией для отката) и перезапуск; в read-only окружении открывается проверенный DMG; на **Windows NSIS** запускается проверенный установщик и текущее приложение закрывается; для **Portable** открывается папка с проверенным EXE.

3. **Мобильный клиент (`apps/mobile`):**
   - Expo Config Plugin `plugins/withAndroidUpdater.js` генерирует:
     - Нативный Kotlin-модуль `LsmUpdaterModule` (версия приложения, проверка права `canRequestPackageInstalls`, открытие системных настроек `ACTION_MANAGE_UNKNOWN_APP_SOURCES`, потоковое скачивание APK с буфером 64 КБ и расчётом `SHA-256`, установка через `FileProvider` и `Intent.ACTION_VIEW` с `REQUEST_INSTALL_PACKAGES`).
     - Release signing config в `build.gradle`, читающий переменные `LSM_ANDROID_KEYSTORE_*`.
   - Скрипт `build-android-apk.mjs` хранит постоянный пилотный keystore вне git (`~/.lsm-comms/android-pilot.keystore`, права `0600`), обеспечивая неизменную подпись всех сборок.

## Последствия

### Плюсы
- 100% FOSS и автономность: работает на VDS и в закрытом корпоративном контуре без внешних API.
- Безопасность доставки: проверка `SHA-256` на стороне каждого клиента, валидация origin, RBAC `admin` + аудит публикаций и откатов.
- Единый UX и простота релизного цикла: `pnpm release:bump X.Y.Z` → сборка артефактов → `pnpm release:publish` (или загрузка через браузер в Админ-панели).
- Совместимость со следующими этапами Production (YAML-эндпоинты уже готовы под подписанный `electron-updater`).

### Минусы и ограничения
- На неподписанном macOS `.app` при подмене бандла пользователю может потребоваться повторно выдать разрешение Screen Recording (ограничение macOS TCC при смене бинарника без постоянного Apple Developer ID / Ad-hoc identity). После получения сертификата Apple Developer ID в Production рекомендуется переключить Electron-сборку на штатный `electron-updater` с уже реализованным `/api/v1/updates/electron/:channel/latest-mac.yml`.
- На Android для первой автоустановки внутри приложения пользователь один раз разрешает установку из данного источника («Установка неизвестных приложений»); при обновлении со старой версии, подписанной `debug.keystore`, на новую сборку с `android-pilot.keystore` потребуется однократно переустановить APK вручную.

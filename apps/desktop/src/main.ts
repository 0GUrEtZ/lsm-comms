import fs from "node:fs";
import path from "node:path";
import {
  app,
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  screen,
  session,
  shell,
  Tray,
  type DesktopCapturerSource,
  type MenuItemConstructorOptions,
} from "electron";
import {
  DEFAULT_SERVER_URL,
  loadConfig,
  normalizeDesktopTheme,
  normalizeServerUrl,
  saveConfig,
  validateBoundsForDisplays,
  type DesktopConfig,
  type DesktopTheme,
  type WindowBounds,
} from "./config";
import { createDesktopUpdater, type UpdaterReleaseInfo, type UpdaterState } from "./updater";

declare const __APP_VERSION__: string;

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.1.0";

if (process.env.LSM_TEST_USER_DATA_DIR) {
  app.setPath("userData", process.env.LSM_TEST_USER_DATA_DIR);
}

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

app.setName("LSM.Comms");
if (process.platform === "win32") {
  app.setAppUserModelId("dev.countryclub.lsmcomms.desktop");
}
if (!process.env.LSM_TEST_USER_DATA_DIR) {
  app.setAsDefaultProtocolClient("lsmcomms");
}

let config: DesktopConfig | null = null;
let mainWindow: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
let updaterWindow: BrowserWindow | null = null;
let pickerWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let lastLoadError: string | null = null;
let currentUnreadCount = 0;
let updater: ReturnType<typeof createDesktopUpdater> | null = null;
let pendingDeepLinkUrl: string | null = null;
let activeCallPowerSaveId: number | null = null;
let isCallActive = false;
let boundsPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingWindowBounds: WindowBounds | null = null;

// Retain active OS notifications until close/click/failed so V8 GC never drops listeners prematurely
const activeNotifications = new Set<Notification>();
const incomingCallNotifications = new Set<Notification>();

interface ScreenSourcesFetchResult {
  sources: DesktopCapturerSource[];
  permissionError: string | null;
}

interface PendingScreenPick {
  sources: DesktopCapturerSource[];
  permissionError: string | null;
  initialFetchPromise: Promise<ScreenSourcesFetchResult> | null;
  resolve: (result: { video?: DesktopCapturerSource; audio?: "loopback" }) => void;
}
let pendingScreenPick: PendingScreenPick | null = null;

function getActiveTheme(): DesktopTheme {
  if (config?.theme === "light" || config?.theme === "dark") {
    return config.theme;
  }
  return nativeTheme.themeSource === "light" ? "light" : "dark";
}

function getThemeBackgroundColor(theme: DesktopTheme = getActiveTheme()): string {
  return theme === "light" ? "#f1f5f9" : "#0e1621";
}

/**
 * Reveal a BrowserWindow once its first frame has painted to prevent a white flash.
 */
function showWhenReady(win: BrowserWindow): void {
  win.once("ready-to-show", () => {
    if (!win.isDestroyed()) {
      win.show();
    }
  });
}

/**
 * Sync Electron's nativeTheme, persisted config, window background colors,
 * and any open native modal dialogs with the chosen UI theme.
 */
function applyDesktopTheme(rawTheme: unknown): void {
  const nextTheme: DesktopTheme = normalizeDesktopTheme(rawTheme);
  nativeTheme.themeSource = nextTheme;

  const baseConfig = config ?? loadConfig();
  if (baseConfig.theme !== nextTheme) {
    config = { ...baseConfig, theme: nextTheme };
    try {
      saveConfig(config);
    } catch {
      // Ignore transient disk write errors
    }
  }

  const bg = getThemeBackgroundColor(nextTheme);
  for (const win of [mainWindow, settingsWindow, updaterWindow, pickerWindow]) {
    if (win && !win.isDestroyed()) {
      win.setBackgroundColor(bg);
    }
  }
  for (const modalWin of [settingsWindow, updaterWindow, pickerWindow]) {
    if (modalWin && !modalWin.isDestroyed()) {
      void modalWin.webContents
        .executeJavaScript(
          `window.__lsmApplyTheme && window.__lsmApplyTheme(${JSON.stringify(nextTheme)})`,
        )
        .catch(() => {});
    }
  }
}

function resolveBuildAsset(fileName: string): string | null {
  const candidates = [
    path.join(__dirname, "..", "build", fileName),
    path.join(process.resourcesPath || "", "build", fileName),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getActiveServerUrl(): string {
  return config?.serverUrl || DEFAULT_SERVER_URL;
}

function getActiveOrigin(): string {
  try {
    return new URL(getActiveServerUrl()).origin;
  } catch {
    return DEFAULT_SERVER_URL;
  }
}

function isAllowedOrigin(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "file:") return true;
    return parsed.origin === getActiveOrigin();
  } catch {
    return false;
  }
}

function mapDeepLinkToServerPath(deepLinkUrl: string): string | null {
  try {
    const parsed = new URL(deepLinkUrl);
    if (parsed.protocol !== "lsmcomms:") return null;
    const hostPart = parsed.hostname ? `/${parsed.hostname}` : "";
    const pathPart = parsed.pathname === "/" ? "" : parsed.pathname;
    const targetPath = `${hostPart}${pathPart}${parsed.search}${parsed.hash}` || "/";
    return `${getActiveOrigin()}${targetPath.startsWith("/") ? targetPath : `/${targetPath}`}`;
  } catch {
    return null;
  }
}

function loadMainServerUrl(targetUrl?: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  lastLoadError = null;
  const dest = targetUrl || getActiveServerUrl();
  void mainWindow.loadURL(dest);
}

/**
 * Show an OS notification and retain its reference until click, close, or failure.
 */
function showTrackedNotification(
  options: Electron.NotificationConstructorOptions,
  handlers?: { isIncomingCall?: boolean; onClick?: () => void },
): Notification | null {
  if (!Notification.isSupported()) return null;
  const notif = new Notification(options);
  activeNotifications.add(notif);
  if (handlers?.isIncomingCall) {
    incomingCallNotifications.add(notif);
  }

  const cleanup = () => {
    activeNotifications.delete(notif);
    incomingCallNotifications.delete(notif);
  };

  notif.on("click", () => {
    cleanup();
    handlers?.onClick?.();
  });
  notif.on("close", () => {
    cleanup();
  });
  notif.on("failed", () => {
    cleanup();
  });

  notif.show();
  return notif;
}

/**
 * Clear main window flash state and close any active incoming-call notifications.
 */
function dismissIncomingCallIndicators(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.flashFrame(false);
  }
  for (const notif of Array.from(incomingCallNotifications)) {
    incomingCallNotifications.delete(notif);
    activeNotifications.delete(notif);
    try {
      notif.close();
    } catch {
      // Ignore if OS notification was already dismissed
    }
  }
}

/**
 * Keep display awake and disable renderer background throttling only while a call is active.
 */
function setCallActiveState(active: boolean): void {
  isCallActive = active;
  if (active) {
    if (activeCallPowerSaveId === null || !powerSaveBlocker.isStarted(activeCallPowerSaveId)) {
      activeCallPowerSaveId = powerSaveBlocker.start("prevent-display-sleep");
    }
  } else if (activeCallPowerSaveId !== null) {
    if (powerSaveBlocker.isStarted(activeCallPowerSaveId)) {
      powerSaveBlocker.stop(activeCallPowerSaveId);
    }
    activeCallPowerSaveId = null;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.setBackgroundThrottling(!active);
  }
}

/**
 * Flush any debounced window bounds change to config.json immediately.
 */
function flushPersistBounds(): void {
  if (boundsPersistTimer) {
    clearTimeout(boundsPersistTimer);
    boundsPersistTimer = null;
  }
  if (!pendingWindowBounds || !config) {
    return;
  }
  config = {
    ...config,
    windowBounds: pendingWindowBounds,
  };
  pendingWindowBounds = null;
  try {
    saveConfig(config);
  } catch {
    // Ignore transient disk write errors during window move/close
  }
}

function showConnectErrorPage(errorDesc: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  lastLoadError = errorDesc;
  const htmlPath = path.join(__dirname, "ui", "connect.html");
  void mainWindow.loadFile(htmlPath, {
    query: { mode: "error", theme: getActiveTheme() },
  });
}

function openServerSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 500,
    height: 460,
    show: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: Boolean(mainWindow && !mainWindow.isDestroyed()),
    backgroundColor: getThemeBackgroundColor(),
    title: "Подключение к серверу — LSM.Comms",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "connect-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  showWhenReady(settingsWindow);
  const htmlPath = path.join(__dirname, "ui", "connect.html");
  void settingsWindow.loadFile(htmlPath, {
    query: { mode: "settings", theme: getActiveTheme() },
  });
  settingsWindow.on("closed", () => {
    settingsWindow = null;
  });
}

function openUpdaterWindow(): void {
  if (updaterWindow && !updaterWindow.isDestroyed()) {
    updaterWindow.show();
    updaterWindow.focus();
    return;
  }

  updaterWindow = new BrowserWindow({
    width: 520,
    height: 480,
    show: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: Boolean(mainWindow && !mainWindow.isDestroyed()),
    backgroundColor: getThemeBackgroundColor(),
    title: "Обновление LSM.Comms",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "updater-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  showWhenReady(updaterWindow);
  const htmlPath = path.join(__dirname, "ui", "updater.html");
  void updaterWindow.loadFile(htmlPath, {
    query: { theme: getActiveTheme() },
  });
  updaterWindow.on("close", (event) => {
    if (!isQuitting && updater?.getState().mandatory) {
      event.preventDefault();
    }
  });
  updaterWindow.on("closed", () => {
    updaterWindow = null;
  });
}

function broadcastUpdaterState(state: UpdaterState): void {
  if (updaterWindow && !updaterWindow.isDestroyed()) {
    updaterWindow.webContents.send("desktop:updater-state", state);
  }
}

function notifyUpdateAvailable(release: UpdaterReleaseInfo, mandatory: boolean): void {
  showTrackedNotification(
    {
      title: mandatory
        ? `Обязательное обновление LSM.Comms v${release.version}`
        : `Доступно обновление LSM.Comms v${release.version}`,
      body: release.releaseNotes
        ? release.releaseNotes.slice(0, 140)
        : "Нажмите, чтобы скачать и установить обновление.",
    },
    {
      onClick: () => {
        focusMainWindow();
        openUpdaterWindow();
      },
    },
  );
}

function resolvePendingPick(result: { video?: DesktopCapturerSource; audio?: "loopback" }): void {
  if (!pendingScreenPick) return;
  const { resolve } = pendingScreenPick;
  pendingScreenPick = null;
  resolve(result);
}

/**
 * Enumerate available screens and application windows for the screen picker dialog.
 */
async function fetchScreenSources(): Promise<ScreenSourcesFetchResult> {
  let sources: DesktopCapturerSource[] = [];
  let permissionError: string | null = null;

  try {
    sources = await desktopCapturer.getSources({
      types: ["screen", "window"],
      thumbnailSize: { width: 360, height: 210 },
      fetchWindowIcons: true,
    });
  } catch (err) {
    try {
      sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: 360, height: 210 },
      });
    } catch (screenErr) {
      permissionError =
        screenErr instanceof Error
          ? screenErr.message
          : err instanceof Error
            ? err.message
            : "Не удалось получить список экранов";
    }
  }

  return { sources, permissionError };
}

async function openScreenPickerDialog(): Promise<{
  video?: DesktopCapturerSource;
  audio?: "loopback";
}> {
  if (pickerWindow && !pickerWindow.isDestroyed()) {
    pickerWindow.close();
  }
  resolvePendingPick({});

  // Kick off enumeration in parallel with window creation so shimmer loading renders immediately
  const initialFetchPromise = fetchScreenSources();

  return new Promise((resolve) => {
    pendingScreenPick = {
      sources: [],
      permissionError: null,
      initialFetchPromise,
      resolve,
    };

    pickerWindow = new BrowserWindow({
      width: 760,
      height: 560,
      minWidth: 620,
      minHeight: 440,
      show: false,
      parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
      modal: Boolean(mainWindow && !mainWindow.isDestroyed()),
      backgroundColor: getThemeBackgroundColor(),
      title: "Выбор экрана или окна для показа",
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, "picker-preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    showWhenReady(pickerWindow);
    const htmlPath = path.join(__dirname, "ui", "screen-picker.html");
    void pickerWindow.loadFile(htmlPath, {
      query: { theme: getActiveTheme() },
    });

    pickerWindow.on("closed", () => {
      pickerWindow = null;
      resolvePendingPick({});
    });
  });
}

function updateUnreadBadge(count: number): void {
  currentUnreadCount = Math.max(0, Math.floor(count));
  if (process.platform === "darwin") {
    app.dock?.setBadge(currentUnreadCount > 0 ? String(currentUnreadCount) : "");
  }
  try {
    app.setBadgeCount(currentUnreadCount);
  } catch {
    // Ignore on platforms where setBadgeCount is unsupported
  }
  if (tray && !tray.isDestroyed()) {
    tray.setToolTip(
      currentUnreadCount > 0
        ? `LSM.Comms — непрочитанных: ${currentUnreadCount}`
        : `LSM.Comms (${getActiveServerUrl()})`,
    );
  }
}

function focusMainWindow(): void {
  if (!app.isReady() || !config) {
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function setupTray(): void {
  const iconFile =
    process.platform === "darwin"
      ? resolveBuildAsset("tray-mac.png") || resolveBuildAsset("tray.png")
      : resolveBuildAsset("tray.png") || resolveBuildAsset("icon.png");

  const image = iconFile
    ? nativeImage.createFromPath(iconFile)
    : nativeImage.createEmpty();

  tray = new Tray(image);
  tray.setToolTip(`LSM.Comms (${getActiveServerUrl()})`);

  const contextMenu = Menu.buildFromTemplate([
    {
      label: "Открыть LSM.Comms",
      click: () => focusMainWindow(),
    },
    {
      label: "Сменить сервер…",
      click: () => {
        focusMainWindow();
        openServerSettingsWindow();
      },
    },
    {
      label: "Проверить обновления…",
      click: () => {
        focusMainWindow();
        openUpdaterWindow();
        void updater?.checkForUpdates({ silent: false });
      },
    },
    {
      label: "Перезагрузить страницу",
      click: () => {
        focusMainWindow();
        loadMainServerUrl();
      },
    },
    { type: "separator" },
    {
      label: "Выйти",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);
  tray.on("click", () => focusMainWindow());
  tray.on("double-click", () => focusMainWindow());
}

function setupApplicationMenu(): void {
  const isMac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const, label: "О LSM.Comms" },
              { type: "separator" as const },
              {
                label: "Настройки сервера…",
                accelerator: "CmdOrCtrl+,",
                click: () => openServerSettingsWindow(),
              },
              {
                label: "Проверить обновления…",
                click: () => {
                  openUpdaterWindow();
                  void updater?.checkForUpdates({ silent: false });
                },
              },
              { type: "separator" as const },
              { role: "hide" as const, label: "Скрыть" },
              { role: "hideOthers" as const, label: "Скрыть остальные" },
              { role: "unhide" as const, label: "Показать все" },
              { type: "separator" as const },
              {
                label: "Выйти из LSM.Comms",
                accelerator: "CmdOrCtrl+Q",
                click: () => {
                  isQuitting = true;
                  app.quit();
                },
              },
            ],
          },
        ]
      : []),
    {
      label: "Файл",
      submenu: [
        {
          label: "Настройки сервера…",
          accelerator: "CmdOrCtrl+,",
          click: () => openServerSettingsWindow(),
        },
        {
          label: "Проверить обновления…",
          click: () => {
            openUpdaterWindow();
            void updater?.checkForUpdates({ silent: false });
          },
        },
        { type: "separator" },
        isMac
          ? { role: "close", label: "Скрыть окно" }
          : {
              label: "Выход",
              accelerator: "Alt+F4",
              click: () => {
                isQuitting = true;
                app.quit();
              },
            },
      ],
    },
    {
      label: "Правка",
      submenu: [
        { role: "undo", label: "Отменить" },
        { role: "redo", label: "Повторить" },
        { type: "separator" },
        { role: "cut", label: "Вырезать" },
        { role: "copy", label: "Копировать" },
        { role: "paste", label: "Вставить" },
        { role: "selectAll", label: "Выделить всё" },
      ],
    },
    {
      label: "Вид",
      submenu: [
        {
          label: "Перезагрузить",
          accelerator: "CmdOrCtrl+R",
          click: () => loadMainServerUrl(),
        },
        { role: "toggleDevTools", label: "Инструменты разработчика" },
        { type: "separator" },
        { role: "resetZoom", label: "Сбросить масштаб" },
        { role: "zoomIn", label: "Увеличить" },
        { role: "zoomOut", label: "Уменьшить" },
        { type: "separator" },
        { role: "togglefullscreen", label: "Полноэкранный режим" },
      ],
    },
    {
      label: "Окно",
      submenu: [
        { role: "minimize", label: "Свернуть" },
        { role: "zoom", label: "Масштаб" },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function setupPermissionsAndMedia(): void {
  const allowedPermissions = new Set([
    "media",
    "display-capture",
    "notifications",
    "audioCapture",
    "speaker-selection",
    "speech-recognition",
    "clipboard-read",
    "clipboard-sanitized-write",
    "fullscreen",
    "pointerLock",
  ]);

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    const reqOrigin = details.requestingUrl || _webContents.getURL();
    if (allowedPermissions.has(permission) && isAllowedOrigin(reqOrigin)) {
      callback(true);
      return;
    }
    callback(false);
  });

  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    if (!allowedPermissions.has(permission)) return false;
    return isAllowedOrigin(requestingOrigin || _webContents?.getURL());
  });

  session.defaultSession.setDisplayMediaRequestHandler(
    async (_request, callback) => {
      try {
        const picked = await openScreenPickerDialog();
        if (!picked.video) {
          callback({});
          return;
        }
        callback({
          video: picked.video,
          ...(picked.audio ? { audio: picked.audio } : {}),
        });
      } catch {
        callback({});
      }
    },
    { useSystemPicker: false },
  );
}

function createMainWindow(): void {
  if (!app.isReady() || !config) {
    return;
  }

  const validatedBounds = validateBoundsForDisplays(
    config.windowBounds,
    screen.getAllDisplays(),
    screen.getPrimaryDisplay(),
  );
  config = {
    ...config,
    windowBounds: validatedBounds,
  };

  const iconPath = resolveBuildAsset("icon.png");

  mainWindow = new BrowserWindow({
    width: validatedBounds.width,
    height: validatedBounds.height,
    ...(validatedBounds.x !== undefined ? { x: validatedBounds.x } : {}),
    ...(validatedBounds.y !== undefined ? { y: validatedBounds.y } : {}),
    minWidth: 960,
    minHeight: 620,
    show: false,
    backgroundColor: getThemeBackgroundColor(),
    title: "LSM.Comms",
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: !isCallActive,
    },
  });

  showWhenReady(mainWindow);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedOrigin(url)) {
      return { action: "allow" };
    }
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (details) => {
    const targetUrl = details.url;
    let allowed = false;
    try {
      const parsed = new URL(targetUrl);
      if (parsed.origin === getActiveOrigin()) {
        allowed = true;
      } else if (parsed.protocol === "file:") {
        const currentUrl = mainWindow?.webContents.getURL() || "";
        allowed = currentUrl.startsWith("file://");
      }
    } catch {
      allowed = false;
    }
    if (allowed) {
      return;
    }
    details.preventDefault();
    if (/^https?:\/\//i.test(targetUrl)) {
      void shell.openExternal(targetUrl);
    }
  });

  mainWindow.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      // Ignore ERR_ABORTED (-3) caused by intentional navigation
      if (errorCode === -3) return;
      if (validatedURL.startsWith("file://")) return;
      showConnectErrorPage(`${errorDescription} (код ${errorCode})`);
    },
  );

  mainWindow.webContents.on("render-process-gone", () => {
    setCallActiveState(false);
  });

  const schedulePersistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized() || !config) {
      return;
    }
    const b = mainWindow.getBounds();
    pendingWindowBounds = {
      width: b.width,
      height: b.height,
      x: b.x,
      y: b.y,
    };
    if (boundsPersistTimer) {
      clearTimeout(boundsPersistTimer);
    }
    boundsPersistTimer = setTimeout(() => {
      boundsPersistTimer = null;
      flushPersistBounds();
    }, 300);
  };

  mainWindow.on("resize", schedulePersistBounds);
  mainWindow.on("move", schedulePersistBounds);

  mainWindow.on("close", (event) => {
    flushPersistBounds();
    if (!isQuitting && config?.minimizeToTray && !process.env.LSM_TEST_USER_DATA_DIR) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on("closed", () => {
    if (boundsPersistTimer) {
      clearTimeout(boundsPersistTimer);
      boundsPersistTimer = null;
    }
    pendingWindowBounds = null;
    setCallActiveState(false);
    mainWindow = null;
  });

  const deepLinkArg =
    pendingDeepLinkUrl || process.argv.find((arg) => arg.startsWith("lsmcomms://")) || null;
  pendingDeepLinkUrl = null;
  const initialUrl = deepLinkArg ? mapDeepLinkToServerPath(deepLinkArg) : null;
  loadMainServerUrl(initialUrl || config.serverUrl);
}

function registerIpcHandlers(): void {
  ipcMain.handle("desktop:get-info", () => ({
    version: APP_VERSION,
    platform: process.platform,
    serverUrl: getActiveServerUrl(),
  }));

  ipcMain.on("desktop:set-unread-count", (_event, count: unknown) => {
    if (typeof count === "number") {
      updateUnreadBadge(count);
    }
  });

  ipcMain.on("desktop:set-call-active", (_event, active: unknown) => {
    setCallActiveState(Boolean(active));
  });

  ipcMain.on("desktop:set-theme", (_event, theme: unknown) => {
    applyDesktopTheme(theme);
  });

  ipcMain.on("desktop:dismiss-incoming-call", () => {
    dismissIncomingCallIndicators();
  });

  ipcMain.on("desktop:notify-incoming-call", (_event, payload: unknown) => {
    if (!payload || typeof payload !== "object") return;
    const p = payload as {
      callerName?: unknown;
      withVideo?: unknown;
      callKind?: unknown;
      conversationTitle?: unknown;
    };
    const callerName = typeof p.callerName === "string" ? p.callerName : "Коллега";
    const withVideo = Boolean(p.withVideo);
    const isMeeting = p.callKind === "meeting";
    const conversationTitle =
      typeof p.conversationTitle === "string" ? p.conversationTitle.trim() : "";

    focusMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.flashFrame(true);
    }
    if (process.platform === "darwin") {
      app.dock?.bounce("critical");
    }
    showTrackedNotification(
      {
        title: isMeeting
          ? "Приглашение в созвон"
          : `Входящий ${withVideo ? "видеозвонок" : "аудиозвонок"}`,
        body:
          isMeeting && conversationTitle
            ? `${callerName} приглашает вас в созвон «${conversationTitle}»`
            : `${callerName} приглашает вас в звонок LSM.Comms`,
        urgency: "critical",
      },
      {
        isIncomingCall: true,
        onClick: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.flashFrame(false);
          }
          focusMainWindow();
        },
      },
    );
  });

  ipcMain.on("desktop:notify-message", (_event, payload: unknown) => {
    if (!payload || typeof payload !== "object") return;
    const p = payload as { title?: unknown; body?: unknown; conversationId?: unknown };
    const title = typeof p.title === "string" ? p.title : "Новое сообщение";
    const body = typeof p.body === "string" ? p.body : "";
    const conversationId = typeof p.conversationId === "string" ? p.conversationId : "";

    const windowHiddenOrUnfocused =
      !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || !mainWindow.isFocused();

    if (!windowHiddenOrUnfocused) return;

    showTrackedNotification(
      {
        title,
        body,
      },
      {
        onClick: () => {
          focusMainWindow();
          if (conversationId && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("desktop:open-conversation", conversationId);
          }
        },
      },
    );
  });

  ipcMain.on("desktop:open-server-settings", () => {
    openServerSettingsWindow();
  });

  ipcMain.on("desktop:open-updater", () => {
    openUpdaterWindow();
  });

  ipcMain.handle("desktop:check-updates", async () => {
    if (!updater) return null;
    return updater.checkForUpdates({ silent: false });
  });

  ipcMain.handle("desktop:updater-get-state", () => {
    return updater?.getState() ?? null;
  });

  ipcMain.handle("desktop:updater-download", async () => {
    if (!updater) return null;
    return updater.downloadUpdate();
  });

  ipcMain.handle("desktop:updater-install", async () => {
    if (!updater) return { ok: false, error: "Updater is not ready" };
    return updater.installDownloadedUpdate();
  });

  ipcMain.handle("desktop:updater-close", () => {
    if (updater?.getState().mandatory) {
      return;
    }
    if (updaterWindow && !updaterWindow.isDestroyed()) {
      updaterWindow.close();
    }
  });

  ipcMain.handle("desktop:get-connect-state", (event) => {
    let mode: "error" | "settings" = "settings";
    try {
      const u = new URL(event.sender.getURL());
      if (u.searchParams.get("mode") === "error") {
        mode = "error";
      }
    } catch {
      // default settings
    }
    return {
      serverUrl: getActiveServerUrl(),
      defaultServerUrl: DEFAULT_SERVER_URL,
      version: APP_VERSION,
      platform: process.platform,
      errorMessage: lastLoadError,
      mode,
      theme: getActiveTheme(),
    };
  });

  ipcMain.handle("desktop:test-server-url", async (_event, rawUrl: unknown) => {
    if (typeof rawUrl !== "string") {
      return { ok: false, error: "Некорректный URL" };
    }
    try {
      const normalizedUrl = normalizeServerUrl(rawUrl);
      const res = await fetch(`${normalizedUrl}/api/v1/auth/providers`, {
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) {
        return { ok: false, error: `Сервер ответил HTTP ${res.status}` };
      }
      return { ok: true, normalizedUrl };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Сервер недоступен",
      };
    }
  });

  ipcMain.handle("desktop:set-server-url", (_event, rawUrl: unknown) => {
    if (typeof rawUrl !== "string") {
      return { ok: false, error: "Некорректный URL" };
    }
    try {
      const normalized = normalizeServerUrl(rawUrl);
      const baseConfig = config ?? loadConfig();
      config = { ...baseConfig, serverUrl: normalized };
      saveConfig(config);
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.close();
      }
      loadMainServerUrl(normalized);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Ошибка сохранения URL" };
    }
  });

  ipcMain.handle("desktop:retry-connect", () => {
    loadMainServerUrl();
  });

  ipcMain.handle("desktop:close-connect-window", () => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.close();
    }
  });

  ipcMain.handle("desktop:get-screen-sources", async () => {
    const currentPick = pendingScreenPick;
    if (!currentPick) {
      return {
        sources: [],
        permissionError: null,
        platform: process.platform,
        theme: getActiveTheme(),
      };
    }

    let result: ScreenSourcesFetchResult;
    if (currentPick.initialFetchPromise) {
      const pendingFetch = currentPick.initialFetchPromise;
      currentPick.initialFetchPromise = null;
      result = await pendingFetch;
    } else {
      result = await fetchScreenSources();
    }

    if (pendingScreenPick === currentPick) {
      currentPick.sources = result.sources;
      currentPick.permissionError = result.permissionError;
    }

    return {
      sources: result.sources.map((src) => ({
        id: src.id,
        name: src.name,
        kind: src.id.startsWith("screen:") ? ("screen" as const) : ("window" as const),
        thumbnailDataUrl: src.thumbnail.toDataURL(),
        appIconDataUrl: src.appIcon && !src.appIcon.isEmpty() ? src.appIcon.toDataURL() : null,
      })),
      permissionError: result.permissionError,
      platform: process.platform,
      theme: getActiveTheme(),
    };
  });

  ipcMain.handle("desktop:open-screen-privacy", () => {
    if (process.platform === "darwin") {
      void shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      );
    }
  });

  ipcMain.handle(
    "desktop:select-screen-source",
    (_event, payload: { sourceId?: unknown; withSystemAudio?: unknown }) => {
      if (!pendingScreenPick) return;
      const sourceId = typeof payload?.sourceId === "string" ? payload.sourceId : "";
      const withSystemAudio = Boolean(payload?.withSystemAudio);
      const selected = pendingScreenPick.sources.find((s) => s.id === sourceId);
      resolvePendingPick(
        selected
          ? { video: selected, ...(withSystemAudio ? { audio: "loopback" } : {}) }
          : {},
      );
      if (pickerWindow && !pickerWindow.isDestroyed()) {
        pickerWindow.close();
      }
    },
  );

  ipcMain.handle("desktop:cancel-screen-source", () => {
    resolvePendingPick({});
    if (pickerWindow && !pickerWindow.isDestroyed()) {
      pickerWindow.close();
    }
  });
}

/**
 * Focus the main window and open a deep link once initialized, or queue it until app.whenReady().
 */
function handleDeepLink(deepLinkUrl?: string): void {
  if (!app.isReady() || !config) {
    if (deepLinkUrl) {
      pendingDeepLinkUrl = deepLinkUrl;
    }
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (deepLinkUrl) {
      pendingDeepLinkUrl = deepLinkUrl;
    }
    focusMainWindow();
    return;
  }
  focusMainWindow();
  if (deepLinkUrl) {
    const target = mapDeepLinkToServerPath(deepLinkUrl);
    if (target) loadMainServerUrl(target);
  }
}

const hasSingleLock = process.env.LSM_TEST_USER_DATA_DIR
  ? true
  : app.requestSingleInstanceLock();

if (!hasSingleLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    handleDeepLink(argv.find((a) => a.startsWith("lsmcomms://")));
  });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    handleDeepLink(url);
  });

  app.on("before-quit", () => {
    isQuitting = true;
    flushPersistBounds();
    setCallActiveState(false);
    dismissIncomingCallIndicators();
    activeNotifications.clear();
    updater?.abortDownload();
  });

  app.on("activate", () => {
    focusMainWindow();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && (!config?.minimizeToTray || isQuitting)) {
      app.quit();
    }
  });

  void app.whenReady().then(() => {
    config = loadConfig();
    nativeTheme.themeSource = config.theme || "dark";
    updater = createDesktopUpdater({
      appVersion: APP_VERSION,
      getServerUrl: () => getActiveServerUrl(),
      onStateChange: broadcastUpdaterState,
      onOpenUpdaterWindow: () => {
        focusMainWindow();
        openUpdaterWindow();
      },
      onNotifyAvailable: notifyUpdateAvailable,
      onBeforeQuitForInstall: () => {
        isQuitting = true;
      },
    });
    powerMonitor.on("resume", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("desktop:system-resumed");
      }
    });
    setupApplicationMenu();
    setupPermissionsAndMedia();
    registerIpcHandlers();
    if (!process.env.LSM_TEST_USER_DATA_DIR) {
      setupTray();
    }
    createMainWindow();

    if (process.env.LSM_DISABLE_AUTO_UPDATE_CHECK !== "1") {
      setTimeout(() => {
        void updater?.checkForUpdates({ silent: true });
      }, 8000);
      setInterval(() => {
        void updater?.checkForUpdates({ silent: true });
      }, 4 * 60 * 60 * 1000).unref();
    }
  });
}

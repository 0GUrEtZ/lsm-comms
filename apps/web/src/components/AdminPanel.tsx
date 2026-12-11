import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  HardDrive,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Shield,
  ShieldAlert,
  Trash2,
  Unlock,
  Upload,
  Users,
  Video,
  Webhook,
  XCircle,
} from "lucide-react";
import type {
  AdminAgentDTO,
  AdminOverviewDTO,
  AdminUserDTO,
  AgentCapability,
  AgentMode,
  AuditLogDTO,
  ClientReleaseChannel,
  ClientReleaseDTO,
  ClientReleasePlatform,
  PublicUser,
  SystemSettingsDTO,
  WebhookDeliveryDTO,
} from "@lsm/shared";
import { api } from "../api";
import { getAvatarGradient, getInitials } from "../lib/uiHelpers";
import { useModalA11y } from "../lib/useModalA11y";
import { AdminAiConfigTab } from "./AdminAiConfigTab";
import { AdminTableSkeleton } from "./Skeletons";

type AdminTab = "users" | "quotas" | "audit" | "webhooks" | "ai" | "releases";

interface AdminPanelProps {
  token: string;
  currentUser: PublicUser;
  onResetUserPassword?: (userId: string, newPassword: string) => Promise<void>;
  onUsersChanged?: () => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 Б";
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value >= 10 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}

const ROLE_LABELS: Record<string, string> = {
  admin: "Админ",
  employee: "Сотрудник",
  guest: "Внешний гость",
  ai_agent: "ИИ-агент",
};

const AUDIT_ACTION_OPTIONS = [
  { value: "all", label: "Все события" },
  { value: "auth.register", label: "Регистрация" },
  { value: "auth.login_success", label: "Успешный вход" },
  { value: "auth.login_failed", label: "Неудачный вход" },
  { value: "auth.login_blocked", label: "Вход заблокированного" },
  { value: "admin.user_role_changed", label: "Смена роли" },
  { value: "admin.user_blocked", label: "Блокировка пользователя" },
  { value: "admin.user_unblocked", label: "Разблокировка пользователя" },
  { value: "admin.user_password_reset", label: "Сброс пароля" },
  { value: "admin.settings_updated", label: "Изменение квот/политик" },
  { value: "admin.agent_created", label: "Регистрация ИИ-агента" },
  { value: "admin.agent_updated", label: "Обновление ИИ-агента" },
  { value: "admin.webhook_retried", label: "Повтор вебхука" },
  { value: "admin.release_published", label: "Публикация релиза клиента" },
  { value: "admin.release_updated", label: "Обновление релиза клиента" },
  { value: "admin.release_deleted", label: "Удаление релиза клиента" },
  { value: "meeting.ended", label: "Завершение встречи" },
  { value: "meeting.recording_started", label: "Старт записи" },
  { value: "meeting.recording_stopped", label: "Стоп записи" },
  { value: "meeting.agent_invited", label: "Подключение ИИ-агента" },
  { value: "meeting.agent_removed", label: "Отключение ИИ-агента" },
];

export function AdminPanel({
  token,
  currentUser,
  onResetUserPassword,
  onUsersChanged,
}: AdminPanelProps) {
  const [activeTab, setActiveTab] = useState<AdminTab>("users");
  const [overview, setOverview] = useState<AdminOverviewDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Users state
  const [usersList, setUsersList] = useState<AdminUserDTO[]>([]);
  const [userSearch, setUserSearch] = useState("");
  const [debouncedUserSearch, setDebouncedUserSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState("all");
  const [blockedFilter, setBlockedFilter] = useState("all");
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, string>>({});
  const [blockModalUser, setBlockModalUser] = useState<AdminUserDTO | null>(null);
  const [blockReason, setBlockReason] = useState("");
  const [resetModalUser, setResetModalUser] = useState<AdminUserDTO | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState("");

  // Settings state
  const [settingsForm, setSettingsForm] = useState<SystemSettingsDTO | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  // Audit state
  const [auditLogs, setAuditLogs] = useState<AuditLogDTO[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditActionFilter, setAuditActionFilter] = useState("all");
  const [auditSearch, setAuditSearch] = useState("");
  const [debouncedAuditSearch, setDebouncedAuditSearch] = useState("");

  // Agents & Webhooks state
  const [agents, setAgents] = useState<AdminAgentDTO[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryDTO[]>([]);
  const [webhookStatusFilter, setWebhookStatusFilter] = useState("all");
  const [webhookEventFilter, setWebhookEventFilter] = useState("all");
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [newAgentOpen, setNewAgentOpen] = useState(false);
  const [newAgentSlug, setNewAgentSlug] = useState("");
  const [newAgentName, setNewAgentName] = useState("");
  const [newAgentUrl, setNewAgentUrl] = useState("");
  const [newAgentSecret, setNewAgentSecret] = useState("");
  const [newAgentMode, setNewAgentMode] = useState<AgentMode>("passive_notetaker");
  const [creatingAgent, setCreatingAgent] = useState(false);

  // Client Releases state
  const [releases, setReleases] = useState<ClientReleaseDTO[]>([]);
  const [releaseFile, setReleaseFile] = useState<File | null>(null);
  const [releasePlatform, setReleasePlatform] =
    useState<ClientReleasePlatform>("desktop_mac_arm64");
  const [releaseChannel, setReleaseChannel] = useState<ClientReleaseChannel>("stable");
  const [releaseVersion, setReleaseVersion] = useState("0.2.0");
  const [releaseVersionCode, setReleaseVersionCode] = useState("2");
  const [releaseMinSupported, setReleaseMinSupported] = useState("");
  const [releaseMandatory, setReleaseMandatory] = useState(false);
  const [releaseNotes, setReleaseNotes] = useState("");
  const [uploadingRelease, setUploadingRelease] = useState(false);
  const [releaseUploadProgress, setReleaseUploadProgress] = useState(0);
  const [busyReleaseId, setBusyReleaseId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const blockModalRef = useRef<HTMLDivElement>(null);
  const resetModalRef = useRef<HTMLDivElement>(null);
  const noticeTimerRef = useRef<number | null>(null);

  useModalA11y({
    open: Boolean(blockModalUser),
    onClose: () => {
      if (!blockModalUser || busyUserId !== blockModalUser.id) {
        setBlockModalUser(null);
      }
    },
    containerRef: blockModalRef,
  });

  useModalA11y({
    open: Boolean(resetModalUser),
    onClose: () => {
      if (!resetModalUser || busyUserId !== resetModalUser.id) {
        setResetModalUser(null);
      }
    },
    containerRef: resetModalRef,
  });
  const inFlightCountRef = useRef(0);
  const overviewSeqRef = useRef(0);
  const usersSeqRef = useRef(0);
  const auditSeqRef = useRef(0);
  const webhooksSeqRef = useRef(0);
  const releasesSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedUserSearch(userSearch);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [userSearch]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedAuditSearch(auditSearch);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [auditSearch]);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice((prev) => (prev === msg ? null : prev));
    }, 4000);
  }, []);

  const beginRequest = useCallback(() => {
    inFlightCountRef.current += 1;
    setLoading(true);
  }, []);

  const endRequest = useCallback(() => {
    inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
    if (mountedRef.current && inFlightCountRef.current === 0) {
      setLoading(false);
    }
  }, []);

  const loadOverview = useCallback(async () => {
    const seq = ++overviewSeqRef.current;
    beginRequest();
    try {
      const ovRes = await api.getAdminOverview(token);
      if (!mountedRef.current || seq !== overviewSeqRef.current) return;
      setOverview(ovRes.overview);
      setSettingsForm(ovRes.overview.settings);
    } catch (err) {
      if (!mountedRef.current || seq !== overviewSeqRef.current) return;
      setError(err instanceof Error ? err.message : "Не удалось загрузить данные админ-панели");
    } finally {
      endRequest();
    }
  }, [token, beginRequest, endRequest]);

  const loadUsers = useCallback(async () => {
    const seq = ++usersSeqRef.current;
    beginRequest();
    setError(null);
    try {
      const usersRes = await api.listAdminUsers(token, {
        q: debouncedUserSearch,
        role: roleFilter,
        blocked: blockedFilter,
      });
      if (!mountedRef.current || seq !== usersSeqRef.current) return;
      setUsersList(usersRes.users);
      setQuotaDrafts((prev) => {
        const next = { ...prev };
        for (const u of usersRes.users) {
          if (next[u.id] === undefined) {
            next[u.id] = u.storageQuotaMb !== null ? String(u.storageQuotaMb) : "";
          }
        }
        return next;
      });
    } catch (err) {
      if (!mountedRef.current || seq !== usersSeqRef.current) return;
      setError(err instanceof Error ? err.message : "Не удалось загрузить список пользователей");
    } finally {
      endRequest();
    }
  }, [token, debouncedUserSearch, roleFilter, blockedFilter, beginRequest, endRequest]);

  const loadAudit = useCallback(async () => {
    const seq = ++auditSeqRef.current;
    beginRequest();
    setError(null);
    try {
      const auditRes = await api.listAuditLogs(token, {
        action: auditActionFilter,
        q: debouncedAuditSearch,
        limit: 80,
      });
      if (!mountedRef.current || seq !== auditSeqRef.current) return;
      setAuditLogs(auditRes.logs);
      setAuditTotal(auditRes.total);
    } catch (err) {
      if (!mountedRef.current || seq !== auditSeqRef.current) return;
      setError(err instanceof Error ? err.message : "Не удалось загрузить журнал аудита");
    } finally {
      endRequest();
    }
  }, [token, auditActionFilter, debouncedAuditSearch, beginRequest, endRequest]);

  const loadWebhooks = useCallback(async () => {
    const seq = ++webhooksSeqRef.current;
    beginRequest();
    setError(null);
    try {
      const [agentsRes, whRes] = await Promise.all([
        api.listAdminAgents(token),
        api.listAdminWebhooks(token, {
          status: webhookStatusFilter,
          event: webhookEventFilter,
          limit: 80,
        }),
      ]);
      if (!mountedRef.current || seq !== webhooksSeqRef.current) return;
      setAgents(agentsRes.agents);
      setDeliveries(whRes.deliveries);
    } catch (err) {
      if (!mountedRef.current || seq !== webhooksSeqRef.current) return;
      setError(err instanceof Error ? err.message : "Не удалось загрузить агентов и webhooks");
    } finally {
      endRequest();
    }
  }, [token, webhookStatusFilter, webhookEventFilter, beginRequest, endRequest]);

  const loadReleases = useCallback(async () => {
    const seq = ++releasesSeqRef.current;
    beginRequest();
    setError(null);
    try {
      const relRes = await api
        .listAdminReleases(token)
        .catch(() => ({ releases: [] as ClientReleaseDTO[] }));
      if (!mountedRef.current || seq !== releasesSeqRef.current) return;
      setReleases(relRes.releases);
    } finally {
      endRequest();
    }
  }, [token, beginRequest, endRequest]);

  const loadActiveTab = useCallback(
    async (includeOverview = false) => {
      const tasks: Array<Promise<void>> = [];
      if (includeOverview) {
        tasks.push(loadOverview());
      }
      if (activeTab === "users") {
        tasks.push(loadUsers());
      } else if (activeTab === "audit") {
        tasks.push(loadAudit());
      } else if (activeTab === "webhooks") {
        tasks.push(loadWebhooks());
      } else if (activeTab === "releases") {
        tasks.push(loadReleases());
      } else if (activeTab === "quotas" && !includeOverview) {
        tasks.push(loadOverview());
      }
      await Promise.all(tasks);
    },
    [activeTab, loadOverview, loadUsers, loadAudit, loadWebhooks, loadReleases],
  );

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (activeTab === "users") {
      void loadUsers();
    }
  }, [activeTab, loadUsers]);

  useEffect(() => {
    if (activeTab === "audit") {
      void loadAudit();
    }
  }, [activeTab, loadAudit]);

  useEffect(() => {
    if (activeTab === "webhooks") {
      void loadWebhooks();
    }
  }, [activeTab, loadWebhooks]);

  useEffect(() => {
    if (activeTab === "releases") {
      void loadReleases();
    }
  }, [activeTab, loadReleases]);

  useEffect(() => {
    if (activeTab === "quotas" && !settingsForm) {
      void loadOverview();
    }
  }, [activeTab, settingsForm, loadOverview]);

  const handleChangeRole = async (u: AdminUserDTO, nextRole: "admin" | "employee" | "guest") => {
    if (u.role === nextRole) return;
    setBusyUserId(u.id);
    setError(null);
    try {
      await api.updateAdminUser(token, u.id, { role: nextRole });
      showNotice(`Роль ${u.displayName} изменена на «${ROLE_LABELS[nextRole]}»`);
      onUsersChanged?.();
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось изменить роль");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleConfirmBlock = async () => {
    if (!blockModalUser) return;
    setBusyUserId(blockModalUser.id);
    setError(null);
    try {
      await api.updateAdminUser(token, blockModalUser.id, {
        isBlocked: true,
        blockedReason: blockReason.trim() || null,
      });
      showNotice(`Пользователь ${blockModalUser.displayName} заблокирован`);
      setBlockModalUser(null);
      setBlockReason("");
      onUsersChanged?.();
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось заблокировать пользователя");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleUnblock = async (u: AdminUserDTO) => {
    setBusyUserId(u.id);
    setError(null);
    try {
      await api.updateAdminUser(token, u.id, { isBlocked: false, blockedReason: null });
      showNotice(`Пользователь ${u.displayName} разблокирован`);
      onUsersChanged?.();
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось разблокировать пользователя");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleSaveUserQuota = async (u: AdminUserDTO) => {
    const raw = (quotaDrafts[u.id] ?? "").trim();
    const parsed = raw === "" ? null : Number(raw);
    if (parsed !== null && (!Number.isInteger(parsed) || parsed < 1)) {
      setError("Квота пользователя должна быть целым числом МБ (или пустой для системной)");
      return;
    }
    setBusyUserId(u.id);
    setError(null);
    try {
      await api.updateAdminUser(token, u.id, { storageQuotaMb: parsed });
      showNotice(
        parsed === null
          ? `Для ${u.displayName} восстановлена системная квота`
          : `Для ${u.displayName} установлена квота ${parsed} МБ`,
      );
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось обновить квоту пользователя");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleConfirmResetPassword = async () => {
    if (!resetModalUser || !onResetUserPassword) return;
    if (resetPasswordValue.length < 8) {
      setError("Новый пароль должен быть не короче 8 символов");
      return;
    }
    setBusyUserId(resetModalUser.id);
    setError(null);
    try {
      await onResetUserPassword(resetModalUser.id, resetPasswordValue);
      showNotice(`Пароль для ${resetModalUser.displayName} обновлён`);
      setResetModalUser(null);
      setResetPasswordValue("");
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось сбросить пароль");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settingsForm) return;
    setSavingSettings(true);
    setError(null);
    try {
      const res = await api.updateAdminSettings(token, {
        maxAttachmentMb: Number(settingsForm.maxAttachmentMb),
        defaultUserStorageQuotaMb: Number(settingsForm.defaultUserStorageQuotaMb),
        globalStorageQuotaGb: Number(settingsForm.globalStorageQuotaGb),
        allowAudioVideoRecording: settingsForm.allowAudioVideoRecording,
        maxRecordingDurationMinutes: Number(settingsForm.maxRecordingDurationMinutes),
      });
      setSettingsForm(res.settings);
      showNotice("Системные квоты и политики сохранены");
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось сохранить настройки");
    } finally {
      setSavingSettings(false);
    }
  };

  const handleToggleAgent = async (agent: AdminAgentDTO) => {
    setError(null);
    try {
      await api.updateAdminAgent(token, agent.id, { enabled: !agent.enabled });
      showNotice(`ИИ-агент «${agent.displayName}» ${agent.enabled ? "отключен" : "включен"}`);
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось обновить ИИ-агента");
    }
  };

  const handleDeleteAgent = async (agent: AdminAgentDTO) => {
    setError(null);
    try {
      await api.deleteAdminAgent(token, agent.id);
      showNotice(`ИИ-агент «${agent.displayName}» удалён`);
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось удалить ИИ-агента");
    }
  };

  const handleCreateAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingAgent(true);
    setError(null);
    try {
      const capabilities: AgentCapability[] = [
        "voice_listen",
        "voice_speak",
        "chat_read",
        "chat_write",
        "recording_read",
      ];
      await api.registerAdminAgent(token, {
        slug: newAgentSlug.trim().toLowerCase(),
        displayName: newAgentName.trim(),
        webhookUrl: newAgentUrl.trim(),
        webhookSecret: newAgentSecret.trim(),
        capabilities,
        defaultMode: newAgentMode,
      });
      setNewAgentSlug("");
      setNewAgentName("");
      setNewAgentUrl("");
      setNewAgentSecret("");
      setNewAgentOpen(false);
      showNotice("ИИ-агент зарегистрирован");
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось зарегистрировать ИИ-агента");
    } finally {
      setCreatingAgent(false);
    }
  };

  const handleRetryWebhook = async (deliveryId: string) => {
    setRetryingId(deliveryId);
    setError(null);
    try {
      const res = await api.retryAdminWebhook(token, deliveryId);
      if (res.ok) {
        showNotice(`Вебхук доставлен (HTTP ${res.status})`);
      } else {
        setError(`Повторная доставка завершилась ошибкой: ${res.error ?? `HTTP ${res.status}`}`);
      }
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось повторить доставку вебхука");
    } finally {
      setRetryingId(null);
    }
  };

  const handleSelectReleaseFile = (file: File | null) => {
    setReleaseFile(file);
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".dmg")) {
      setReleasePlatform(lower.includes("x64") ? "desktop_mac_x64" : "desktop_mac_arm64");
    } else if (lower.endsWith(".zip") && lower.includes("mac")) {
      setReleasePlatform(lower.includes("x64") ? "desktop_mac_x64" : "desktop_mac_arm64");
    } else if (lower.endsWith(".exe")) {
      setReleasePlatform(lower.includes("portable") ? "desktop_win_portable" : "desktop_win_x64");
    } else if (lower.endsWith(".apk")) {
      setReleasePlatform(lower.includes("universal") ? "android_universal" : "android_arm64");
    }

    const withoutExt = file.name.replace(/\.(dmg|zip|exe|apk)$/i, "");
    const withoutArch = withoutExt.replace(
      /(?:-android-arm64|-android-universal|-arm64|-x64|-mac)$/i,
      "",
    );
    const verMatch = withoutArch.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
    if (verMatch?.[1]) {
      setReleaseVersion(verMatch[1]);
    }
  };

  const handlePublishRelease = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!releaseFile) {
      setError("Выберите файл релиза (.dmg, .zip, .exe или .apk)");
      return;
    }
    setUploadingRelease(true);
    setReleaseUploadProgress(0);
    setError(null);
    try {
      const form = new FormData();
      form.append("platform", releasePlatform);
      form.append("channel", releaseChannel);
      form.append("version", releaseVersion.trim());
      form.append("versionCode", String(Math.max(1, Number(releaseVersionCode) || 1)));
      form.append("mandatory", releaseMandatory ? "true" : "false");
      if (releaseMinSupported.trim()) {
        form.append("minSupportedVersion", releaseMinSupported.trim());
      }
      form.append("releaseNotes", releaseNotes.trim());
      form.append("file", releaseFile, releaseFile.name);

      const res = await api.uploadAdminRelease(token, form, (pct) => {
        setReleaseUploadProgress(pct);
      });
      showNotice(`Релиз ${res.release.platform} v${res.release.version} опубликован`);
      setReleaseFile(null);
      setReleaseNotes("");
      setReleaseUploadProgress(0);
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось опубликовать релиз");
    } finally {
      setUploadingRelease(false);
    }
  };

  const handleToggleReleaseActive = async (rel: ClientReleaseDTO) => {
    setBusyReleaseId(rel.id);
    setError(null);
    try {
      await api.updateAdminRelease(token, rel.id, { isActive: !rel.isActive });
      showNotice(
        rel.isActive
          ? `Релиз v${rel.version} отключён (откат)`
          : `Релиз v${rel.version} активирован`,
      );
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось обновить статус релиза");
    } finally {
      setBusyReleaseId(null);
    }
  };

  const handleDeleteRelease = async (rel: ClientReleaseDTO) => {
    setBusyReleaseId(rel.id);
    setError(null);
    try {
      await api.deleteAdminRelease(token, rel.id);
      showNotice(`Релиз ${rel.fileName} удалён`);
      await loadActiveTab(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось удалить релиз");
    } finally {
      setBusyReleaseId(null);
    }
  };

  const storagePercent = overview
    ? Math.min(
        100,
        overview.storage.globalQuotaBytes > 0
          ? (overview.storage.totalBytes / overview.storage.globalQuotaBytes) * 100
          : 0,
      )
    : 0;

  return (
    <div
      data-testid="admin-panel"
      className="flex h-full flex-col overflow-hidden bg-[#0e1621] text-slate-100"
    >
      {/* Шапка */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] bg-[#17212b] px-4 py-3 shrink-0">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-violet-500/20 text-violet-300 ring-1 ring-violet-500/30">
            <Shield className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-semibold text-white">Админ-панель LSM.Comms</h1>
            <p className="text-xs text-slate-400">
              Пользователи, роли, квоты хранилища, аудит и post-meeting webhooks
            </p>
          </div>
        </div>
        <button
          type="button"
          data-testid="admin-refresh-btn"
          onClick={() => void loadActiveTab(true)}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#242f3d] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-[#2c394a] disabled:opacity-50 transition"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Обновить
        </button>
      </div>

      {/* Уведомления / ошибки */}
      {error && (
        <div
          data-testid="admin-error-banner"
          className="flex items-center justify-between gap-2 border-b border-rose-500/30 bg-rose-950/70 px-4 py-2 text-xs text-rose-200 shrink-0"
        >
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
            {error}
          </span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-rose-300 hover:text-white"
          >
            Закрыть
          </button>
        </div>
      )}

      {notice && (
        <div
          data-testid="admin-notice-banner"
          className="flex items-center gap-2 border-b border-emerald-500/30 bg-emerald-950/70 px-4 py-2 text-xs text-emerald-200 shrink-0"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          {notice}
        </div>
      )}

      {/* Основная прокручиваемая область */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {/* Карточки сводки */}
        {overview && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <div className="rounded-xl border border-white/[0.06] bg-[#17212b] p-3.5">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Пользователи</span>
                <Users className="h-4 w-4 text-sky-400" />
              </div>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-white">{overview.users.total}</span>
                <span className="text-xs text-slate-400">
                  адм: {overview.users.admins}, сотр: {overview.users.employees}, гости:{" "}
                  {overview.users.guests}
                </span>
              </div>
              {overview.users.blocked > 0 && (
                <div className="mt-1 text-[11px] font-medium text-rose-300">
                  Заблокировано: {overview.users.blocked}
                </div>
              )}
            </div>

            <div className="rounded-xl border border-white/[0.06] bg-[#17212b] p-3.5">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Встречи и записи</span>
                <Video className="h-4 w-4 text-indigo-400" />
              </div>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-white">{overview.meetings.total}</span>
                <span className="text-xs text-slate-400">
                  активных: {overview.meetings.active}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-slate-400">
                Записей: {overview.meetings.recordingsCompleted} /{" "}
                {overview.meetings.recordingsTotal}
              </div>
            </div>

            <div className="rounded-xl border border-white/[0.06] bg-[#17212b] p-3.5">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Хранилище S3</span>
                <HardDrive className="h-4 w-4 text-emerald-400" />
              </div>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-white">
                  {formatBytes(overview.storage.totalBytes)}
                </span>
                <span className="text-xs text-slate-400">
                  из {overview.settings.globalStorageQuotaGb} ГБ
                </span>
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                <div
                  className={`h-full rounded-full transition-all ${
                    storagePercent > 85 ? "bg-rose-500" : "bg-emerald-500"
                  }`}
                  style={{ width: `${Math.max(2, storagePercent)}%` }}
                />
              </div>
            </div>

            <div className="rounded-xl border border-white/[0.06] bg-[#17212b] p-3.5">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Webhooks ИИ-агентов</span>
                <Webhook className="h-4 w-4 text-violet-400" />
              </div>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="text-2xl font-bold text-white">
                  {overview.webhooks.delivered}
                </span>
                <span className="text-xs text-slate-400">
                  из {overview.webhooks.total} доставлено
                </span>
              </div>
              <div className="mt-1 flex items-center gap-3 text-[11px]">
                <span className="text-amber-300">В очереди: {overview.webhooks.pending}</span>
                <span className={overview.webhooks.failed > 0 ? "text-rose-300" : "text-slate-400"}>
                  Ошибки: {overview.webhooks.failed}
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Навигация по разделам Админ-панели */}
        <div className="flex flex-wrap gap-1.5 border-b border-white/[0.06] pb-2">
          <button
            type="button"
            data-testid="admin-tab-users"
            onClick={() => setActiveTab("users")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeTab === "users"
                ? "bg-violet-500/20 text-violet-200 ring-1 ring-violet-500/40"
                : "text-slate-400 hover:bg-white/[0.05] hover:text-slate-200"
            }`}
          >
            <Users className="h-3.5 w-3.5" />
            Пользователи ({usersList.length})
          </button>
          <button
            type="button"
            data-testid="admin-tab-quotas"
            onClick={() => setActiveTab("quotas")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeTab === "quotas"
                ? "bg-violet-500/20 text-violet-200 ring-1 ring-violet-500/40"
                : "text-slate-400 hover:bg-white/[0.05] hover:text-slate-200"
            }`}
          >
            <HardDrive className="h-3.5 w-3.5" />
            Квоты и политики
          </button>
          <button
            type="button"
            data-testid="admin-tab-audit"
            onClick={() => setActiveTab("audit")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeTab === "audit"
                ? "bg-violet-500/20 text-violet-200 ring-1 ring-violet-500/40"
                : "text-slate-400 hover:bg-white/[0.05] hover:text-slate-200"
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            Журнал аудита ({auditTotal})
          </button>
          <button
            type="button"
            data-testid="admin-tab-webhooks"
            onClick={() => setActiveTab("webhooks")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeTab === "webhooks"
                ? "bg-violet-500/20 text-violet-200 ring-1 ring-violet-500/40"
                : "text-slate-400 hover:bg-white/[0.05] hover:text-slate-200"
            }`}
          >
            <Webhook className="h-3.5 w-3.5" />
            Агенты и Webhooks ({deliveries.length})
          </button>
          <button
            type="button"
            data-testid="admin-tab-ai"
            onClick={() => setActiveTab("ai")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeTab === "ai"
                ? "bg-violet-500/20 text-violet-200 ring-1 ring-violet-500/40"
                : "text-slate-400 hover:bg-white/[0.05] hover:text-slate-200"
            }`}
          >
            <Bot className="h-3.5 w-3.5" />
            ИИ-агент Плюшкин
          </button>
          <button
            type="button"
            data-testid="admin-tab-releases"
            onClick={() => setActiveTab("releases")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              activeTab === "releases"
                ? "bg-violet-500/20 text-violet-200 ring-1 ring-violet-500/40"
                : "text-slate-400 hover:bg-white/[0.05] hover:text-slate-200"
            }`}
          >
            <Upload className="h-3.5 w-3.5" />
            Обновления клиентов ({releases.length})
          </button>
        </div>

        {/* ТАБ 1: ПОЛЬЗОВАТЕЛИ */}
        {activeTab === "users" && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  data-testid="admin-users-search"
                  value={userSearch}
                  onChange={(e) => setUserSearch(e.target.value)}
                  placeholder="Поиск по имени, email или тегу..."
                  className="w-full rounded-lg border border-white/10 bg-[#17212b] py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-violet-500/60"
                />
              </div>
              <select
                value={roleFilter}
                onChange={(e) => setRoleFilter(e.target.value)}
                className="rounded-lg border border-white/10 bg-[#17212b] px-2.5 py-1.5 text-xs text-slate-200 outline-none"
              >
                <option value="all">Все роли</option>
                <option value="admin">Администраторы</option>
                <option value="employee">Сотрудники</option>
                <option value="guest">Гости</option>
              </select>
              <select
                value={blockedFilter}
                onChange={(e) => setBlockedFilter(e.target.value)}
                className="rounded-lg border border-white/10 bg-[#17212b] px-2.5 py-1.5 text-xs text-slate-200 outline-none"
              >
                <option value="all">Все статусы</option>
                <option value="false">Активные</option>
                <option value="true">Заблокированные</option>
              </select>
            </div>

            <div className="space-y-2">
              {loading && usersList.length === 0 ? (
                <AdminTableSkeleton rows={5} />
              ) : (
                usersList.map((u) => {
                const isSelf = u.id === currentUser.id;
                const isBusy = busyUserId === u.id;
                const quotaBytes = u.effectiveQuotaMb * 1024 * 1024;
                const pct =
                  quotaBytes > 0 ? Math.min(100, (u.totalStorageBytes / quotaBytes) * 100) : 0;

                return (
                  <div
                    key={u.id}
                    data-testid={`admin-user-row-${u.id}`}
                    className={`rounded-xl border p-3 transition ${
                      u.isBlocked
                        ? "border-rose-500/30 bg-rose-950/20"
                        : "border-white/[0.06] bg-[#17212b]"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div
                          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white ${getAvatarGradient(u.displayName)}`}
                        >
                          {getInitials(u.displayName)}
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-semibold text-white">
                              {u.displayName}
                            </span>
                            {isSelf && (
                              <span className="rounded-full bg-sky-500/20 px-2 py-0.5 text-[10px] text-sky-300">
                                Вы
                              </span>
                            )}
                            {u.isBlocked && (
                              <span
                                data-testid={`admin-user-blocked-badge-${u.id}`}
                                className="inline-flex items-center gap-1 rounded-full bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold text-rose-300"
                              >
                                <ShieldAlert className="h-3 w-3" />
                                Заблокирован
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-slate-400">
                            {u.email ?? "Без email"} · создан {formatDateTime(u.createdAt)}
                          </div>
                          {u.isBlocked && u.blockedReason && (
                            <div className="mt-0.5 text-[11px] text-rose-300">
                              Причина: {u.blockedReason}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {/* Роль */}
                        <select
                          data-testid={`admin-user-role-${u.id}`}
                          value={u.role}
                          disabled={isBusy || u.role === "ai_agent"}
                          onChange={(e) =>
                            void handleChangeRole(
                              u,
                              e.target.value as "admin" | "employee" | "guest",
                            )
                          }
                          className="rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-slate-100 outline-none disabled:opacity-50"
                        >
                          <option value="admin">Админ</option>
                          <option value="employee">Сотрудник</option>
                          <option value="guest">Гость</option>
                        </select>

                        {/* Индивидуальная квота (МБ) */}
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            min={1}
                            data-testid={`admin-user-quota-input-${u.id}`}
                            value={quotaDrafts[u.id] ?? ""}
                            onChange={(e) =>
                              setQuotaDrafts((prev) => ({ ...prev, [u.id]: e.target.value }))
                            }
                            placeholder={`Авто (${u.effectiveQuotaMb} МБ)`}
                            className="w-28 rounded-lg border border-white/10 bg-[#242f3d] px-2 py-1.5 text-xs text-slate-100 placeholder-slate-500 outline-none"
                          />
                          <button
                            type="button"
                            data-testid={`admin-user-quota-save-${u.id}`}
                            disabled={isBusy}
                            onClick={() => void handleSaveUserQuota(u)}
                            title="Сохранить квоту (пусто = системная)"
                            className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-white/10 bg-[#242f3d] text-slate-300 hover:bg-[#2c394a] hover:text-white disabled:opacity-50"
                          >
                            <Save className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        {/* Сброс пароля */}
                        {onResetUserPassword && u.authProvider === "local" && (
                          <button
                            type="button"
                            data-testid={`admin-user-reset-pw-${u.id}`}
                            disabled={isBusy}
                            onClick={() => {
                              setResetModalUser(u);
                              setResetPasswordValue("");
                            }}
                            title="Сбросить пароль"
                            className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-slate-200 hover:bg-[#2c394a] disabled:opacity-50"
                          >
                            <KeyRound className="h-3.5 w-3.5 text-amber-400" />
                            Пароль
                          </button>
                        )}

                        {/* Блокировка / разблокировка */}
                        {!isSelf && (
                          u.isBlocked ? (
                            <button
                              type="button"
                              data-testid={`admin-user-unblock-${u.id}`}
                              disabled={isBusy}
                              onClick={() => void handleUnblock(u)}
                              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/15 px-2.5 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                            >
                              <Unlock className="h-3.5 w-3.5" />
                              Разблокировать
                            </button>
                          ) : (
                            <button
                              type="button"
                              data-testid={`admin-user-block-${u.id}`}
                              disabled={isBusy}
                              onClick={() => {
                                setBlockModalUser(u);
                                setBlockReason("");
                              }}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/15 px-2.5 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                            >
                              <Lock className="h-3.5 w-3.5" />
                              Заблокировать
                            </button>
                          )
                        )}
                      </div>
                    </div>

                    {/* Использование хранилища пользователем */}
                    <div className="mt-2.5 flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
                      <span>
                        Занято: <strong className="text-slate-200">{formatBytes(u.totalStorageBytes)}</strong>{" "}
                        (файлы: {formatBytes(u.attachmentsBytes)}, записи: {formatBytes(u.recordingsBytes)})
                      </span>
                      <span>
                        Лимит:{" "}
                        <strong className="text-slate-200">{u.effectiveQuotaMb} МБ</strong>
                        {u.storageQuotaMb !== null ? " (индивидуальный)" : " (системный)"}
                      </span>
                      <div className="h-1.5 w-28 overflow-hidden rounded-full bg-white/10">
                        <div
                          className={`h-full rounded-full ${pct > 85 ? "bg-rose-500" : "bg-sky-500"}`}
                          style={{ width: `${Math.max(u.totalStorageBytes > 0 ? 4 : 0, pct)}%` }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })
              )}

              {usersList.length === 0 && !loading && (
                <div className="rounded-xl border border-white/[0.06] bg-[#17212b] p-6 text-center text-xs text-slate-400">
                  Пользователи по выбранным фильтрам не найдены.
                </div>
              )}
            </div>
          </div>
        )}

        {/* ТАБ 2: КВОТЫ И ПОЛИТИКИ */}
        {activeTab === "quotas" && settingsForm && (
          <form
            onSubmit={(e) => void handleSaveSettings(e)}
            className="max-w-2xl space-y-4 rounded-xl border border-white/[0.06] bg-[#17212b] p-4"
          >
            <div>
              <h2 className="text-sm font-semibold text-white">Квоты хранилища и политики записи</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Ограничения проверяются на бэкенде при каждой загрузке вложений и запуске записи встреч.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-300">
                  Макс. размер одного файла (МБ)
                </span>
                <input
                  type="number"
                  min={1}
                  max={500}
                  data-testid="admin-setting-max-attachment-mb"
                  value={settingsForm.maxAttachmentMb}
                  onChange={(e) =>
                    setSettingsForm({ ...settingsForm, maxAttachmentMb: Number(e.target.value) })
                  }
                  className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-3 py-2 text-sm text-white outline-none focus:border-violet-500/60"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-300">
                  Квота на пользователя по умолчанию (МБ)
                </span>
                <input
                  type="number"
                  min={10}
                  max={1000000}
                  data-testid="admin-setting-user-quota-mb"
                  value={settingsForm.defaultUserStorageQuotaMb}
                  onChange={(e) =>
                    setSettingsForm({
                      ...settingsForm,
                      defaultUserStorageQuotaMb: Number(e.target.value),
                    })
                  }
                  className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-3 py-2 text-sm text-white outline-none focus:border-violet-500/60"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-300">
                  Глобальная квота хранилища S3 (ГБ)
                </span>
                <input
                  type="number"
                  min={1}
                  max={100000}
                  data-testid="admin-setting-global-quota-gb"
                  value={settingsForm.globalStorageQuotaGb}
                  onChange={(e) =>
                    setSettingsForm({
                      ...settingsForm,
                      globalStorageQuotaGb: Number(e.target.value),
                    })
                  }
                  className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-3 py-2 text-sm text-white outline-none focus:border-violet-500/60"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-300">
                  Макс. длительность записи (мин)
                </span>
                <input
                  type="number"
                  min={5}
                  max={1440}
                  data-testid="admin-setting-max-recording-min"
                  value={settingsForm.maxRecordingDurationMinutes}
                  onChange={(e) =>
                    setSettingsForm({
                      ...settingsForm,
                      maxRecordingDurationMinutes: Number(e.target.value),
                    })
                  }
                  className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-3 py-2 text-sm text-white outline-none focus:border-violet-500/60"
                />
              </label>
            </div>

            <label className="flex items-start gap-3 rounded-lg border border-white/[0.06] bg-[#242f3d]/60 p-3 cursor-pointer">
              <input
                type="checkbox"
                data-testid="admin-setting-allow-av-recording"
                checked={settingsForm.allowAudioVideoRecording}
                onChange={(e) =>
                  setSettingsForm({
                    ...settingsForm,
                    allowAudioVideoRecording: e.target.checked,
                  })
                }
                className="mt-0.5 h-4 w-4 rounded border-white/20 accent-violet-500"
              />
              <div>
                <div className="text-xs font-medium text-white">
                  Разрешить видеозапись встреч (audio_video, MP4)
                </div>
                <div className="text-[11px] text-slate-400">
                  Отключите на слабом сервере/пилоте, чтобы разрешить только лёгкую аудиозапись (MP3).
                </div>
              </div>
            </label>

            <div className="flex items-center justify-between pt-1">
              <span className="text-[11px] text-slate-400">
                Обновлено: {formatDateTime(settingsForm.updatedAt)}
              </span>
              <button
                type="submit"
                data-testid="admin-settings-save-btn"
                disabled={savingSettings}
                className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50 transition"
              >
                <Save className="h-3.5 w-3.5" />
                {savingSettings ? "Сохранение..." : "Сохранить настройки"}
              </button>
            </div>
          </form>
        )}

        {/* ТАБ 3: ЖУРНАЛ АУДИТА */}
        {activeTab === "audit" && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  data-testid="admin-audit-search"
                  value={auditSearch}
                  onChange={(e) => setAuditSearch(e.target.value)}
                  placeholder="Поиск по актору, описанию или действию..."
                  className="w-full rounded-lg border border-white/10 bg-[#17212b] py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-violet-500/60"
                />
              </div>
              <select
                data-testid="admin-audit-action-filter"
                value={auditActionFilter}
                onChange={(e) => setAuditActionFilter(e.target.value)}
                className="rounded-lg border border-white/10 bg-[#17212b] px-2.5 py-1.5 text-xs text-slate-200 outline-none"
              >
                {AUDIT_ACTION_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            {loading && auditLogs.length === 0 ? (
              <AdminTableSkeleton rows={6} />
            ) : (
            <div className="overflow-x-auto rounded-xl border border-white/[0.06] bg-[#17212b]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-white/[0.06] bg-[#131c26] text-[11px] uppercase tracking-wider text-slate-400">
                  <tr>
                    <th className="px-3 py-2.5">Время</th>
                    <th className="px-3 py-2.5">Актор</th>
                    <th className="px-3 py-2.5">Событие</th>
                    <th className="px-3 py-2.5">Описание</th>
                    <th className="px-3 py-2.5">IP</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.04]">
                  {auditLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-white/[0.02]">
                      <td className="whitespace-nowrap px-3 py-2 text-slate-400">
                        {formatDateTime(log.createdAt)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 font-medium text-slate-200">
                        {log.actorName}{" "}
                        <span className="text-[10px] text-slate-400">({log.actorRole})</span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">
                        <code className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-violet-300">
                          {log.action}
                        </code>
                      </td>
                      <td className="px-3 py-2 text-slate-200">{log.summary}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-slate-400">
                        {log.ipAddress ?? "—"}
                      </td>
                    </tr>
                  ))}
                  {auditLogs.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-slate-400">
                        Записи аудита отсутствуют.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            )}
          </div>
        )}

        {/* ТАБ 4: ИИ-АГЕНТЫ И WEBHOOKS */}
        {activeTab === "webhooks" && (
          <div className="space-y-4">
            {/* Секция зарегистрированных ИИ-агентов */}
            <div className="rounded-xl border border-white/[0.06] bg-[#17212b] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-white">Зарегистрированные ИИ-агенты</h2>
                  <p className="text-xs text-slate-400">
                    Получают подписанные HMAC-SHA256 вебхуки (agent.session.*, call.ended, recording.ready).
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="admin-add-agent-btn"
                  onClick={() => setNewAgentOpen((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-500 transition"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Добавить агента
                </button>
              </div>

              {newAgentOpen && (
                <form
                  onSubmit={(e) => void handleCreateAgent(e)}
                  className="grid grid-cols-1 gap-2.5 rounded-lg border border-violet-500/30 bg-[#131c26] p-3 sm:grid-cols-2"
                >
                  <input
                    type="text"
                    required
                    value={newAgentSlug}
                    onChange={(e) => setNewAgentSlug(e.target.value)}
                    placeholder="slug (например: my-notetaker)"
                    className="rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-white outline-none"
                  />
                  <input
                    type="text"
                    required
                    value={newAgentName}
                    onChange={(e) => setNewAgentName(e.target.value)}
                    placeholder="Название (например: ИИ-Транскрибатор)"
                    className="rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-white outline-none"
                  />
                  <input
                    type="url"
                    required
                    value={newAgentUrl}
                    onChange={(e) => setNewAgentUrl(e.target.value)}
                    placeholder="Webhook URL (http://.../v1/lsm-hook)"
                    className="rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-white outline-none"
                  />
                  <input
                    type="password"
                    required
                    minLength={16}
                    value={newAgentSecret}
                    onChange={(e) => setNewAgentSecret(e.target.value)}
                    placeholder="HMAC Secret (мин. 16 символов)"
                    className="rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-white outline-none"
                  />
                  <select
                    value={newAgentMode}
                    onChange={(e) => setNewAgentMode(e.target.value as AgentMode)}
                    className="rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-white outline-none"
                  >
                    <option value="passive_notetaker">passive_notetaker</option>
                    <option value="active_voice">active_voice</option>
                  </select>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setNewAgentOpen(false)}
                      className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-slate-300 hover:bg-white/5"
                    >
                      Отмена
                    </button>
                    <button
                      type="submit"
                      disabled={creatingAgent}
                      className="rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
                    >
                      {creatingAgent ? "Сохранение..." : "Создать"}
                    </button>
                  </div>
                </form>
              )}

              <div className="space-y-2">
                {agents.map((a) => (
                  <div
                    key={a.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-[#131c26] px-3 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-white">{a.displayName}</span>
                        <code className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-slate-300">
                          {a.slug}
                        </code>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                            a.enabled
                              ? "bg-emerald-500/20 text-emerald-300"
                              : "bg-slate-600/30 text-slate-400"
                          }`}
                        >
                          {a.enabled ? "Активен" : "Отключен"}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate text-[11px] text-slate-400">
                        {a.webhookUrl} · права: {a.capabilities.join(", ")}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleToggleAgent(a)}
                        className="rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1 text-xs text-slate-200 hover:bg-[#2c394a]"
                      >
                        {a.enabled ? "Отключить" : "Включить"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteAgent(a)}
                        title="Удалить агента"
                        className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-1.5 text-rose-300 hover:bg-rose-500/20"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
                {agents.length === 0 && (
                  <p className="text-xs text-slate-400">ИИ-агенты пока не зарегистрированы.</p>
                )}
              </div>
            </div>

            {/* История доставок Webhooks */}
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-white">История доставок Webhooks</h2>
                <div className="flex items-center gap-2">
                  <select
                    data-testid="admin-webhook-event-filter"
                    value={webhookEventFilter}
                    onChange={(e) => setWebhookEventFilter(e.target.value)}
                    className="rounded-lg border border-white/10 bg-[#17212b] px-2.5 py-1.5 text-xs text-slate-200 outline-none"
                  >
                    <option value="all">Все события</option>
                    <option value="agent.session.requested">agent.session.requested</option>
                    <option value="agent.session.terminated">agent.session.terminated</option>
                    <option value="call.ended">call.ended</option>
                    <option value="recording.ready">recording.ready</option>
                  </select>
                  <select
                    data-testid="admin-webhook-status-filter"
                    value={webhookStatusFilter}
                    onChange={(e) => setWebhookStatusFilter(e.target.value)}
                    className="rounded-lg border border-white/10 bg-[#17212b] px-2.5 py-1.5 text-xs text-slate-200 outline-none"
                  >
                    <option value="all">Все статусы</option>
                    <option value="delivered">Доставлено</option>
                    <option value="pending">В очереди / ретрай</option>
                    <option value="failed">Ошибка</option>
                  </select>
                </div>
              </div>

              {loading && deliveries.length === 0 ? (
                <AdminTableSkeleton rows={5} />
              ) : (
              <div className="overflow-x-auto rounded-xl border border-white/[0.06] bg-[#17212b]">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-white/[0.06] bg-[#131c26] text-[11px] uppercase tracking-wider text-slate-400">
                    <tr>
                      <th className="px-3 py-2.5">Создан</th>
                      <th className="px-3 py-2.5">Агент</th>
                      <th className="px-3 py-2.5">Событие</th>
                      <th className="px-3 py-2.5">Статус</th>
                      <th className="px-3 py-2.5">Попытки</th>
                      <th className="px-3 py-2.5">Ответ / ошибка</th>
                      <th className="px-3 py-2.5 text-right">Действие</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.04]">
                    {deliveries.map((d) => (
                      <tr key={d.id} data-testid={`admin-webhook-row-${d.id}`} className="hover:bg-white/[0.02]">
                        <td className="whitespace-nowrap px-3 py-2 text-slate-400">
                          {formatDateTime(d.createdAt)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-slate-200">{d.agentName}</td>
                        <td className="whitespace-nowrap px-3 py-2">
                          <code className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-sky-300">
                            {d.event}
                          </code>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">
                          {d.status === "delivered" ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                              <CheckCircle2 className="h-3 w-3" />
                              Доставлен
                            </span>
                          ) : d.status === "pending" ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                              <Clock className="h-3 w-3" />
                              Ретрай
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-300">
                              <XCircle className="h-3 w-3" />
                              Ошибка
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-slate-300">
                          {d.attempts} / {d.maxAttempts}
                        </td>
                        <td className="max-w-xs truncate px-3 py-2 text-slate-400">
                          {d.lastStatusCode ? `HTTP ${d.lastStatusCode}` : ""}
                          {d.lastError ? ` — ${d.lastError}` : d.deliveredAt ? " OK" : ""}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right">
                          <button
                            type="button"
                            data-testid={`admin-webhook-retry-${d.id}`}
                            disabled={retryingId === d.id}
                            onClick={() => void handleRetryWebhook(d.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#242f3d] px-2 py-1 text-[11px] text-slate-200 hover:bg-[#2c394a] disabled:opacity-50"
                          >
                            <RotateCcw className="h-3 w-3" />
                            Повторить
                          </button>
                        </td>
                      </tr>
                    ))}
                    {deliveries.length === 0 && (
                      <tr>
                        <td colSpan={7} className="px-3 py-6 text-center text-slate-400">
                          Доставок вебхуков пока нет.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              )}
            </div>
          </div>
        )}

        {/* ТАБ 5: ОБНОВЛЕНИЯ КЛИЕНТОВ */}
        {activeTab === "releases" && (
          <div className="space-y-4">
            <form
              onSubmit={(e) => void handlePublishRelease(e)}
              className="rounded-xl border border-white/[0.06] bg-[#17212b] p-4 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-white">
                    Публикация нового релиза (Self-Hosted Update Hub)
                  </h2>
                  <p className="text-xs text-slate-400">
                    Загрузите .dmg / .zip (macOS), Setup/Portable .exe (Windows) или .apk (Android).
                    Хранится в вашем SeaweedFS S3 и проверяется клиентами по SHA-256.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] font-medium text-slate-300">
                    Файл сборки (.dmg, .zip, .exe, .apk)
                  </label>
                  <input
                    type="file"
                    data-testid="admin-release-file-input"
                    accept=".dmg,.zip,.exe,.apk"
                    onChange={(e) => handleSelectReleaseFile(e.target.files?.[0] ?? null)}
                    className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-slate-200 file:mr-2.5 file:rounded file:border-0 file:bg-violet-600/80 file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-white"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-300">
                    Платформа
                  </label>
                  <select
                    data-testid="admin-release-platform"
                    value={releasePlatform}
                    onChange={(e) => setReleasePlatform(e.target.value as ClientReleasePlatform)}
                    className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-2 text-xs text-white outline-none"
                  >
                    <option value="desktop_mac_arm64">macOS Apple Silicon (arm64)</option>
                    <option value="desktop_mac_x64">macOS Intel (x64)</option>
                    <option value="desktop_win_x64">Windows Setup (NSIS x64)</option>
                    <option value="desktop_win_portable">Windows Portable (x64)</option>
                    <option value="android_arm64">Android APK (arm64-v8a)</option>
                    <option value="android_universal">Android APK (Universal)</option>
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-300">
                    Канал
                  </label>
                  <select
                    data-testid="admin-release-channel"
                    value={releaseChannel}
                    onChange={(e) => setReleaseChannel(e.target.value as ClientReleaseChannel)}
                    className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-2 text-xs text-white outline-none"
                  >
                    <option value="stable">stable (Продакшн)</option>
                    <option value="beta">beta (Тест)</option>
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-300">
                    Версия (SemVer)
                  </label>
                  <input
                    type="text"
                    required
                    data-testid="admin-release-version"
                    value={releaseVersion}
                    onChange={(e) => setReleaseVersion(e.target.value)}
                    placeholder="0.2.0"
                    className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-white outline-none focus:border-violet-500/60"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-300">
                    Build / versionCode
                  </label>
                  <input
                    type="number"
                    min={1}
                    data-testid="admin-release-build"
                    value={releaseVersionCode}
                    onChange={(e) => setReleaseVersionCode(e.target.value)}
                    className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-white outline-none focus:border-violet-500/60"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-300">
                    Мин. поддерживаемая версия
                  </label>
                  <input
                    type="text"
                    data-testid="admin-release-min-version"
                    value={releaseMinSupported}
                    onChange={(e) => setReleaseMinSupported(e.target.value)}
                    placeholder="например, 0.1.0"
                    className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-white outline-none focus:border-violet-500/60"
                  />
                </div>

                <label className="flex items-center gap-2 pt-5 text-xs text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="admin-release-mandatory"
                    checked={releaseMandatory}
                    onChange={(e) => setReleaseMandatory(e.target.checked)}
                    className="rounded border-white/20 bg-[#242f3d]"
                  />
                  Обязательное обновление
                </label>
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium text-slate-300">
                  Список изменений (Release notes)
                </label>
                <textarea
                  rows={2}
                  data-testid="admin-release-notes"
                  value={releaseNotes}
                  onChange={(e) => setReleaseNotes(e.target.value)}
                  placeholder="Что нового в этой версии..."
                  className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-3 py-2 text-xs text-white outline-none focus:border-violet-500/60"
                />
              </div>

              {uploadingRelease && (
                <div className="space-y-1">
                  <div className="flex justify-between text-[11px] text-slate-300">
                    <span>Загрузка и расчёт SHA-256 / SHA-512...</span>
                    <span>{releaseUploadProgress}%</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                    <div
                      className="h-full bg-violet-500 transition-all"
                      style={{ width: `${releaseUploadProgress}%` }}
                    />
                  </div>
                </div>
              )}

              <div className="flex justify-end">
                <button
                  type="submit"
                  data-testid="admin-release-submit-btn"
                  disabled={uploadingRelease || !releaseFile}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
                >
                  <Upload className="h-3.5 w-3.5" />
                  {uploadingRelease ? "Публикация..." : "Опубликовать релиз"}
                </button>
              </div>
            </form>

            {/* Таблица опубликованных релизов */}
            <div className="overflow-x-auto rounded-xl border border-white/[0.06] bg-[#17212b]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-white/[0.06] bg-[#131c26] text-[11px] uppercase tracking-wider text-slate-400">
                  <tr>
                    <th className="px-3 py-2.5">Платформа</th>
                    <th className="px-3 py-2.5">Версия</th>
                    <th className="px-3 py-2.5">Файл и размер</th>
                    <th className="px-3 py-2.5">SHA-256</th>
                    <th className="px-3 py-2.5">Статус</th>
                    <th className="px-3 py-2.5 text-right">Действия</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.04]">
                  {releases.map((rel) => (
                    <tr
                      key={rel.id}
                      data-testid={`admin-release-row-${rel.id}`}
                      className="hover:bg-white/[0.02]"
                    >
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <div className="font-medium text-white">{rel.platform}</div>
                        <div className="text-[11px] text-slate-400">{rel.channel}</div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <div className="font-semibold text-sky-300">
                          v{rel.version} (build {rel.versionCode})
                        </div>
                        {rel.mandatory && (
                          <span className="mt-0.5 inline-block rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                            Обязательное
                          </span>
                        )}
                        {rel.minSupportedVersion && (
                          <div className="text-[10px] text-slate-400">
                            Мин.: v{rel.minSupportedVersion}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="max-w-[220px] truncate text-slate-200">{rel.fileName}</div>
                        <div className="text-[11px] text-slate-400">
                          {formatBytes(rel.sizeBytes)} · {formatDateTime(rel.createdAt)}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard?.writeText(rel.sha256);
                            showNotice("SHA-256 скопирован в буфер обмена");
                          }}
                          className="inline-flex items-center gap-1 rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-slate-300 hover:bg-white/[0.12]"
                          title={rel.sha256}
                        >
                          {rel.sha256.slice(0, 12)}…
                          <Copy className="h-2.5 w-2.5" />
                        </button>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        {rel.isActive ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                            <CheckCircle2 className="h-3 w-3" />
                            Активен
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-slate-600/30 px-2 py-0.5 text-[10px] font-medium text-slate-300">
                            <XCircle className="h-3 w-3" />
                            Отключён
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <a
                            href={rel.downloadUrl}
                            className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#242f3d] px-2 py-1 text-[11px] text-slate-200 hover:bg-[#2c394a]"
                            title="Скачать"
                          >
                            <Download className="h-3 w-3" />
                          </a>
                          <button
                            type="button"
                            data-testid={`admin-release-toggle-${rel.id}`}
                            disabled={busyReleaseId === rel.id}
                            onClick={() => void handleToggleReleaseActive(rel)}
                            className="rounded-lg border border-white/10 bg-[#242f3d] px-2.5 py-1 text-[11px] text-slate-200 hover:bg-[#2c394a] disabled:opacity-50"
                          >
                            {rel.isActive ? "Откатить" : "Активировать"}
                          </button>
                          <button
                            type="button"
                            data-testid={`admin-release-delete-${rel.id}`}
                            disabled={busyReleaseId === rel.id}
                            onClick={() => void handleDeleteRelease(rel)}
                            title="Удалить релиз"
                            className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-1.5 text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {releases.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-3 py-6 text-center text-slate-400">
                        Опубликованных релизов пока нет. Загрузите сборки через форму выше или{" "}
                        <code>pnpm release:publish</code>.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ТАБ: ИИ-АГЕНТ ПЛЮШКИН */}
        {activeTab === "ai" && (
          <AdminAiConfigTab token={token} onNotice={showNotice} onError={setError} />
        )}
      </div>

      {/* Модалка блокировки пользователя */}
      {blockModalUser && (
        <div
          onClick={() => {
            if (busyUserId !== blockModalUser.id) setBlockModalUser(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
        >
          <div
            ref={blockModalRef}
            role="dialog"
            aria-modal="true"
            aria-label={`Заблокировать ${blockModalUser.displayName}`}
            onClick={(e) => e.stopPropagation()}
            className="animate-lsm-pop w-full max-w-md rounded-2xl border border-white/10 bg-[#17212b] p-5 shadow-2xl space-y-4"
          >
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-rose-500/20 text-rose-300">
                <Lock className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-sm font-semibold text-white">
                  Заблокировать {blockModalUser.displayName}?
                </h3>
                <p className="text-xs text-slate-400">
                  Активные сессии и WebSocket будут отключены мгновенно.
                </p>
              </div>
            </div>
            <input
              type="text"
              data-testid="admin-block-reason-input"
              value={blockReason}
              onChange={(e) => setBlockReason(e.target.value)}
              placeholder="Причина блокировки (необязательно)"
              className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-3 py-2 text-xs text-white placeholder-slate-500 outline-none focus:border-rose-500/60"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBlockModalUser(null)}
                className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-slate-300 hover:bg-white/5"
              >
                Отмена
              </button>
              <button
                type="button"
                data-testid="admin-block-confirm-btn"
                disabled={busyUserId === blockModalUser.id}
                onClick={() => void handleConfirmBlock()}
                className="rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
              >
                Заблокировать
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Модалка сброса пароля */}
      {resetModalUser && (
        <div
          onClick={() => {
            if (busyUserId !== resetModalUser.id) setResetModalUser(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
        >
          <div
            ref={resetModalRef}
            role="dialog"
            aria-modal="true"
            aria-label={`Сброс пароля для ${resetModalUser.displayName}`}
            onClick={(e) => e.stopPropagation()}
            className="animate-lsm-pop w-full max-w-md rounded-2xl border border-white/10 bg-[#17212b] p-5 shadow-2xl space-y-4"
          >
            <h3 className="text-sm font-semibold text-white">
              Сброс пароля для {resetModalUser.displayName}
            </h3>
            <input
              type="password"
              minLength={8}
              value={resetPasswordValue}
              onChange={(e) => setResetPasswordValue(e.target.value)}
              placeholder="Новый пароль (минимум 8 символов)"
              className="w-full rounded-lg border border-white/10 bg-[#242f3d] px-3 py-2 text-xs text-white placeholder-slate-500 outline-none focus:border-amber-500/60"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setResetModalUser(null)}
                className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-slate-300 hover:bg-white/5"
              >
                Отмена
              </button>
              <button
                type="button"
                disabled={busyUserId === resetModalUser.id || resetPasswordValue.length < 8}
                onClick={() => void handleConfirmResetPassword()}
                className="rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
              >
                Обновить пароль
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

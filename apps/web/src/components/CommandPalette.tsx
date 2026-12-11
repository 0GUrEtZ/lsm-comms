import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type {
  ConversationSummaryDTO,
  MeetingSummary,
  PublicUser,
} from "@lsm/shared";
import {
  BookUser,
  Calendar,
  CalendarPlus,
  Command,
  CornerDownLeft,
  Hash,
  Mail,
  Megaphone,
  MessageSquare,
  MessageSquarePlus,
  Moon,
  Search,
  Shield,
  Sun,
  UserPlus,
  Users,
  Video,
  X,
} from "lucide-react";
import { getAvatarGradient, getInitials } from "../lib/uiHelpers";
import { useModalA11y } from "../lib/useModalA11y";

export type CommandPaletteTab =
  | "chats"
  | "contacts"
  | "meetings"
  | "calendar"
  | "mail"
  | "admin";

export interface CommandPaletteActions {
  newDm?: () => void;
  newGroup?: () => void;
  instantMeeting?: () => void;
  scheduleMeeting?: () => void;
  toggleTheme?: () => void;
  switchTab?: (tab: CommandPaletteTab) => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onOpen?: () => void;
  onToggle?: () => void;
  chats?: ConversationSummaryDTO[];
  contacts?: PublicUser[];
  meetings?: MeetingSummary[];
  onSelectChat?: (conversationId: string) => void;
  onSelectContact?: (user: PublicUser) => void;
  onSelectMeeting?: (meeting: MeetingSummary) => void;
  onSearchMessages?: (query: string) => void;
  actions?: CommandPaletteActions;
  newDm?: () => void;
  newGroup?: () => void;
  instantMeeting?: () => void;
  scheduleMeeting?: () => void;
  toggleTheme?: () => void;
  switchTab?: (tab: CommandPaletteTab) => void;
  currentTheme?: "dark" | "light";
  isAdmin?: boolean;
  isExternalUser?: boolean;
  activeTab?: CommandPaletteTab;
}

type PaletteSection =
  | "messages"
  | "actions"
  | "chats"
  | "contacts"
  | "meetings"
  | "navigation";

interface PaletteItem {
  id: string;
  section: PaletteSection;
  label: string;
  subtitle?: string;
  keywords: string[];
  shortcut?: string[];
  badge?: string;
  badgeTone?: "sky" | "emerald" | "violet" | "amber";
  icon: ReactNode;
  onSelect: () => void;
}

const SECTION_LABELS: Record<PaletteSection, string> = {
  messages: "Поиск сообщений",
  actions: "Быстрые действия",
  chats: "Чаты и каналы",
  contacts: "Контакты",
  meetings: "Встречи",
  navigation: "Разделы",
};

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
      ?.platform ??
    navigator.platform ??
    navigator.userAgent ??
    "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

function scoreMatch(query: string, label: string, subtitle: string | undefined, keywords: string[]): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const labelLower = label.toLowerCase();
  const subtitleLower = subtitle?.toLowerCase() ?? "";

  if (labelLower === q) return 120;
  if (labelLower.startsWith(q)) return 95;
  if (labelLower.includes(q)) return 75;
  if (keywords.some((kw) => kw.toLowerCase() === q)) return 70;
  if (keywords.some((kw) => kw.toLowerCase().startsWith(q))) return 60;
  if (keywords.some((kw) => kw.toLowerCase().includes(q))) return 45;
  if (subtitleLower.includes(q)) return 35;

  // Multi-token match across label + subtitle + keywords
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const haystack = `${labelLower} ${subtitleLower} ${keywords.join(" ").toLowerCase()}`;
    if (tokens.every((token) => haystack.includes(token))) {
      return 30;
    }
  }

  return 0;
}

function formatMeetingTimeHint(meeting: MeetingSummary): string {
  if (meeting.status === "active") return "Идёт сейчас";
  if (meeting.status === "ringing") return "Вызов";
  if (!meeting.scheduledAt) return "Быстрая встреча";
  const date = new Date(meeting.scheduledAt);
  if (Number.isNaN(date.getTime())) return "Запланирована";
  return date.toLocaleString("ru-RU", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getConversationSubtitle(conv: ConversationSummaryDTO): string {
  const typeLabel =
    conv.type === "channel"
      ? conv.isBroadcast
        ? "Канал"
        : "Открытый канал"
      : conv.type === "group"
        ? `Группа · ${conv.memberCount}`
        : conv.type === "meeting"
          ? "Чат встречи"
          : conv.peerUser?.email || "Личный чат";

  if (conv.lastMessage?.content) {
    return `${typeLabel} · ${conv.lastMessage.content}`;
  }
  return typeLabel;
}

export function CommandPalette({
  open,
  onClose,
  onOpen,
  onToggle,
  chats = [],
  contacts = [],
  meetings = [],
  onSelectChat,
  onSelectContact,
  onSelectMeeting,
  onSearchMessages,
  actions,
  newDm: newDmProp,
  newGroup: newGroupProp,
  instantMeeting: instantMeetingProp,
  scheduleMeeting: scheduleMeetingProp,
  toggleTheme: toggleThemeProp,
  switchTab: switchTabProp,
  currentTheme = "dark",
  isAdmin = false,
  isExternalUser = false,
  activeTab,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isMac = useMemo(() => isApplePlatform(), []);
  const modKey = isMac ? "⌘" : "Ctrl";

  const newDm = newDmProp ?? actions?.newDm;
  const newGroup = newGroupProp ?? actions?.newGroup;
  const instantMeeting = instantMeetingProp ?? actions?.instantMeeting;
  const scheduleMeeting = scheduleMeetingProp ?? actions?.scheduleMeeting;
  const toggleTheme = toggleThemeProp ?? actions?.toggleTheme;
  const switchTab = switchTabProp ?? actions?.switchTab;

  useModalA11y({
    open,
    onClose,
    containerRef: dialogRef,
    initialFocusRef: inputRef,
  });

  // Global Cmd/Ctrl+K shortcut support
  useEffect(() => {
    if (typeof window === "undefined") return;

    const handleGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      const isK = event.code === "KeyK" || event.key.toLowerCase() === "k";
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || !isK) {
        return;
      }

      if (open) {
        event.preventDefault();
        onClose();
        return;
      }

      if (onToggle) {
        event.preventDefault();
        onToggle();
      } else if (onOpen) {
        event.preventDefault();
        onOpen();
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [open, onClose, onOpen, onToggle]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  const executeItem = useCallback(
    (item: PaletteItem) => {
      onClose();
      item.onSelect();
    },
    [onClose],
  );

  const normalizedQuery = useMemo(() => query.trim().replace(/^[>/]+/, "").trim(), [query]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];

    // 1. Optional message search action
    if (onSearchMessages) {
      const trimmed = query.trim();
      items.push({
        id: "action-search-messages",
        section: "messages",
        label: trimmed
          ? `Искать «${trimmed}» во всех сообщениях`
          : "Поиск по всем сообщениям",
        subtitle: "Глобальный полнотекстовый поиск и поиск по вложениям",
        keywords: [
          "search",
          "messages",
          "global search",
          "find",
          "поиск",
          "сообщения",
          "найти",
          "файлы",
        ],
        shortcut: [modKey, "⇧", "F"],
        icon: <Search className="h-4 w-4 text-sky-400" />,
        onSelect: () => onSearchMessages(trimmed),
      });
    }

    // 2. Quick actions
    if (newDm) {
      items.push({
        id: "action-new-dm",
        section: "actions",
        label: "Новое личное сообщение",
        subtitle: "Начать диалог 1-на-1 с коллегой",
        keywords: [
          "new dm",
          "direct message",
          "dm",
          "chat",
          "write",
          "новый чат",
          "личное сообщение",
          "диалог",
          "написать",
        ],
        shortcut: [modKey, "N"],
        icon: <MessageSquarePlus className="h-4 w-4 text-sky-400" />,
        onSelect: newDm,
      });
    }

    if (newGroup && !isExternalUser) {
      items.push({
        id: "action-new-group",
        section: "actions",
        label: "Создать группу или канал",
        subtitle: "Новый групповой чат или трансляционный канал",
        keywords: [
          "new group",
          "channel",
          "create group",
          "новая группа",
          "создать группу",
          "канал",
        ],
        shortcut: [modKey, "G"],
        icon: <Users className="h-4 w-4 text-emerald-400" />,
        onSelect: newGroup,
      });
    }

    if (instantMeeting && !isExternalUser) {
      items.push({
        id: "action-instant-meeting",
        section: "actions",
        label: "Быстрая видеовстреча",
        subtitle: "Создать комнату и перейти к подключению",
        keywords: [
          "instant meeting",
          "start meeting",
          "video call",
          "meet now",
          "быстрая встреча",
          "созвон",
          "видеозвонок",
          "конференция",
        ],
        shortcut: [modKey, "M"],
        icon: <Video className="h-4 w-4 text-violet-400" />,
        onSelect: instantMeeting,
      });
    }

    if (scheduleMeeting && !isExternalUser) {
      items.push({
        id: "action-schedule-meeting",
        section: "actions",
        label: "Запланировать встречу",
        subtitle: "Выбрать дату, время, участников и настройки доступа",
        keywords: [
          "schedule meeting",
          "plan meeting",
          "calendar event",
          "запланировать встречу",
          "новая встреча",
          "календарь",
        ],
        shortcut: [modKey, "⇧", "M"],
        icon: <CalendarPlus className="h-4 w-4 text-amber-400" />,
        onSelect: scheduleMeeting,
      });
    }

    if (toggleTheme) {
      items.push({
        id: "action-toggle-theme",
        section: "actions",
        label:
          currentTheme === "light"
            ? "Переключить на тёмную тему"
            : "Переключить на светлую тему",
        subtitle:
          currentTheme === "light"
            ? "Midnight Slate / Telegram Night"
            : "Daylight — светлая рабочая тема",
        keywords: [
          "theme",
          "dark",
          "light",
          "appearance",
          "mode",
          "тема",
          "оформление",
          "светлая",
          "тёмная",
          "темная",
          "день",
          "ночь",
        ],
        shortcut: [modKey, "⇧", "L"],
        icon:
          currentTheme === "light" ? (
            <Moon className="h-4 w-4 text-indigo-400" />
          ) : (
            <Sun className="h-4 w-4 text-amber-400" />
          ),
        onSelect: toggleTheme,
      });
    }

    // 3. Chats / conversations
    if (onSelectChat) {
      for (const conv of chats) {
        if (conv.isArchived && !normalizedQuery) continue;
        const convIcon =
          conv.type === "channel" ? (
            conv.isBroadcast ? (
              <Megaphone className="h-3.5 w-3.5 text-white" />
            ) : (
              <Hash className="h-3.5 w-3.5 text-white" />
            )
          ) : conv.type === "group" ? (
            <Users className="h-3.5 w-3.5 text-white" />
          ) : conv.type === "meeting" ? (
            <Video className="h-3.5 w-3.5 text-white" />
          ) : (
            <span>{getInitials(conv.title)}</span>
          );

        items.push({
          id: `chat-${conv.id}`,
          section: "chats",
          label: conv.title,
          subtitle: getConversationSubtitle(conv),
          keywords: [
            conv.type,
            conv.peerUser?.email ?? "",
            conv.peerUser?.displayName ?? "",
            conv.description ?? "",
            conv.lastMessage?.content ?? "",
            "chat",
            "чат",
          ].filter(Boolean),
          badge:
            conv.unreadCount > 0
              ? `${conv.unreadCount > 99 ? "99+" : conv.unreadCount}`
              : conv.isArchived
                ? "Архив"
                : undefined,
          badgeTone: conv.unreadCount > 0 ? "sky" : undefined,
          icon: (
            <div
              className={`flex h-7 w-7 items-center justify-center rounded-full bg-gradient-to-br text-[11px] font-semibold text-white ${getAvatarGradient(conv.title)}`}
            >
              {convIcon}
            </div>
          ),
          onSelect: () => onSelectChat(conv.id),
        });
      }
    }

    // 4. Contacts
    if (onSelectContact) {
      for (const person of contacts) {
        items.push({
          id: `contact-${person.id}`,
          section: "contacts",
          label: person.displayName,
          subtitle: [
            person.email,
            person.tags.length > 0 ? person.tags.map((t) => `#${t}`).join(" ") : null,
          ]
            .filter(Boolean)
            .join(" · "),
          keywords: [
            person.email ?? "",
            person.role,
            ...person.tags,
            ...person.tags.map((t) => `#${t}`),
            "contact",
            "user",
            "контакт",
            "сотрудник",
          ].filter(Boolean),
          badge:
            person.role === "ai_agent"
              ? "AI"
              : person.role === "guest"
                ? "Внешний"
                : undefined,
          badgeTone: person.role === "ai_agent" ? "violet" : "amber",
          icon: (
            <div
              className={`flex h-7 w-7 items-center justify-center rounded-full bg-gradient-to-br text-[11px] font-semibold text-white ${getAvatarGradient(person.displayName)}`}
            >
              {getInitials(person.displayName)}
            </div>
          ),
          onSelect: () => onSelectContact(person),
        });
      }
    }

    // 5. Meetings
    if (onSelectMeeting) {
      for (const meeting of meetings) {
        if (meeting.status === "ended" && !normalizedQuery) continue;
        items.push({
          id: `meeting-${meeting.id}`,
          section: "meetings",
          label: meeting.title,
          subtitle: [
            formatMeetingTimeHint(meeting),
            meeting.organizerName ? `Организатор: ${meeting.organizerName}` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          keywords: [
            meeting.inviteSlug,
            meeting.organizerName ?? "",
            meeting.description ?? "",
            "meeting",
            "call",
            "встреча",
            "созвон",
          ].filter(Boolean),
          badge:
            meeting.status === "active"
              ? "Идёт"
              : meeting.status === "ringing"
                ? "Вызов"
                : undefined,
          badgeTone: meeting.status === "active" ? "emerald" : "amber",
          icon: (
            <div className="flex h-7 w-7 items-center justify-center rounded-lg border border-sky-400/25 bg-sky-500/15 text-sky-400">
              <Video className="h-3.5 w-3.5" />
            </div>
          ),
          onSelect: () => onSelectMeeting(meeting),
        });
      }
    }

    // 6. Navigation tabs
    if (switchTab) {
      const navEntries: Array<{
        tab: CommandPaletteTab;
        label: string;
        subtitle: string;
        keywords: string[];
        shortcut: string[];
        icon: ReactNode;
        hidden?: boolean;
      }> = [
        {
          tab: "chats",
          label: "Раздел: Чаты",
          subtitle: "Личные диалоги, группы и каналы",
          keywords: ["chats", "messages", "messenger", "чаты", "сообщения", "мессенджер"],
          shortcut: ["1"],
          icon: <MessageSquare className="h-4 w-4 text-sky-400" />,
        },
        {
          tab: "contacts",
          label: "Раздел: Контакты",
          subtitle: "Адресная книга сотрудников и теги отделов",
          keywords: ["contacts", "people", "directory", "users", "контакты", "люди", "сотрудники"],
          shortcut: ["2"],
          icon: <BookUser className="h-4 w-4 text-emerald-400" />,
          hidden: isExternalUser,
        },
        {
          tab: "meetings",
          label: "Раздел: Встречи",
          subtitle: "Активные и предстоящие видеоконференции",
          keywords: ["meetings", "video", "calls", "встречи", "вкс", "звонки"],
          shortcut: ["3"],
          icon: <Video className="h-4 w-4 text-violet-400" />,
          hidden: isExternalUser,
        },
        {
          tab: "calendar",
          label: "Раздел: Календарь",
          subtitle: "Расписание встреч и календарь Exchange",
          keywords: ["calendar", "schedule", "events", "календарь", "расписание", "события"],
          shortcut: ["4"],
          icon: <Calendar className="h-4 w-4 text-amber-400" />,
          hidden: isExternalUser,
        },
        {
          tab: "mail",
          label: "Раздел: Почта",
          subtitle: "Корпоративная почта Exchange",
          keywords: ["mail", "email", "inbox", "почта", "письма", "входящие"],
          shortcut: ["5"],
          icon: <Mail className="h-4 w-4 text-cyan-400" />,
          hidden: isExternalUser,
        },
        {
          tab: "admin",
          label: "Раздел: Админ-панель",
          subtitle: "Пользователи, квоты, аудит, вебхуки и ИИ-агент",
          keywords: ["admin", "settings", "audit", "админ", "администрирование", "настройки"],
          shortcut: ["6"],
          icon: <Shield className="h-4 w-4 text-violet-400" />,
          hidden: !isAdmin,
        },
      ];

      for (const entry of navEntries) {
        if (entry.hidden) continue;
        items.push({
          id: `nav-${entry.tab}`,
          section: "navigation",
          label: entry.label,
          subtitle: entry.subtitle,
          keywords: entry.keywords,
          shortcut: entry.shortcut,
          badge: activeTab === entry.tab ? "Открыто" : undefined,
          icon: entry.icon,
          onSelect: () => switchTab(entry.tab),
        });
      }
    }

    return items;
  }, [
    activeTab,
    chats,
    contacts,
    currentTheme,
    instantMeeting,
    isAdmin,
    isExternalUser,
    meetings,
    modKey,
    newDm,
    newGroup,
    normalizedQuery,
    onSearchMessages,
    onSelectChat,
    onSelectContact,
    onSelectMeeting,
    query,
    scheduleMeeting,
    switchTab,
    toggleTheme,
  ]);

  const filteredItems = useMemo<PaletteItem[]>(() => {
    if (!normalizedQuery) {
      // Show curated slice per section when empty
      const limits: Record<PaletteSection, number> = {
        messages: 1,
        actions: 8,
        chats: 5,
        contacts: 4,
        meetings: 4,
        navigation: 6,
      };
      const counts: Record<PaletteSection, number> = {
        messages: 0,
        actions: 0,
        chats: 0,
        contacts: 0,
        meetings: 0,
        navigation: 0,
      };
      return allItems.filter((item) => {
        if (counts[item.section] >= limits[item.section]) return false;
        counts[item.section] += 1;
        return true;
      });
    }

    const scored = allItems
      .map((item) => {
        // Keep message search CTA always visible when user typed text
        if (item.id === "action-search-messages") {
          return { item, score: 40 };
        }
        return {
          item,
          score: scoreMatch(normalizedQuery, item.label, item.subtitle, item.keywords),
        };
      })
      .filter((entry) => entry.score > 0);

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 24).map((entry) => entry.item);
  }, [allItems, normalizedQuery]);

  const { groupedSections, orderedItems } = useMemo(() => {
    const order: PaletteSection[] = normalizedQuery
      ? ["actions", "chats", "contacts", "meetings", "navigation", "messages"]
      : ["messages", "actions", "chats", "contacts", "meetings", "navigation"];
    const map = new Map<PaletteSection, PaletteItem[]>();
    for (const item of filteredItems) {
      const list = map.get(item.section);
      if (list) {
        list.push(item);
      } else {
        map.set(item.section, [item]);
      }
    }
    const sections: Array<{
      section: PaletteSection;
      entries: Array<{ item: PaletteItem; flatIndex: number }>;
    }> = [];
    const flat: PaletteItem[] = [];
    for (const sec of order) {
      const list = map.get(sec);
      if (!list || list.length === 0) continue;
      const entries = list.map((item) => {
        const flatIndex = flat.length;
        flat.push(item);
        return { item, flatIndex };
      });
      sections.push({ section: sec, entries });
    }
    return { groupedSections: sections, orderedItems: flat };
  }, [filteredItems, normalizedQuery]);

  // Keep activeIndex within bounds when results shrink
  useEffect(() => {
    if (orderedItems.length === 0) {
      setActiveIndex(0);
      return;
    }
    setActiveIndex((prev) => (prev >= orderedItems.length ? 0 : prev));
  }, [orderedItems.length]);

  useEffect(() => {
    itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (orderedItems.length === 0) {
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % orderedItems.length);
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + orderedItems.length) % orderedItems.length);
      return;
    }

    if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }

    if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(orderedItems.length - 1);
      return;
    }

    if (event.key === "Enter") {
      const selected = orderedItems[activeIndex];
      if (selected) {
        event.preventDefault();
        executeItem(selected);
      }
    }
  };

  if (!open) {
    return null;
  }

  const activeItem = orderedItems[activeIndex];

  return (
    <div
      data-testid="command-palette"
      role="dialog"
      aria-modal="true"
      aria-label="Быстрые команды и поиск"
      onClick={onClose}
      className="animate-lsm-fade-in fixed inset-0 z-[70] flex items-start justify-center bg-black/70 px-4 pt-[10vh] pb-6 backdrop-blur-xs"
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        className="animate-lsm-pop flex max-h-[76vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-white/12 bg-[#17212b] text-slate-100 shadow-2xl"
      >
        {/* Search Input Header */}
        <div className="flex items-center gap-2.5 border-b border-white/[0.08] bg-[#131c26] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-sky-400" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-listbox"
            aria-activedescendant={activeItem ? `cmd-palette-item-${activeItem.id}` : undefined}
            data-testid="command-palette-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleInputKeyDown}
            placeholder="Перейти к чату, контакту, встрече или команде..."
            className="min-w-0 flex-1 bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
              aria-label="Очистить запрос"
              className="rounded-full p-1 text-slate-400 transition hover:bg-white/10 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <kbd className="hidden sm:inline-flex items-center gap-0.5 rounded-md border border-white/12 bg-white/[0.05] px-1.5 py-0.5 text-[10px] font-medium text-slate-400">
            {modKey}K
          </kbd>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть палитру команд"
            className="rounded-full p-1 text-slate-400 transition hover:bg-white/10 hover:text-white sm:hidden"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Results List */}
        <div
          id="command-palette-listbox"
          role="listbox"
          className="lsm-scroll flex-1 overflow-y-auto p-2 space-y-2"
        >
          {groupedSections.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 py-10 text-center">
              <UserPlus className="h-6 w-6 text-slate-500 opacity-70" />
              <p className="text-xs font-medium text-slate-300">Ничего не найдено</p>
              <p className="text-[11px] text-slate-500">
                Попробуйте ввести имя коллеги, название чата или команду (например, «тема» или «meeting»)
              </p>
            </div>
          ) : (
            groupedSections.map(({ section, entries }) => (
              <div key={section} className="space-y-0.5">
                <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  {SECTION_LABELS[section]}
                </div>
                {entries.map(({ item, flatIndex }) => {
                  const isActive = flatIndex === activeIndex;
                  return (
                    <button
                      key={item.id}
                      id={`cmd-palette-item-${item.id}`}
                      ref={(el) => {
                        itemRefs.current[flatIndex] = el;
                      }}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      data-testid={`command-palette-item-${item.id}`}
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onClick={() => executeItem(item)}
                      className={`flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition ${
                        isActive
                          ? "bg-[#2b5278] text-white shadow-xs"
                          : "text-slate-200 hover:bg-[#202b36]"
                      }`}
                    >
                      <div className={`shrink-0 ${isActive ? "[&_svg]:text-white" : ""}`}>
                        {item.icon}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-xs sm:text-sm font-medium">
                            {item.label}
                          </span>
                          {item.badge && (
                            <span
                              className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                                isActive
                                  ? "bg-white/20 text-white"
                                  : item.badgeTone === "emerald"
                                    ? "bg-emerald-500/15 text-emerald-300"
                                    : item.badgeTone === "violet"
                                      ? "bg-violet-500/15 text-violet-300"
                                      : item.badgeTone === "amber"
                                        ? "bg-amber-500/15 text-amber-300"
                                        : "bg-[#3390ec]/20 text-sky-300"
                              }`}
                            >
                              {item.badge}
                            </span>
                          )}
                        </div>
                        {item.subtitle && (
                          <div
                            className={`truncate text-[11px] ${
                              isActive ? "text-sky-100/80" : "text-slate-400"
                            }`}
                          >
                            {item.subtitle}
                          </div>
                        )}
                      </div>

                      {item.shortcut && item.shortcut.length > 0 && (
                        <div className="hidden sm:flex shrink-0 items-center gap-1">
                          {item.shortcut.map((keyLabel, idx) => (
                            <kbd
                              key={idx}
                              className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                                isActive
                                  ? "border-white/25 bg-white/15 text-white"
                                  : "border-white/10 bg-white/[0.04] text-slate-400"
                              }`}
                            >
                              {keyLabel}
                            </kbd>
                          ))}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        {/* Footer Shortcut Hints */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] bg-[#131c26] px-3.5 py-2 text-[11px] text-slate-400">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/10 bg-white/[0.05] px-1 py-0.5 text-[10px]">
                ↑↓
              </kbd>
              Навигация
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="inline-flex items-center rounded border border-white/10 bg-white/[0.05] px-1 py-0.5 text-[10px]">
                <CornerDownLeft className="h-2.5 w-2.5" />
              </kbd>
              Открыть
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/10 bg-white/[0.05] px-1.5 py-0.5 text-[10px]">
                Esc
              </kbd>
              Закрыть
            </span>
          </div>
          <span className="hidden sm:inline-flex items-center gap-1 text-slate-500">
            <Command className="h-3 w-3" />
            <span>{isMac ? "⌘K" : "Ctrl+K"}</span>
          </span>
        </div>
      </div>
    </div>
  );
}

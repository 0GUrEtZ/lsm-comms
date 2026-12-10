const AVATAR_GRADIENTS = [
  "from-sky-500 to-blue-600",
  "from-emerald-500 to-teal-600",
  "from-violet-500 to-purple-600",
  "from-rose-500 to-pink-600",
  "from-amber-500 to-orange-600",
  "from-cyan-500 to-indigo-600",
  "from-fuchsia-500 to-rose-600",
] as const;

const SENDER_NAME_COLORS = [
  "text-sky-400",
  "text-emerald-400",
  "text-violet-400",
  "text-rose-400",
  "text-amber-400",
  "text-cyan-400",
  "text-pink-400",
] as const;

const TAG_BADGE_CLASSES = [
  "border-sky-500/30 bg-sky-500/12 text-sky-300",
  "border-emerald-500/30 bg-emerald-500/12 text-emerald-300",
  "border-violet-500/30 bg-violet-500/12 text-violet-300",
  "border-amber-500/30 bg-amber-500/12 text-amber-300",
  "border-rose-500/30 bg-rose-500/12 text-rose-300",
  "border-cyan-500/30 bg-cyan-500/12 text-cyan-300",
  "border-fuchsia-500/30 bg-fuchsia-500/12 text-fuchsia-300",
] as const;

function hashString(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function getInitials(name: string): string {
  const cleanedWords = name
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(Boolean);

  if (cleanedWords.length === 0) {
    return "?";
  }
  if (cleanedWords.length >= 2) {
    const first = Array.from(cleanedWords[0] ?? "")[0] ?? "";
    const second = Array.from(cleanedWords[1] ?? "")[0] ?? "";
    const pair = `${first}${second}`.toUpperCase();
    return pair || "?";
  }
  const chars = Array.from(cleanedWords[0] ?? "").slice(0, 2).join("").toUpperCase();
  return chars || "?";
}

export function getAvatarGradient(seed: string): string {
  const index = hashString(seed || "default") % AVATAR_GRADIENTS.length;
  return AVATAR_GRADIENTS[index] ?? AVATAR_GRADIENTS[0];
}

export function getSenderNameColor(seed: string): string {
  const index = hashString(seed || "default") % SENDER_NAME_COLORS.length;
  return SENDER_NAME_COLORS[index] ?? SENDER_NAME_COLORS[0];
}

export function getTagBadgeClass(tag: string): string {
  const normalized = tag.trim().toLowerCase();
  const index = hashString(normalized || "tag") % TAG_BADGE_CLASSES.length;
  return TAG_BADGE_CLASSES[index] ?? TAG_BADGE_CLASSES[0];
}

function isSameLocalDate(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function isSameCalendarDay(aIso: string, bIso: string): boolean {
  const a = new Date(aIso);
  const b = new Date(bIso);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) {
    return false;
  }
  return isSameLocalDate(a, b);
}

export function formatDateSeparator(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const now = new Date();
  if (isSameLocalDate(date, now)) {
    return "Сегодня";
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (isSameLocalDate(date, yesterday)) {
    return "Вчера";
  }
  const diffYear = date.getFullYear() !== now.getFullYear();
  return date.toLocaleDateString("ru-RU", {
    day: "numeric",
    month: "long",
    ...(diffYear ? { year: "numeric" } : {}),
  });
}

export function formatConversationTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const now = new Date();
  if (isSameLocalDate(date, now)) {
    return date.toLocaleTimeString("ru-RU", {
      hour: "2-digit",
      minute: "2-digit",
    });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (isSameLocalDate(date, yesterday)) {
    return "Вчера";
  }
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${day}.${month}`;
}

export function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url, typeof window !== "undefined" ? window.location.origin : "http://localhost");
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

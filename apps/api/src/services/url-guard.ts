import dns from "node:dns/promises";
import net from "node:net";

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function parseIpv4MappedIpv6(suffix: string): string | null {
  if (net.isIP(suffix) === 4) {
    return suffix;
  }
  // WHATWG URL normalizes ::ffff:169.254.169.254 to ::ffff:a9fe:a9fe
  const m = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(suffix);
  if (!m) return null;
  const hi = parseInt(m[1]!, 16);
  const lo = parseInt(m[2]!, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isMetadataOrLinkLocalIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true; // fail closed
  }
  const [a, b] = parts as [number, number, number, number];
  return (a === 169 && b === 254) || a === 0;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("::ffff:")) {
    const mapped = parseIpv4MappedIpv6(lower.slice("::ffff:".length));
    return mapped ? isPrivateOrReservedIpv4(mapped) : true;
  }
  if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) {
    return true;
  }
  return false;
}

function isMetadataOrLinkLocalIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const mapped = parseIpv4MappedIpv6(lower.slice("::ffff:".length));
    return mapped ? isMetadataOrLinkLocalIpv4(mapped) : true;
  }
  return lower.startsWith("fe80:") || lower === "fd00:ec2::254";
}

function isBlockedIp(ip: string, allowPrivateNetwork: boolean): boolean {
  const ver = net.isIP(ip);
  if (ver === 4) {
    return allowPrivateNetwork ? isMetadataOrLinkLocalIpv4(ip) : isPrivateOrReservedIpv4(ip);
  }
  if (ver === 6) {
    return allowPrivateNetwork ? isMetadataOrLinkLocalIpv6(ip) : isPrivateOrReservedIpv6(ip);
  }
  return true;
}

export async function validateOutboundUrl(
  rawUrl: string,
  options: {
    requireHttps: boolean;
    allowPrivateNetwork: boolean;
  },
): Promise<{ ok: true; url: URL } | { ok: false; error: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Некорректный URL" };
  }

  if (options.requireHttps && parsed.protocol !== "https:") {
    return { ok: false, error: "Разрешены только HTTPS URL" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "Поддерживаются только протоколы HTTP/HTTPS" };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) {
    return { ok: false, error: "URL должен содержать имя хоста" };
  }
  if (host === "metadata.google.internal" || host === "metadata.goog") {
    return { ok: false, error: "Запрещённый адрес назначения" };
  }
  if (!options.allowPrivateNetwork && (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local"))) {
    return { ok: false, error: "Локальные и внутренние адреса не допускаются" };
  }

  if (net.isIP(host)) {
    if (isBlockedIp(host, options.allowPrivateNetwork)) {
      return { ok: false, error: "Запрещённый IP-адрес назначения" };
    }
    return { ok: true, url: parsed };
  }

  try {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    if (records.length === 0) {
      return { ok: false, error: "Не удалось разрешить DNS-имя хоста" };
    }
    for (const rec of records) {
      if (isBlockedIp(rec.address, options.allowPrivateNetwork)) {
        return { ok: false, error: "Адрес назначения указывает на запрещённую сеть" };
      }
    }
  } catch {
    // Allow hostname when DNS is unavailable in isolated test envs only if private network is allowed;
    // for public-only endpoints (like Web Push), fail closed.
    if (!options.allowPrivateNetwork) {
      return { ok: false, error: "Не удалось проверить адрес назначения" };
    }
  }

  return { ok: true, url: parsed };
}

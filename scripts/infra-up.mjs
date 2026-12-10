#!/usr/bin/env node
/**
 * Запускает docker compose up -d, автоматически определяя LAN IPv4 хоста
 * для LIVEKIT_NODE_IP (если не задан явно в окружении или .env).
 *
 * Почему это важно:
 * Firefox (и браузеры на движке Gecko, например Zen) по умолчанию блокируют
 * WebRTC ICE-кандидаты на loopback-адрес 127.0.0.1 (media.peerconnection.ice.loopback=false),
 * что приводит к ошибке "could not establish pc connection".
 * Использование LAN IP хоста позволяет работать WebRTC во всех браузерах
 * (Chrome, Firefox, Safari) и с мобильных устройств в локальной сети.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

function readEnvFileVar(filePath, key) {
  if (!fs.existsSync(filePath)) return "";
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    if (line.slice(0, eq).trim() === key) {
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      } else {
        const hashIdx = val.indexOf(" #");
        if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
      }
      return val;
    }
  }
  return "";
}

function detectLanIpv4() {
  const ifaces = os.networkInterfaces();
  const preferredOrder = ["en0", "en1", "eth0", "wlan0", "Wi-Fi", "Ethernet"];
  const names = [
    ...preferredOrder.filter((name) => name in ifaces),
    ...Object.keys(ifaces).filter((name) => !preferredOrder.includes(name)),
  ];

  for (const name of names) {
    // Пропускаем виртуальные Docker/bridge/utun интерфейсы, если есть реальный LAN
    if (/^(lo|utun|tun|tap|docker|br-|veth|bridge|awdl|llw)/i.test(name)) continue;
    for (const addr of ifaces[name] ?? []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (addr.address.startsWith("169.254.")) continue; // link-local
      return addr.address;
    }
  }

  // Fallback: любой не-internal IPv4
  for (const addrs of Object.values(ifaces)) {
    for (const addr of addrs ?? []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (addr.address.startsWith("169.254.")) continue;
      return addr.address;
    }
  }

  return "127.0.0.1";
}

const explicitIp =
  process.env.LIVEKIT_NODE_IP?.trim() || readEnvFileVar(path.join(ROOT, ".env"), "LIVEKIT_NODE_IP");
const nodeIp = explicitIp || detectLanIpv4();

const extraArgs = process.argv.slice(2);
const composeArgs = ["compose", ...extraArgs, "up", "-d"];

console.log(`[infra:up] LIVEKIT_NODE_IP=${nodeIp} (${explicitIp ? "from env" : "auto-detected LAN IP"})`);
console.log(`[infra:up] docker ${composeArgs.join(" ")}`);

const res = spawnSync("docker", composeArgs, {
  cwd: ROOT,
  stdio: "inherit",
  env: {
    ...process.env,
    LIVEKIT_NODE_IP: nodeIp,
  },
});

if (res.error) {
  console.error(`[infra:up] Failed to spawn docker: ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 1);

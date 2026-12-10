<img src="assets/icon.svg" width="64" height="64" alt="LSM.Comms">

# LSM.Comms

[Русский](README.md) | **English**

Self-hosted enterprise communications platform built on **FOSS** components (`Apache-2.0 / MIT`):
- **Video Conferencing (VCS)** powered by **LiveKit SFU**: meetings with internal employees and external link-based guests, adaptive video grid, screen sharing, persistent meeting chat, server-side recording (`LiveKit Egress` → `SeaweedFS S3`), and minimized call overlay (PiP).
- **Enterprise Messenger**: 1-on-1 DMs, groups, channels, chat folders, file & media sharing with previews, reactions, pinned messages, Web Push, and native desktop/mobile notifications.
- **Direct Calls & In-Call Ringing**: real-time ringing across all active devices, plus on-the-fly colleague dialing directly from an active call or meeting.
- **Calendar & Mail (Exchange EWS)**: two-way sync with On-Premise Microsoft Exchange, Scheduling Assistant, and built-in mail client.
- **AI Agents (`AI Agent Connector v1`)**: connect external AI agents as first-class meeting participants (real-time LiveKit audio + scoped Chat API + HMAC-SHA256 webhooks).
- **Cross-Platform Clients & Self-Hosted Auto-Updates**: Web / Mobile PWA (`apps/web`), Electron Desktop for macOS/Windows (`apps/desktop`), and native Android app built with React Native / Expo (`apps/mobile`) with built-in self-hosted `SHA-256` verified updates.

---

## Quick Start (Local Docker Compose)

### Prerequisites
- Docker Desktop (or Docker Engine + Compose v2)
- Node.js 22+ and `pnpm`

### 1. Configuration & Dependencies
```bash
cp .env.example .env
pnpm install
```

### 2. Start Infrastructure (PostgreSQL, Redis, SeaweedFS S3, LiveKit)
```bash
# Base stack (without Egress recording):
pnpm infra:up

# Or with server-side recording profile (LiveKit Egress -> SeaweedFS S3):
pnpm infra:up:recording
```

### 3. Apply Database Schema & Run Apps
```bash
pnpm db:push
pnpm dev
```

Available local endpoints:
- **Web / PWA Client:** `http://localhost:5173`
- **Core API:** `http://localhost:4000/health`
- **Mock AI Agent (reference connector):** `http://localhost:4100/health`
- **SeaweedFS Filer UI (files & recordings):** `http://localhost:8888` (S3 API on port `8333`)

> The first registered user automatically receives the `admin` role.

---

## Production Deployment (Self-Hosted)

The repository includes a production Docker Compose stack ([`docker-compose.prod.yml`](docker-compose.prod.yml)) and a Caddy reverse-proxy template ([`infra/caddy/Caddyfile.example`](infra/caddy/Caddyfile.example)).

### Minimal Steps on a Linux Server (Ubuntu 24.04 LTS / Debian 12)
1. **Configure DNS (2 A records):**
   - `comms.<your-domain>` — Web/PWA, REST API, Socket.IO, Self-Hosted Release Hub
   - `rtc.<your-domain>` — LiveKit SFU WebSocket (`wss://rtc.<your-domain>`) & built-in STUN/TURN
2. **Open firewall ports:**
   - `80/tcp`, `443/tcp+udp` (Caddy TLS / HTTP/2 / HTTP/3 / WSS)
   - `7881/tcp` (WebRTC over TCP fallback), `7882/udp` (WebRTC UDP mux), `3478/udp` (STUN/TURN), optionally `5349/tcp` (TURN over TLS)
3. **Prepare `.env` and production config files:**
   ```bash
   cp .env.example .env
   cp infra/livekit/livekit.prod.yaml.example infra/livekit/livekit.prod.yaml
   cp infra/livekit/egress.prod.yaml.example infra/livekit/egress.prod.yaml
   cp infra/seaweedfs/s3.config.json infra/seaweedfs/s3.prod.config.json
   ```
   Set unique production secrets (`JWT_SECRET`, `EXCHANGE_ENCRYPTION_KEY`, `POSTGRES_PASSWORD`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`) and public URLs (`WEB_URL`, `API_PUBLIC_URL`, `LIVEKIT_PUBLIC_URL`). Under `NODE_ENV=production`, the API refuses to start with default dev secrets.
4. **Build, push DB schema, and start the stack:**
   ```bash
   docker compose -f docker-compose.prod.yml up -d --build
   docker compose -f docker-compose.prod.yml exec api pnpm --filter @lsm/api db:push

   # Optional: enable server-side meeting recording (LiveKit Egress)
   docker compose -f docker-compose.prod.yml --profile recording up -d
   ```
5. **Build & publish Desktop / Android client releases:**
   ```bash
   pnpm version:bump 0.2.0
   npm --prefix apps/desktop run pack:mac   # or pack:win / pack:all
   npm --prefix apps/mobile run build:android
   pnpm release:publish
   ```

Full step-by-step deployment guide (including `systemd` autodeploy via read-only Deploy Key, Caddy TLS, quotas, and release publishing): **[docs/DEPLOY_VDS.en.md](docs/DEPLOY_VDS.en.md)** ([Русский](docs/DEPLOY_VDS.md)).

---

## Scalability Overview

**LSM.Comms** cleanly separates stateless processing from stateful storage so you can scale incrementally without rewriting the application:

| Stage | Target Workload | Recommended Topology |
|---|---|---|
| **Pilot / Small Team** | Up to 30–50 users, 5–10 concurrent calls | Single host (`4–8 vCPU / 8–16 GB RAM`), Docker Compose, `audio_only` recording |
| **Production (100 users)** | ~100 employees + guests, up to 20 concurrent calls | **Option A:** Single host (`16 vCPU / 32 GB RAM / 1 TB NVMe`, 1 Gbps)<br>**Option B (Strict SLA):** Node 1 Core+SFU (`8–12 vCPU / 16–24 GB`) + Node 2 dedicated `livekit-egress` (`8–12 vCPU / 16 GB`) |
| **Mid-Scale (250–500 users)** | 40–60 concurrent calls | 2+ `livekit-server` nodes clustered over shared Redis, 2+ `livekit-egress` workers, dedicated PostgreSQL (+ PgBouncer), Redis Sentinel, distributed SeaweedFS or enterprise S3 |
| **Enterprise (1000+ / HA)** | High SLA, multi-region offices | Kubernetes (official LiveKit SFU/Egress Helm charts + HPA for `api`/`web`), 2–4 `api` replicas with `@socket.io/redis-adapter`, PostgreSQL HA (Patroni), Redis Cluster, replicated S3 (Ceph/SeaweedFS), geo-distributed SFU nodes |

Detailed CPU/RAM/bandwidth/storage sizing, firewall matrix, backup & monitoring guidelines, and scaling triggers: **[docs/PRODUCTION_INFRA_REQUEST.en.md](docs/PRODUCTION_INFRA_REQUEST.en.md)** ([Русский](docs/PRODUCTION_INFRA_REQUEST.md)).

---

## Documentation

- **Deployment & Operations:**
  - [docs/DEPLOY_VDS.en.md](docs/DEPLOY_VDS.en.md) / [docs/DEPLOY_VDS.md](docs/DEPLOY_VDS.md) — step-by-step deployment guide (Docker Compose + Caddy TLS + autodeploy + client releases).
  - [docs/PRODUCTION_INFRA_REQUEST.en.md](docs/PRODUCTION_INFRA_REQUEST.en.md) / [docs/PRODUCTION_INFRA_REQUEST.md](docs/PRODUCTION_INFRA_REQUEST.md) — Production sizing, network/security matrix, backups, monitoring, and horizontal scaling plan.
- **Architecture & Specifications (Russian):**
  - [docs/SPEC.md](docs/SPEC.md) — Product & Technical Specification.
  - [docs/adr/0001-composable-foss-architecture.md](docs/adr/0001-composable-foss-architecture.md) — ADR-0001: Composable FOSS Architecture.
  - [docs/adr/0002-self-hosted-client-auto-updates.md](docs/adr/0002-self-hosted-client-auto-updates.md) — ADR-0002: Self-Hosted Client Auto-Updates.
  - [docs/research/01-foss-stack-analysis.md](docs/research/01-foss-stack-analysis.md) — FOSS stack analysis & open-core evaluation.
  - [docs/research/02-fork-vs-greenfield-and-architecture.md](docs/research/02-fork-vs-greenfield-and-architecture.md) — Fork vs composable build & `AI Agent Connector v1` contract.
  - [AGENTS.md](AGENTS.md) — Repository guidelines & development rules.

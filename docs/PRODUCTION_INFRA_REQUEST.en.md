# Production Infrastructure Sizing & Horizontal Scalability Plan: LSM.Comms

[Русский](PRODUCTION_INFRA_REQUEST.md) | **English**

> **Purpose:** Ready-to-use server sizing specification for a Production deployment of **LSM.Comms** (100 employees + external guests, peaking at 20 concurrent calls), network/security/backup/monitoring requirements, and a phased horizontal scaling roadmap up to 1,000+ users.
>
> **Related docs:** [docs/DEPLOY_VDS.en.md](DEPLOY_VDS.en.md) · [docker-compose.prod.yml](../docker-compose.prod.yml) · [docs/SPEC.md](SPEC.md)

---

## 1. Target Workload Profile

- **Users:** ~100 internal employees + external guests/clients/contractors (join via meeting links or guest 1-on-1 chats).
- **Peak call concurrency:** up to **20 simultaneous calls** (~60–100 active media participants with cameras and screen sharing).
- **All-Hands scenario:** periodic town-halls up to **100 participants** in a single room (1–4 active speakers + screen share, remaining viewers using Simulcast / adaptive stream subscription).
- **Server-side recording (LiveKit Egress):**
  - `audio_video` (composite 720p/1080p MP4) — up to **3–5 concurrent recordings**;
  - `audio_only` (lightweight MP3) — up to **10–15 concurrent recordings**.
- **Additional workloads:** persistent corporate messenger (files, photos/videos, voice messages, search), two-way On-Premise Microsoft Exchange (EWS) sync (Calendar, Scheduling Assistant, Mail), signed external AI agent webhooks (`AI Agent Connector v1`), and Self-Hosted Release Hub for Desktop/Android auto-updates.

---

## 2. Production Server Sizing

Two deployment topologies are provided:
- **Option A (Single All-in-One Server)** — fastest path to Production for 100 employees with moderate video recording usage.
- **Option B (2 Servers with Isolated Egress)** — recommended for strict Production SLA so heavy video encoding cannot compete for CPU/RAM with live WebRTC SFU media traffic.

### Option A: Single Production Server (Optimal Start)

| Resource | Recommended (with video recording) | Minimum (`audio_only` / 1 video recording) | Rationale |
|---|---|---|---|
| **CPU** | **16 vCPU** (x86_64, ≥ 2.5–3.0 GHz, dedicated cores, CPU steal < 2%) | **8 vCPU** | Critical for real-time UDP/SRTP packet forwarding in LiveKit SFU and video compositing in Egress |
| **RAM** | **32 GB** | **16 GB** | Core stack + DB + caches + Egress (each MP4 recording uses 2–3 GB RAM) |
| **Storage (OS + Data)** | **1 TB NVMe / SSD** (RAID 1 or redundant SAN) | **500 GB NVMe / SSD** | ~100 GB for OS/Docker/PostgreSQL/Redis/logs + 400–900 GB for SeaweedFS S3 (files, media, recordings, client binaries) |
| **Network** | **1 Gbps** (symmetric, no UDP shaping) | **500 Mbps – 1 Gbps** | Peak outbound WebRTC traffic at 20 concurrent calls / all-hands is 300–500 Mbps |
| **IP Address** | **1 static public IPv4** *(for external guests & remote staff)* | **1 static IPv4** | Stable WebRTC STUN/TURN requires a direct IP without double NAT |
| **OS** | **Ubuntu 24.04 LTS** or **Debian 12** (x86_64) | **Ubuntu 24.04 LTS** or **Debian 12** (x86_64) | + Docker Engine + Docker Compose v2 |

### Option B: Production with Isolated Recording Node (Recommended for Strict SLA)

| Node | Role | CPU | RAM | Storage | Network |
|---|---|---|---|---|---|
| **Node 1 (`lsm-core-rtc`)** | LiveKit SFU + TURN, Core API, Web/PWA, Reverse Proxy, PostgreSQL 16, Redis 7, SeaweedFS S3 | **8–12 vCPU** (dedicated) | **16–24 GB** | **1 TB NVMe / SSD** (RAID 1 / SAN) | **1 Gbps**, public IPv4 |
| **Node 2 (`lsm-egress-01`)** | Dedicated `livekit-egress` worker (video/audio recording, upload to SeaweedFS S3) | **8–12 vCPU** | **16 GB** | **100 GB SSD** (temp buffers) | **1 Gbps** (private network to Node 1 is sufficient) |

> **Why Option B is more resilient:** `livekit-egress` runs headless Chromium + GStreamer/FFmpeg for composite MP4 recording. Isolating it on a dedicated VM guarantees that 4–5 concurrent recordings never introduce jitter or packet loss in live LiveKit SFU calls.

---

## 3. Resource Breakdown

### 3.1. CPU & RAM per Component

| Component | Peak CPU | RAM | Workload Characteristics |
|---|---|---|---|
| **LiveKit SFU + built-in TURN** | 4–6 vCPU | 2–4 GB | RTP/SRTP routing (no transcoding), Simulcast, TURN relay for strict NAT clients |
| **LiveKit Egress** | 6–8 vCPU | 12–16 GB | ~2–3 vCPU & 2–3 GB RAM per MP4 video recording; ~0.25 vCPU & ~200 MB RAM per MP3 audio recording |
| **PostgreSQL 16** | 2 vCPU | 2–4 GB | Chats, meetings, schedules, permissions, audit trail, file & release metadata |
| **Redis 7** | 0.5–1 vCPU | 0.5–1 GB | LiveKit room state, Egress job queue, pub/sub |
| **SeaweedFS (S3)** | 1–2 vCPU | 2 GB | Chat attachments, media, voice notes, meeting recordings, Desktop/Android client releases |
| **Core API (Node.js + Socket.IO)** | 2 vCPU | 1–2 GB | REST API, WebSocket signaling for calls & chats, Exchange EWS, AI agent webhooks |
| **Web (Nginx) + Reverse Proxy (Caddy)** | 0.5–1 vCPU | 0.5 GB | SPA/PWA static serving, TLS termination, HTTP/2–3, WebSocket proxy |
| **OS, Page Cache, Deploy Headroom** | 1 vCPU | 2–4 GB | Docker image builds, system services, monitoring exporters |

### 3.2. Bandwidth Estimation

- Average camera uplink (Simulcast 720p + audio): **~1.5–2.5 Mbps**.
- Screen share uplink (1080p high-clarity text/code): **~2–4 Mbps**.
- At 20 parallel calls (~80 active participants) or a 100-person all-hands, total SFU throughput is **150–350 Mbps** typical peak and up to **450–500 Mbps** with simultaneous screen shares and TURN relay.
- **Recommendation:** dedicated **1 Gbps** link with zero UDP packet throttling.

### 3.3. Disk Capacity & Quotas

| Data Category | Estimated Volume | Storage Recommendation |
|---|---|---|
| OS, Docker images, logs, WAL | 40–60 GB | Separate partition or strict `json-file` / `journald` log rotation |
| PostgreSQL (100 users, 1–2 years) | 10–30 GB | NVMe/SSD with low `fsync` latency |
| Chat files, photos, videos, voice notes | 100–250 GB / year | SeaweedFS S3 + per-file size limits in Admin Panel |
| Client release binaries (macOS/Win + Android APK) | 10–30 GB | Retain latest 5–10 versions in Release Hub |
| Meeting recording archive | ~0.6–1 GB/hr (`audio_video`), ~40–60 MB/hr (`audio_only`) | 90–180 day retention policy + global quota in Admin Panel |

---

## 4. Network, DNS, and Security Matrix

### 4.1. DNS Records
- `comms.<domain>` → `Node 1` (Web/PWA, REST API, Socket.IO, Self-Hosted Release Hub)
- `rtc.<domain>` → `Node 1` (LiveKit SFU WebSocket `wss://rtc.<domain>` and built-in STUN/TURN)

### 4.2. Firewall Matrix

**Inbound (to LSM.Comms server):**

| Port / Protocol | Source | Purpose | Required |
|---|---|---|---|
| `80/tcp` | Clients / Let's Encrypt | HTTP → HTTPS redirect, ACME HTTP-01 | Yes (or internal-only with corp cert) |
| `443/tcp`, `443/udp` | All clients (internal + guests) | HTTPS, WSS (Socket.IO & LiveKit Signaling), HTTP/3 | **Mandatory** |
| `7881/tcp` | All clients | WebRTC over TCP fallback | **Mandatory** |
| `7882/udp` | All clients | WebRTC media UDP mux (single port) | **Mandatory** |
| `3478/udp` | All clients | Built-in STUN / TURN UDP | **Mandatory** |
| `5349/tcp` | All clients | TURN over TLS (strict corporate proxies/firewalls) | **Recommended** |
| `22/tcp` | Admin subnet / Bastion | SSH administration (key-only) | Restrict by IP |

> **Option B note:** Between `Node 1` and `Node 2`, allow `6379/tcp` (Redis), `7880/tcp` (LiveKit HTTP/WS), and `8333/tcp` (SeaweedFS S3) **strictly over a private network / VLAN**, never exposed publicly.

**Outbound (from LSM.Comms server):**

| Destination | Port / Protocol | When Needed |
|---|---|---|
| Corporate **Exchange (EWS)** | `443/tcp` | Calendar sync, Scheduling Assistant, Mail tab |
| Corporate **SSO / IdP** (OIDC / SAML / LDAP) | `443/tcp` / `636/tcp` | When integrating corporate SSO |
| **Git repo / Docker Registry** | `443/tcp` / `22/tcp` | Installing & updating platform releases |
| External **AI Agent** server | `443/tcp` | Delivering signed `AI Agent Connector v1` webhooks |
| **Web Push** (FCM / Apple / Mozilla endpoints) | `443/tcp` | Background push notifications for PWA & mobile |

### 4.3. Security & Encryption
- **TLS:** Automatic Let's Encrypt via Caddy, or corporate wildcard/SAN certificate for `comms.<domain>` and `rtc.<domain>`.
- **Data encryption:** Media encrypted in transit via `DTLS-SRTP`; Exchange EWS credentials encrypted at rest (`AES-256-GCM`); `NODE_ENV=production` refuses startup with default dev secrets.
- **Internal isolation:** PostgreSQL (`5432`), Redis (`6379`), SeaweedFS (`8333`, `8888`, `9333`), and LiveKit API (`7880`) bind only to the internal Docker network or `127.0.0.1`.

---

## 5. Operations, Backups, and Monitoring

### 5.1. Backup & Disaster Recovery
- **Targets:** RPO ≤ 24h (or ≤ 1h with PostgreSQL WAL archiving), RTO ≤ 1h.
- **PostgreSQL:** Daily automated compressed/encrypted `pg_dump` to off-host storage (corporate S3 / NAS / backup server), 14–30 day retention.
- **SeaweedFS S3:** Scheduled incremental sync (`rclone` / S3 replication / SAN snapshot) to ≥ 1 TB external storage.
- **Configs & secrets:** Back up `.env`, `infra/livekit/*.prod.yaml`, and `infra/seaweedfs/s3.prod.config.json` in your secret manager (Vault / KeePass).

### 5.2. Monitoring & Alerting
Connect to **Prometheus + Grafana + Alertmanager** (or Zabbix):
- **Host metrics (`node_exporter`):** CPU usage, **CPU steal** (critical for WebRTC), RAM/OOM, disk usage (alert at > 75% and > 85%), IOPS, network bandwidth, UDP packet drops/retransmits.
- **LiveKit metrics (`/metrics` on port `6789`):** active rooms, participants, bitrate, packet loss, ICE/TURN errors.
- **Healthchecks:** `GET https://comms.<domain>/health` (API + PostgreSQL + Redis + LiveKit), Docker container health (`cAdvisor`).

---

## 6. Horizontal Scaling Plan (100 → 300 → 1,000+ Users)

### 6.1. Scaling Triggers

| Metric / Symptom | Threshold | Action |
|---|---|---|
| Peak `livekit-egress` CPU or recording queue | > 2–3 concurrent video recordings on shared host | Move `livekit-egress` to a dedicated VM (Option B) |
| SFU bandwidth or `livekit` CPU | > 65–70% CPU or > 650 Mbps peak | Add a second `livekit-server` node sharing the same Redis |
| SeaweedFS disk usage or IOPS | > 75% disk or rising write latency | Add SeaweedFS volume servers or point `S3_ENDPOINT` to corporate S3 / Ceph |
| Persistent WebSocket connections (> 500–1,000) | `api` CPU > 60% or zero-downtime HA required | Run 2+ `api` replicas behind a load balancer with `@socket.io/redis-adapter` |

### 6.2. Phased Growth Roadmap

#### Phase 1: 100 Users, up to 20 Concurrent Calls
- **Topology:** 1 host (`16 vCPU / 32 GB RAM / 1 TB NVMe`) or 2 hosts (Core+SFU + dedicated Egress).
- **Orchestration:** Docker Compose (`docker-compose.prod.yml`) + Caddy TLS + `systemd` autodeploy or CI/CD.

#### Phase 2: 250–500 Users, 40–60 Concurrent Calls
- **Dedicated Media Layer:**
  - 2 `livekit-server` nodes clustered over shared Redis (LiveKit automatically distributes rooms across nodes).
  - 2+ `livekit-egress` workers (horizontal scaling out-of-the-box via Redis job queue + `cpu_cost` tuning).
  - Dedicated TURN (`coturn` or dedicated LiveKit TURN on `443/tcp`) if many users sit behind restrictive corporate proxies.
- **Dedicated Data Layer:**
  - PostgreSQL on a dedicated VM or Managed/Patroni HA cluster (+ PgBouncer).
  - Redis Sentinel / HA.
  - Distributed SeaweedFS cluster or migration to enterprise S3 (only requires updating `S3_ENDPOINT` and syncing buckets).

#### Phase 3: 1,000+ Users, High SLA (Active-Active / Kubernetes)
- **Orchestration:** Corporate **Kubernetes** (official Helm charts for LiveKit SFU & Egress + HPA Deployments for `apps/api` and `apps/web`).
- **Core API:** 2–4 replicas behind an L7 Load Balancer (Nginx Ingress / Envoy / HAProxy) with `@socket.io/redis-adapter` for cross-instance real-time signaling (chats, ringing, presence).
- **High Availability:**
  - PostgreSQL HA (Patroni / Streaming Replication);
  - Redis Cluster / Sentinel;
  - Replicated S3-compatible object storage (Ceph RGW / MinIO Cluster / SeaweedFS Cluster);
  - Geo-distributed LiveKit SFU nodes for multi-region offices.

---

## 7. Infrastructure Readiness Checklist

- [ ] VM(s) or bare-metal host(s) provisioned per **Option A** or **Option B**.
- [ ] Ubuntu 24.04 LTS / Debian 12, Docker Engine, and Docker Compose v2 installed.
- [ ] DNS A records `comms.<domain>` and `rtc.<domain>` configured.
- [ ] Inbound ports opened (`80/tcp`, `443/tcp+udp`, `7881/tcp`, `7882/udp`, `3478/udp`, optionally `5349/tcp`).
- [ ] Outbound connectivity verified for Exchange EWS / IdP / Registry (as needed).
- [ ] TLS certificates prepared (or ACME enabled for Let's Encrypt).
- [ ] External backup target allocated and SSH access provisioned.

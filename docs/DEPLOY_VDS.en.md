# Deploying LSM.Comms (Docker Compose + Caddy TLS)

[Русский](DEPLOY_VDS.md) | **English**

This guide covers deploying **LSM.Comms** on a Linux server using Docker Compose and an external reverse proxy (Caddy) with automatic TLS. For hardware sizing, firewall matrices, and multi-node horizontal scaling, see [docs/PRODUCTION_INFRA_REQUEST.en.md](PRODUCTION_INFRA_REQUEST.en.md).

---

## 1. Prerequisites, DNS, and Firewall Ports

### Server Requirements
- Linux x86_64 (**Ubuntu 24.04 LTS** or **Debian 12**)
- Docker Engine + Docker Compose v2
- Static public IPv4 (no double NAT for reliable WebRTC STUN/TURN)

### DNS Records
Create **2 A records** pointing to your server IP:
- `comms.<your-domain>` — Web/PWA client, REST API, Socket.IO, Self-Hosted Release Hub
- `rtc.<your-domain>` — LiveKit SFU WebSocket (`wss://rtc.<your-domain>`) and built-in STUN/TURN

### Firewall Ports
Open the following inbound ports:
- `80/tcp`, `443/tcp+udp` — Caddy (TLS + HTTP/2 + HTTP/3 + WSS)
- `7881/tcp` — WebRTC over TCP fallback
- `7882/udp` — WebRTC media UDP mux (single port — no wide `50000–60000/udp` range required)
- `3478/udp` — LiveKit built-in STUN/TURN UDP
- `5349/tcp` *(recommended)* — TURN over TLS for strict corporate firewalls/proxies

---

## 2. Secrets and Production Configs

```bash
# 1. Create .env with unique production secrets
cp .env.example .env
# Generate strong random values for:
#   JWT_SECRET, EXCHANGE_ENCRYPTION_KEY, POSTGRES_PASSWORD,
#   S3_ACCESS_KEY, S3_SECRET_KEY, LIVEKIT_API_KEY, LIVEKIT_API_SECRET
# Set your public domains:
#   WEB_URL=https://comms.<your-domain>
#   API_PUBLIC_URL=https://comms.<your-domain>
#   LIVEKIT_PUBLIC_URL=wss://rtc.<your-domain>

# 2. Create LiveKit and SeaweedFS production configs from templates
cp infra/livekit/livekit.prod.yaml.example infra/livekit/livekit.prod.yaml
cp infra/livekit/egress.prod.yaml.example infra/livekit/egress.prod.yaml
cp infra/seaweedfs/s3.config.json infra/seaweedfs/s3.prod.config.json
# Update keys and domain in those files to match .env
```

> **Security note:** With `NODE_ENV=production`, `apps/api/src/env.ts` strictly blocks startup if default dev secrets are still configured.

---

## 3. Build, Database Migration, and Startup

```bash
# Start the core production stack (without heavy video encoding Egress):
docker compose -f docker-compose.prod.yml up -d --build

# Apply database schema (on initial deploy and after schema updates):
docker compose -f docker-compose.prod.yml exec api pnpm --filter @lsm/api db:push

# Optional: enable server-side meeting recording (LiveKit Egress -> SeaweedFS S3):
docker compose -f docker-compose.prod.yml --profile recording up -d
```

Verify health:
```bash
curl -sf https://comms.<your-domain>/health
```

---

## 4. Configure Caddy Reverse Proxy

Add the site blocks from [`infra/caddy/Caddyfile.example`](../infra/caddy/Caddyfile.example) to your server's `Caddyfile` (replacing the placeholder domains) and reload Caddy (`caddy reload`).

---

## 5. Initial Post-Deploy Setup

1. Open `https://comms.<your-domain>` and register the first user — they automatically receive the `admin` role.
2. Open **Admin Panel → Quotas & Policies**:
   - On resource-constrained pilot servers, set a global storage quota (e.g. `10–15 GB`) and optionally disable `audio_video` recording while keeping lightweight `audio_only` MP3 recording enabled.
3. Verify `https://comms.<your-domain>/api/v1/push/vapid-public-key` (PWA Web Push activates automatically over HTTPS).

---

## 6. Building & Publishing Desktop and Android Client Releases

LSM.Comms includes a built-in **Self-Hosted Release Hub** (no external app stores or GitHub Releases required; all binaries are verified via `SHA-256`):

```bash
# 1. Bump version across Desktop and Android manifests
pnpm version:bump 0.2.0

# 2. Build Desktop installers (macOS arm64 DMG / Windows x64 NSIS & Portable)
npm --prefix apps/desktop run pack:mac
npm --prefix apps/desktop run pack:win

# 3. Build signed Android APK (auto-generates & reuses a stable pilot keystore in ~/.lsm-comms/)
npm --prefix apps/mobile run build:android

# 4. Publish artifacts to your LSM.Comms server (or upload via Admin Panel -> Releases)
pnpm release:publish
```

---

## 7. Automated Deploy on Push to `main` (`systemd` Poller)

To automatically update the server on every push to `main` without GitHub Actions or inbound webhooks, use the `systemd` timer templates in `infra/deploy/` with a **read-only GitHub Deploy Key**:

1. **Create directories and a read-only Deploy Key:**
   ```bash
   sudo mkdir -p /var/lib/lsm-comms-autodeploy/{bin,ssh,state,repo,docker}
   sudo chown -R <deploy-user>:<deploy-user> /var/lib/lsm-comms-autodeploy
   chmod 700 /var/lib/lsm-comms-autodeploy/ssh

   ssh-keygen -t ed25519 -N "" -C "lsm-comms-vds-autodeploy" -f /var/lib/lsm-comms-autodeploy/ssh/id_ed25519
   ssh-keyscan -t ed25519 github.com > /var/lib/lsm-comms-autodeploy/ssh/known_hosts
   ```
   Add `/var/lib/lsm-comms-autodeploy/ssh/id_ed25519.pub` under **Settings → Deploy keys** with **read-only** access.

2. **Install configuration and scripts:**
   ```bash
   cp infra/deploy/autodeploy.env.example /var/lib/lsm-comms-autodeploy/config.env
   chmod 600 /var/lib/lsm-comms-autodeploy/config.env
   # Set REPO_URL=git@github.com:<org>/<repo>.git and HEALTHCHECK_URL=https://comms.<your-domain>/api/v1/auth/providers

   install -m 755 infra/deploy/autodeploy.sh infra/deploy/deploy-local.sh /var/lib/lsm-comms-autodeploy/bin/
   install -m 644 infra/deploy/rsync-exclude /var/lib/lsm-comms-autodeploy/bin/
   ```

3. **Enable `systemd` units:**
   Copy the unit files from `infra/deploy/systemd/` to `/etc/systemd/system/` (substituting `<deploy-user>`), then enable the timer:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now lsm-comms-autodeploy.timer
   ```

4. **Manual trigger & logs:**
   ```bash
   sudo systemctl start lsm-comms-autodeploy.service
   systemctl list-timers lsm-comms-autodeploy.timer --no-pager
   journalctl -u lsm-comms-autodeploy.service -n 100 --no-pager
   ```

During updates, `autodeploy.sh` syncs code into `/opt/lsm-comms` while preserving `.env`, `docker-compose.override.yml`, and production configs (`infra/deploy/rsync-exclude`), and `deploy-local.sh` rebuilds and restarts only `api` (after `db:push` and `/health` + `APP_REVISION` verification) and `web`, leaving `postgres`, `redis`, `seaweedfs`, `livekit`, and `livekit-egress` untouched.

#!/usr/bin/env bash
set -euo pipefail

revision="${1:-manual-$(date -u +%Y%m%dT%H%M%SZ)}"
DEPLOY_DIR="${DEPLOY_DIR:-/opt/lsm-comms}"
COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-lsm-comms}"
HEALTHCHECK_URL="${HEALTHCHECK_URL:-}"
API_CONTAINER="${API_CONTAINER:-lsm-prod-api}"
WEB_CONTAINER="${WEB_CONTAINER:-lsm-prod-web}"
AI_AGENT_CONTAINER="${AI_AGENT_CONTAINER:-lsm-prod-ai-agent}"

log() {
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] deploy: $*"
}

fail() {
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] deploy ERROR: $*" >&2
  exit 1
}

compose() {
  local -a args=(
    --project-name "$COMPOSE_PROJECT_NAME"
    --project-directory "$DEPLOY_DIR"
    --env-file "$DEPLOY_DIR/.env"
    -f "$DEPLOY_DIR/docker-compose.prod.yml"
  )
  if [[ -f "$DEPLOY_DIR/docker-compose.override.yml" ]]; then
    args+=(-f "$DEPLOY_DIR/docker-compose.override.yml")
  fi
  docker compose "${args[@]}" "$@"
}

extract_image_repo() {
  local img="$1"
  local last_part="${img##*/}"
  if [[ "$last_part" == *:* ]]; then
    printf '%s\n' "${img%:*}"
  else
    printf '%s\n' "$img"
  fi
}

# Preflight checks
test -d "$DEPLOY_DIR" || fail "DEPLOY_DIR '$DEPLOY_DIR' does not exist"
test -r "$DEPLOY_DIR/.env" || fail "$DEPLOY_DIR/.env is missing or unreadable"
test -r "$DEPLOY_DIR/docker-compose.prod.yml" || fail "$DEPLOY_DIR/docker-compose.prod.yml is missing"
test -r "$DEPLOY_DIR/Dockerfile.api" || fail "$DEPLOY_DIR/Dockerfile.api is missing"
test -r "$DEPLOY_DIR/Dockerfile.web" || fail "$DEPLOY_DIR/Dockerfile.web is missing"

web_port=$(awk -F= '/^LSM_WEB_BIND_PORT=/{val=$2; gsub(/[\r\n"'\''[:space:]]/, "", val); print val; exit}' "$DEPLOY_DIR/.env")
web_port="${web_port:-8080}"
[[ "$web_port" =~ ^[0-9]+$ ]] || fail "Invalid LSM_WEB_BIND_PORT in .env: '$web_port'"

# Snapshot current images to :prev for rollback without printing secrets
api_image=$(docker inspect --format '{{.Config.Image}}' "$API_CONTAINER" 2>/dev/null || true)
api_image="${api_image:-${COMPOSE_PROJECT_NAME}-api:latest}"
api_repo=$(extract_image_repo "$api_image")
api_latest="${api_repo}:latest"
api_prev="${api_repo}:prev"
has_prev_api=false
if docker image inspect "$api_image" >/dev/null 2>&1; then
  docker tag "$api_image" "$api_prev"
  has_prev_api=true
fi

web_image=$(docker inspect --format '{{.Config.Image}}' "$WEB_CONTAINER" 2>/dev/null || true)
web_image="${web_image:-${COMPOSE_PROJECT_NAME}-web:latest}"
web_repo=$(extract_image_repo "$web_image")
web_latest="${web_repo}:latest"
web_prev="${web_repo}:prev"
has_prev_web=false
if docker image inspect "$web_image" >/dev/null 2>&1; then
  docker tag "$web_image" "$web_prev"
  has_prev_web=true
fi

has_ai_agent=false
has_prev_ai=false
if [[ -f "$DEPLOY_DIR/Dockerfile.ai-agent" ]]; then
  has_ai_agent=true
  ai_image=$(docker inspect --format '{{.Config.Image}}' "$AI_AGENT_CONTAINER" 2>/dev/null || true)
  ai_image="${ai_image:-${COMPOSE_PROJECT_NAME}-ai-agent:latest}"
  ai_repo=$(extract_image_repo "$ai_image")
  ai_latest="${ai_repo}:latest"
  ai_prev="${ai_repo}:prev"
  if docker image inspect "$ai_image" >/dev/null 2>&1; then
    docker tag "$ai_image" "$ai_prev"
    has_prev_ai=true
  fi
fi

log "Starting build for revision '$revision' (project=$COMPOSE_PROJECT_NAME, web_port=$web_port)"
if [[ "$has_ai_agent" == true ]]; then
  compose build api web ai-agent
else
  compose build api web
fi

log "Applying additive DB schema updates (db:push) before container swap"
compose run --rm --no-deps api sh -c 'pnpm --filter @lsm/api db:push < /dev/null'

log "Recreating api container with APP_REVISION=$revision"
export APP_REVISION="$revision"
compose up -d --no-deps api

api_ready=false
for _ in $(seq 1 45); do
  health_status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$API_CONTAINER" 2>/dev/null || echo "missing")
  if [[ "$health_status" == "healthy" ]]; then
    health_json=$(docker exec "$API_CONTAINER" wget -qO- http://127.0.0.1:4000/health 2>/dev/null || true)
    env_rev=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$API_CONTAINER" 2>/dev/null | grep -Fx "APP_REVISION=${revision}" || true)
    if [[ "$health_json" == *'"status":"ok"'* ]] && [[ -n "$env_rev" ]]; then
      api_ready=true
      break
    fi
  fi
  sleep 2
done

if [[ "$api_ready" != true ]]; then
  log "API container failed health/revision check; dumping last 100 log lines"
  docker logs --tail 100 "$API_CONTAINER" >&2 || true
  if [[ "$has_prev_api" == true ]]; then
    log "Rolling back api image to $api_prev"
    docker tag "$api_prev" "$api_latest"
    prev_rev=""
    if [[ -r "$DEPLOY_DIR/.deployed-revision" ]]; then
      prev_rev=$(tr -d '\r\n[:space:]' < "$DEPLOY_DIR/.deployed-revision")
    fi
    APP_REVISION="$prev_rev" compose up -d --no-deps --no-build api || true
  fi
  fail "API failed to become healthy for revision '$revision'"
fi

log "Force-recreating web container so nginx resolves new api IP"
compose up -d --no-deps --force-recreate web

web_ready=false
for _ in $(seq 1 15); do
  if curl -fsS --max-time 5 "http://127.0.0.1:${web_port}/" >/dev/null 2>&1 \
    && curl -fsS --max-time 5 "http://127.0.0.1:${web_port}/api/v1/auth/providers" 2>/dev/null | grep -q '"local"'; then
    web_ready=true
    break
  fi
  sleep 2
done

if [[ "$web_ready" != true ]]; then
  log "Web container failed local proxy check; dumping last 50 log lines"
  docker logs --tail 50 "$WEB_CONTAINER" >&2 || true
  if [[ "$has_prev_web" == true ]]; then
    log "Rolling back web image to $web_prev"
    docker tag "$web_prev" "$web_latest"
    compose up -d --no-deps --no-build --force-recreate web || true
  fi
  fail "Web failed to pass local health/proxy check for revision '$revision'"
fi

if [[ "$has_ai_agent" == true ]]; then
  log "Recreating ai-agent (Plushkin Pool Supervisor) container"
  compose up -d --no-deps --force-recreate ai-agent
  ai_ready=false
  for _ in $(seq 1 20); do
    ai_health=$(docker exec "$AI_AGENT_CONTAINER" wget -qO- http://127.0.0.1:4150/health 2>/dev/null || true)
    if [[ "$ai_health" == *'"status":"ok"'* ]]; then
      ai_ready=true
      break
    fi
    sleep 2
  done
  if [[ "$ai_ready" != true ]]; then
    log "ai-agent failed health check; dumping last 60 log lines"
    docker logs --tail 60 "$AI_AGENT_CONTAINER" >&2 || true
    if [[ "$has_prev_ai" == true ]]; then
      log "Rolling back ai-agent image to $ai_prev"
      docker tag "$ai_prev" "$ai_latest"
      compose up -d --no-deps --no-build --force-recreate ai-agent || true
    fi
    fail "ai-agent failed health check for revision '$revision'"
  fi
  log "ai-agent (Plushkin) is healthy"
fi

if [[ -n "$HEALTHCHECK_URL" ]]; then
  ext_ready=false
  for _ in $(seq 1 5); do
    if curl -fsS --max-time 15 "$HEALTHCHECK_URL" >/dev/null 2>&1; then
      ext_ready=true
      break
    fi
    sleep 2
  done
  if [[ "$ext_ready" != true ]]; then
    fail "External healthcheck failed for $HEALTHCHECK_URL"
  fi
  log "External healthcheck passed: $HEALTHCHECK_URL"
fi

printf '%s\n' "$revision" > "$DEPLOY_DIR/.deployed-revision"
docker image prune -f >/dev/null 2>&1 || true
log "Deployment succeeded for revision '$revision'"

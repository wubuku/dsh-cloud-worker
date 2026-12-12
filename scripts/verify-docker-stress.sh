#!/usr/bin/env bash
#
# End-to-end Docker 512MB read-only container build + high-concurrency stress test.
#
# 1. Ensures vendor/deepseek-harness submodule is populated (reusing main checkout if available).
# 2. Runs `bash scripts/release.sh batch-hardening` (real DSH tests + Docker image build + read-only smoke).
# 3. Boots a `--read-only --memory 512m` container with MAX_CONCURRENT_TURNS=18, MAX_ACTIVE_HANDLES=36.
# 4. Runs `scripts/stress-concurrent-turns.mjs` directly against the container over real TCP.
# 5. Prints container memory stats + OOMKilled status and cleans up.
#
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

WAVES="${WAVES:-10}"
SLOW_MS="${SLOW_MS:-3000}"
STRESS_PORT="${STRESS_PORT:-13199}"
SECRET="${STRESS_SECRET:-stress-internal-secret}"
IMAGE_TAG="dsh-cloud-worker:batch-hardening"
CNAME="dsh-worker-stress-512m-$$"

cleanup() {
  docker rm -f "$CNAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if [ ! -f vendor/deepseek-harness/package.json ]; then
  REF_DIR="/Users/yangjiefeng/Documents/wubuku/dsh-cloud-worker/vendor/deepseek-harness"
  if [ -d "$REF_DIR" ]; then
    git submodule update --init --reference "$REF_DIR" vendor/deepseek-harness
  else
    git submodule update --init --recursive vendor/deepseek-harness
  fi
fi

echo "==> [1/2] Building image and running read-only smoke via release.sh"
bash scripts/release.sh batch-hardening

echo "==> [2/2] Stress-testing real --read-only --memory 512m container (${WAVES} waves)"
docker run -d --name "$CNAME" \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --memory 512m \
  --add-host=host.docker.internal:host-gateway \
  -p "127.0.0.1:${STRESS_PORT}:3100" \
  -e WORKER_INTERNAL_SECRET="$SECRET" \
  -e MAX_CONCURRENT_TURNS=18 \
  -e MAX_ACTIVE_HANDLES=36 \
  "$IMAGE_TAG" >/dev/null

READY=0
for _ in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:${STRESS_PORT}/internal/v1/health" 2>/dev/null | grep -q '"status":"UP"'; then
    READY=1
    break
  fi
  sleep 0.5
done
if [ "$READY" -ne 1 ]; then
  echo "error: stress container did not become healthy" >&2
  docker logs "$CNAME" >&2 || true
  exit 1
fi

node scripts/stress-concurrent-turns.mjs \
  --target-url="http://127.0.0.1:${STRESS_PORT}" \
  --upstream-host=host.docker.internal \
  --waves="$WAVES" \
  --slow-ms="$SLOW_MS" \
  --secret="$SECRET"

echo "--- CONTAINER STATS ---"
docker stats --no-stream "$CNAME"
echo "OOMKilled=$(docker inspect --format '{{.State.OOMKilled}}' "$CNAME")"

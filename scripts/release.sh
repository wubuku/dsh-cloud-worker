#!/usr/bin/env bash
#
# Local-only verification & release pipeline for dsh-cloud-worker.
#
# Runs the real DSH kernel test suite, builds the image, boots it with a
# read-only root filesystem, smoke-tests health/metrics, then optionally pushes
# to any container registry or exports an offline image archive.
#
# Usage:
#   bash scripts/release.sh [VERSION] [--push] [--export]
#
# Environment:
#   IMAGE_REPO       image repository/tag prefix (default: dsh-cloud-worker)
#   IMAGE_PLATFORM   target platform for push/export, e.g. linux/amd64
#                    (when set, push/export rebuild with docker buildx)
#   SMOKE_PORT       fixed host port for the smoke container (default: random)
#   SMOKE_SECRET     value of WORKER_INTERNAL_SECRET in the smoke container
#
# Examples:
#   bash scripts/release.sh v0.1.0
#   IMAGE_REPO=registry.example.com/team/dsh-cloud-worker bash scripts/release.sh v0.1.0 --push
#   IMAGE_PLATFORM=linux/amd64 IMAGE_REPO=registry.example.com/team/dsh-cloud-worker \
#     bash scripts/release.sh v0.1.0 --push --export
#
set -euo pipefail

VERSION="dev"
DO_PUSH=0
DO_EXPORT=0

usage() {
  sed -n '3,30p' "$0" | sed 's/^# \{0,1\}//'
}

for arg in "$@"; do
  case "$arg" in
    --push) DO_PUSH=1 ;;
    --export) DO_EXPORT=1 ;;
    -h|--help) usage; exit 0 ;;
    -*)
      echo "error: unknown option: $arg" >&2
      usage >&2
      exit 1
      ;;
    *)
      VERSION="$arg"
      ;;
  esac
done

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

IMAGE_REPO="${IMAGE_REPO:-dsh-cloud-worker}"
IMAGE_PLATFORM="${IMAGE_PLATFORM:-}"
SMOKE_SECRET="${SMOKE_SECRET:-local-smoke-secret}"
IMAGE_TAG="${IMAGE_REPO}:${VERSION}"
SMOKE_IMAGE="dsh-cloud-worker:smoke-${VERSION}"
CONTAINER="dsh-cloud-worker-smoke-$$"
DIST_DIR="$ROOT_DIR/dist"
EXPORT_FILE="dsh-cloud-worker-${VERSION}.tar.gz"

for tool in docker npm node curl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "error: missing required tool: $tool" >&2; exit 1; }
done

DSH_DIR="$ROOT_DIR/vendor/deepseek-harness"
[ -f "$DSH_DIR/package.json" ] || {
  echo "error: vendor/deepseek-harness is missing; run: git submodule update --init --recursive" >&2
  exit 1
}

echo "==> [1/4] Real DSH kernel tests"
if [ ! -d "$DSH_DIR/node_modules" ]; then
  echo "--- installing upstream workspace deps"
  (cd "$DSH_DIR" && pnpm install --frozen-lockfile --ignore-scripts)
fi
if [ ! -f "$DSH_DIR/packages/core/session/lib/index.js" ]; then
  echo "--- compiling upstream Host library artifacts"
  (cd "$DSH_DIR" && pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries)
fi
npm run link:runtime
npm test

echo "==> [2/4] Building image ${SMOKE_IMAGE}"
docker build -t "$SMOKE_IMAGE" .

echo "==> [3/4] Read-only container smoke test"
cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if [ -n "${SMOKE_PORT:-}" ]; then
  PUBLISH="127.0.0.1:${SMOKE_PORT}:3100"
else
  PUBLISH="127.0.0.1::3100"
fi

docker run -d --name "$CONTAINER" \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --memory 512m \
  -p "$PUBLISH" \
  -e WORKER_INTERNAL_SECRET="$SMOKE_SECRET" \
  "$SMOKE_IMAGE" >/dev/null

if [ -z "${SMOKE_PORT:-}" ]; then
  SMOKE_PORT="$(docker port "$CONTAINER" 3100/tcp | head -n 1 | awk -F: '{print $NF}')"
fi
BASE_URL="http://127.0.0.1:${SMOKE_PORT}/internal/v1"

READY=0
for _ in $(seq 1 40); do
  if curl -fsS "${BASE_URL}/health" 2>/dev/null | grep -q '"status":"UP"'; then
    READY=1
    break
  fi
  sleep 0.5
done
if [ "$READY" -ne 1 ]; then
  echo "error: read-only container did not become healthy" >&2
  docker logs "$CONTAINER" >&2 || true
  exit 1
fi

HEALTH="$(curl -fsS "${BASE_URL}/health")"
METRICS="$(curl -fsS "${BASE_URL}/metrics")"
echo "health: ${HEALTH}"
printf '%s\n' "$METRICS" | head -n 10
printf '%s\n' "$METRICS" | grep -q '^dsh_cloud_worker_active_turns ' || {
  echo "error: metrics endpoint missing dsh_cloud_worker_active_turns" >&2
  exit 1
}
echo "read_only smoke PASSED"

docker rm -f "$CONTAINER" >/dev/null
trap - EXIT

echo "==> [4/4] Publish"
if [ -z "$IMAGE_PLATFORM" ]; then
  docker tag "$SMOKE_IMAGE" "$IMAGE_TAG"
  echo "tagged: ${IMAGE_TAG}"
fi

if [ "$DO_PUSH" -eq 1 ]; then
  if [ -n "$IMAGE_PLATFORM" ]; then
    docker buildx build --platform "$IMAGE_PLATFORM" -t "$IMAGE_TAG" --push .
  else
    docker push "$IMAGE_TAG"
  fi
  echo "pushed: ${IMAGE_TAG}"
fi

if [ "$DO_EXPORT" -eq 1 ]; then
  mkdir -p "$DIST_DIR"
  if [ -n "$IMAGE_PLATFORM" ]; then
    TMP_TAR="$DIST_DIR/.dsh-cloud-worker-${VERSION}.tar"
    docker buildx build --platform "$IMAGE_PLATFORM" -t "$IMAGE_TAG" \
      --output "type=docker,dest=${TMP_TAR}" .
    gzip -n -c "$TMP_TAR" > "$DIST_DIR/$EXPORT_FILE"
    rm -f "$TMP_TAR"
  else
    docker save "$IMAGE_TAG" | gzip -n > "$DIST_DIR/$EXPORT_FILE"
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$DIST_DIR" && sha256sum "$EXPORT_FILE" > "${EXPORT_FILE}.sha256")
  else
    (cd "$DIST_DIR" && shasum -a 256 "$EXPORT_FILE" > "${EXPORT_FILE}.sha256")
  fi
  echo "exported: ${DIST_DIR}/${EXPORT_FILE}"
  echo "checksum: ${DIST_DIR}/${EXPORT_FILE}.sha256"
  echo "load with: gzip -dc ${DIST_DIR}/${EXPORT_FILE} | docker load"
fi

SIZE="$(docker image inspect "$IMAGE_TAG" --format '{{.Size}}' 2>/dev/null || echo 0)"
echo "image: ${IMAGE_TAG} ($((SIZE / 1024 / 1024)) MB)"
echo "done."

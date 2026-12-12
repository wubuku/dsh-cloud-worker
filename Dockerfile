ARG NODE_IMAGE=node:22-alpine

# Stage 1: Install workspace deps inside the pinned deepseek-harness submodule
# and stage ONLY the runtime closure imported by this worker (~32 packages).
FROM ${NODE_IMAGE} AS stage
WORKDIR /workspace

RUN corepack enable

# Copy pinned upstream DSH workspace (provided via vendor/deepseek-harness submodule)
COPY vendor/deepseek-harness ./vendor/deepseek-harness
COPY package.json ./
COPY scripts ./scripts

# Install dependencies if vendor/deepseek-harness/node_modules was not pre-populated
RUN if [ ! -d vendor/deepseek-harness/node_modules ]; then \
      cd vendor/deepseek-harness && pnpm install --frozen-lockfile --ignore-scripts; \
    fi

# Compile + bundle the Host library artifacts (`lib/`) that the Worker's
# runtime closure resolves. Skips the Desktop and Client faces entirely.
RUN cd vendor/deepseek-harness && \
      pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries

# Source changes must not invalidate the expensive upstream dependency layer.
COPY src ./src

RUN node scripts/stage-runtime.mjs /workspace/vendor/deepseek-harness /runtime

# Stage 2: Minimal immutable read-only runtime image
FROM ${NODE_IMAGE}

WORKDIR /app
COPY --from=stage /runtime ./

USER node
EXPOSE 3100

ENV NODE_ENV=production \
    WORKER_PORT=3100 \
    NODE_OPTIONS="--max-old-space-size=384" \
    IDLE_EVICT_MS="60000" \
    LEASE_RENEW_INTERVAL_MS="3000" \
    GRACEFUL_SHUTDOWN_MS="25000" \
    MAX_CONCURRENT_TURNS="32" \
    MAX_ACTIVE_HANDLES="64" \
    LLM_PROXY_TIMEOUT_MS="600000"

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://localhost:' + (process.env.WORKER_PORT || 3100) + '/internal/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "/app/worker/src/index.mjs"]

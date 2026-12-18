# syntax=docker/dockerfile:1
#
# One image for every role: API (default), report worker, insights worker, scheduler, bootstrap.
#   docker run reportflow                                         -> API + dashboard on :3000
#   docker run -e ROLE=worker reportflow node apps/api/dist/worker.js
#
# Built for small size and fast rebuilds:
#  - Dependencies are installed in their own layer, keyed only on package*.json, so code changes
#    do not reinstall packages. BuildKit cache mounts keep the npm cache between builds.
#  - The runtime stage gets production dependencies for the API only (no React, Vite, CDK, TypeScript).
#  - Alpine base, non-root user, tini as PID 1 so SIGTERM reaches Node for graceful shutdown.

ARG NODE_IMAGE=node:22-alpine

# ---- 1. Manifests only: the layer every install depends on -----------------------------------
FROM ${NODE_IMAGE} AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY apps/api/package.json apps/api/
COPY apps/lambdas/package.json apps/lambdas/
COPY apps/web/package.json apps/web/
COPY infra/package.json infra/

# ---- 2. Build: all dependencies, compile TypeScript, build the dashboard ------------------------
FROM manifests AS build
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY apps/api apps/api
COPY apps/web apps/web
RUN npx tsc -b packages/core apps/api && npm run build -w @reportflow/web

# ---- 3. Production dependencies for the API workspace only -------------------------------------
FROM manifests AS prod-deps
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --workspace=@reportflow/api --include-workspace-root=false --no-audit --no-fund

# ---- 4. Runtime -------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
RUN apk add --no-cache tini \
 && mkdir -p /data/files && chown node:node /data/files
ENV NODE_ENV=production PORT=3000 WEB_DIR=/app/apps/web/dist
WORKDIR /app
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=manifests /app/package.json ./
COPY --from=manifests /app/packages/core/package.json packages/core/
COPY --from=manifests /app/apps/api/package.json apps/api/
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/web/dist apps/web/dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/api/dist/server.js"]

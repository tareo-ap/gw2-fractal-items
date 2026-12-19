# Multi-stage build: stage 1 compiles everything, stage 2 copies only the results into a small image.
# Stage 1: install dependencies and build everything
FROM node:24-slim AS build
WORKDIR /app
# Copy the package files first so Docker caches the dependency layer until they change.
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY tsconfig.base.json ./
COPY shared shared
COPY server server
COPY web web
RUN npm run build

# Optional stage (docker compose profile pages-sync): publishes the static export to the pages-data branch.
# Reuses everything from the build stage; only git and ssh are added. It sits before the runtime stage so that a
# plain `docker build .` still builds the runtime image (the last stage).
# Based on `build` on purpose: it already has all dependencies; the bigger image is acceptable.
FROM build AS pages-sync
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /state && chown node:node /state
COPY scripts/pages-data-pushed.yml scripts/
ENV PAGES_WORKFLOW_FILE=/app/scripts/pages-data-pushed.yml
USER node
VOLUME /state
# ENTRYPOINT (not CMD) so that `docker compose run --rm pages-sync once` passes "once" to the script.
ENTRYPOINT ["node", "server/dist/server/src/cli/pagesSync.js"]

# Stage 2: slim runtime image with production dependencies only
FROM node:24-slim
WORKDIR /app
# Defaults of the server; DB_PATH lies on the /data volume so the SQLite file survives.
ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/data/gw2-items.db \
    WEB_DIST=/app/web/dist \
    UPDATE_CHECK=on
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev --workspace server && npm cache clean --force
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/web/dist web/dist
# Run as the unprivileged "node" user, which must own the volume directory.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
WORKDIR /app/server
CMD ["node", "dist/server/src/index.js"]

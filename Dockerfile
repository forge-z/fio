FROM node:24.24.0-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24.24.0-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /data /data/home \
    && touch /data/home/.fio-home && chown node:node /data/home/.fio-home
ENV NODE_ENV=production \
    FIO_DATA_DIR=/data \
    FIO_CONFIG=/data/fio.yaml \
    HOME=/data/home \
    NPM_CONFIG_CACHE=/data/home/.npm
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Fio's Pi adapter, installed into the data directory when Pi is selected.
COPY packages ./packages
RUN chmod +x /app/dist/main.js && ln -s /app/dist/main.js /usr/local/bin/fio
USER node
CMD ["sh", "-c", "if [ ! -f \"$FIO_CONFIG\" ]; then echo 'Fio is waiting for initial configuration. Run: fio setup'; while [ ! -f \"$FIO_CONFIG\" ]; do sleep 2; done; fi; exec fio run"]

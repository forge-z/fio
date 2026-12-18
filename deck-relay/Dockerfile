FROM node:24-bookworm-slim AS build
WORKDIR /usr/src/fio
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /usr/src/fio/package.json ./
COPY --from=build /usr/src/fio/dist/deck ./deck
COPY --from=build /usr/src/fio/node_modules/ws ./node_modules/ws
USER node
EXPOSE 8080
CMD ["node", "deck/relay-entry.js"]

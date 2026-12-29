# syntax=docker/dockerfile:1

# ---- build stage: ставим npm-зависимости ----
FROM alpine:3.22 AS build
RUN apk add --no-cache nodejs npm
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ---- runtime stage: реальное Alpine-окружение для Claude ----
FROM alpine:3.22

# Полезные инструменты "из коробки". Остальное Claude доустановит через `apk add`.
RUN apk add --no-cache \
      nodejs npm \
      bash \
      git \
      curl wget \
      python3 py3-pip \
      ca-certificates openssl \
      jq \
      tar gzip zip unzip \
      vim nano less \
      procps coreutils findutils grep sed gawk \
    && mkdir -p /workspace /app

ENV NODE_ENV=production \
    PORT=8080 \
    WORKSPACE_DIR=/workspace \
    HOME=/root

WORKDIR /workspace

COPY --from=build /app/node_modules /app/node_modules
COPY package.json server.js tools.js site.js /app/

EXPOSE 8080

CMD ["node", "/app/server.js"]

# Like sandbox/worker.Dockerfile, plus Google Chrome on a virtual screen, for Jobs that have the browser tool.
# Chrome needs Debian. It is real Chrome because some sites turn plain Chromium away.
FROM node:24.24.0-trixie-slim AS node
WORKDIR /opt/browser
COPY browser/package.json browser/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
WORKDIR /opt/mcp
COPY mcp/package.json mcp/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM python:3.13.16-slim-trixie
# Google keeps only the current Chrome, and an old one stands out, so this is not pinned.
ADD https://dl.google.com/linux/linux_signing_key.pub /etc/apt/keyrings/google.asc
RUN chmod 644 /etc/apt/keyrings/google.asc \
    && echo "deb [signed-by=/etc/apt/keyrings/google.asc] https://dl.google.com/linux/chrome/deb/ stable main" \
      > /etc/apt/sources.list.d/google-chrome.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
      bash ca-certificates curl diffutils findutils gawk git grep gzip jq less patch procps sed tar unzip \
      fonts-dejavu fonts-liberation fonts-noto-color-emoji fonts-noto-core libgl1-mesa-dri \
      google-chrome-stable tzdata-legacy xvfb \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 worker \
    && useradd --uid 1000 --gid 1000 --no-create-home --home-dir /workspace --shell /bin/sh worker \
    && groupadd --gid 1001 login \
    && useradd --uid 1001 --gid 1001 --no-create-home --home-dir /login --shell /usr/sbin/nologin login \
    && mkdir -p /workspace \
    && chown 1000:1000 /workspace

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=node /opt/browser/node_modules /opt/browser/node_modules
COPY --from=node /opt/mcp/node_modules /opt/mcp/node_modules
COPY browser/*.js browser/package.json /opt/browser/
COPY mcp/mcp.js /opt/mcp/
RUN chmod 755 /opt/mcp/mcp.js \
    && ln -s /opt/browser/browse.js /usr/local/bin/browse \
    && ln -s /opt/mcp/mcp.js /usr/local/bin/mcp \
    && ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

ENV NODE_PATH=/opt/browser/node_modules:/opt
ENV npm_config_update_notifier=false
WORKDIR /workspace
USER 1000:1000

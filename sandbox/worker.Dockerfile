FROM node:24.24.0-alpine AS node
WORKDIR /opt/mcp
COPY mcp/package.json mcp/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM python:3.13.16-alpine3.24

# Pin packages against Alpine 3.24.2 for reproducible builds.
RUN apk add --no-cache \
      bash=5.3.9-r1 \
      ca-certificates=20261020-r0 \
      coreutils=9.11-r0 \
      curl=8.23.0-r0 \
      diffutils=3.12-r0 \
      findutils=4.10.0-r1 \
      font-dejavu=2.37-r6 \
      gawk=5.3.2-r2 \
      git=2.54.1-r0 \
      grep=3.12-r0 \
      gzip=1.15-r0 \
      jq=1.8.2-r0 \
      less=702-r0 \
      nodejs=24.24.0-r0 \
      npm=11.12.1-r0 \
      patch=2.8.1-r0 \
      procps-ng=4.0.6-r0 \
      rsvg-convert=2.62.3-r0 \
      sed=4.9-r2 \
      tar=1.35-r5 \
      unzip=6.0-r16 \
    && update-ca-certificates \
    && addgroup -g 1000 -S worker \
    && adduser -u 1000 -S -D -G worker -h /workspace -s /bin/sh worker \
    && mkdir -p /workspace \
    && chown 1000:1000 /workspace

# For charts and PDFs, with rsvg-convert and a font. A worker that reads an account has no web to get them from.
RUN pip install --no-cache-dir --only-binary :all: pillow==13.0.0 reportlab==5.2.0

COPY --from=node /opt/mcp/node_modules /opt/mcp/node_modules
COPY mcp/mcp.js /opt/mcp/
RUN chmod 755 /opt/mcp/mcp.js && ln -s /opt/mcp/mcp.js /usr/local/bin/mcp

ENV npm_config_update_notifier=false
WORKDIR /workspace
USER 1000:1000

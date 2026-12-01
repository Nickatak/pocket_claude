# ---- Builder: compile TS and resolve production deps ----
FROM node:24.15.0-slim AS builder

WORKDIR /app

# Install all deps (including devDependencies for tsc + drizzle-kit types)
COPY package.json package-lock.json* tsconfig.json ./
RUN npm ci

# Compile to dist/
COPY src/ ./src/
RUN npm run build

# Drop dev deps in place; the resulting node_modules is what the
# runtime stage ships.
RUN npm prune --omit=dev

# ---- Runtime ----
FROM node:24.15.0-slim

# Tools the phone agent runs from its shell: git for repository work, curl
# and jq for the passthrough fetcher, ripgrep for search. These are left
# unpinned on purpose. Debian stable only takes security fixes and minimal
# fixes for important bugs, so a rebuild picks up patches, not new
# behaviour. curl fetches untrusted web content, so its security fixes
# matter more here than identical builds. Exact pins would also break the
# build whenever Debian supersedes a version, since its mirrors keep only
# the newest one.
RUN apt-get update && \
    apt-get install -y git curl jq ripgrep && \
    rm -rf /var/lib/apt/lists/*

# Claude Code CLI on PATH, for use from a shell in the container. The SDK
# does not spawn this copy: it runs the native binary from its own
# per-platform package. Pinned to the CLI version that SDK release bundles,
# so the shell runs the same version as the app; bump it with the SDK.
RUN npm install -g @anthropic-ai/claude-code@2.1.332

WORKDIR /app

# Production deps and built artifacts from the builder stage
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY package.json ./

# Static assets and migration files from the build context
COPY public/ ./public/
COPY drizzle/ ./drizzle/
RUN mkdir -p /app/config

# Run as nick (UID 1000) - Claude Code refuses bypassPermissions as root
USER 1000

EXPOSE 9800

CMD ["node", "dist/server.js"]

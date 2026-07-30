# The worker owns Chrome. Real Google Chrome, not Chromium-for-Testing: verified against
# Magazine Luiza and Centauro, the bundled build is rejected (403) where real Chrome is
# served a 200. Runs headful under Xvfb because headless is detected by Cloudflare and
# Radware even with a real binary.
FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH

# Chrome plus the X stack it needs, and the toolchain better-sqlite3 compiles against.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg xvfb x11-utils dbus-x11 fonts-liberation \
      python3 make g++ \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 \
      libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libgtk-3-0 libnspr4 libnss3 \
      libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
      libxfixes3 libxkbcommon0 libxrandr2 tini \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
      | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
 && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] \
      http://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable \
 && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@10.15.0 --activate

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/schema/package.json packages/schema/
COPY packages/config/package.json packages/config/
COPY packages/db/package.json packages/db/
COPY packages/stores/package.json packages/stores/
COPY packages/scrape/package.json packages/scrape/
COPY packages/match/package.json packages/match/
COPY packages/llm/package.json packages/llm/
COPY packages/agents/package.json packages/agents/
COPY apps/worker/package.json apps/worker/

# better-sqlite3 ships no prebuilt binary for Node 24, so it is compiled here. Without
# the explicit allow-list pnpm skips the build script and the binding is missing at runtime.
RUN pnpm install --frozen-lockfile --filter @hub/worker... \
      --config.onlyBuiltDependencies[]=better-sqlite3

COPY packages packages
COPY apps/worker apps/worker
COPY fixtures fixtures
COPY tsconfig.base.json tsconfig.json ./

ENV HEADLESS=false \
    CHROME_PATH=/usr/bin/google-chrome \
    DATABASE_URL=/data/hub.db \
    PROFILES_DIR=/profiles \
    CAPTURES_DIR=/data/captures \
    DISPLAY=:99

COPY docker/worker-entrypoint.sh /usr/local/bin/worker-entrypoint
RUN chmod +x /usr/local/bin/worker-entrypoint

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/worker-entrypoint"]
CMD ["pnpm", "worker"]

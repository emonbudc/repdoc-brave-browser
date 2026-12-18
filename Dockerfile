FROM kasmweb/brave:1.18.0

USER root
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      fonts-noto-core fonts-noto-color-emoji \
      x11-xserver-utils procps \
    && rm -rf /var/lib/apt/lists/*

# Kasm base ships Node 12 and apt npm breaks on Node 20 (missing semver).
# Take node AND npm from the official Node 20 image before installing deps.
COPY --from=node:20-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:20-bookworm-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && node --version && npm --version

WORKDIR /app
COPY package.json proxy.js backup.js restore.js start.sh ./
RUN npm install --omit=dev --no-audit --no-fund \
    && chmod +x start.sh \
    && mkdir -p /data/profile /data/downloads /data/uploads \
    && chown -R 1000:1000 /data /app

USER 1000
ENV HOME=/home/kasm-user \
    PROFILE_DIR=/data/profile \
    START_PULSEAUDIO=0 KASM_SVC_AUDIO=0 \
    APP_ARGS="--window-size=1280,800 --window-position=0,0 --no-sandbox --disable-dev-shm-usage --disable-gpu --user-data-dir=/data/profile --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --no-first-run --no-default-browser-check --force-prefers-reduced-motion --disable-smooth-scrolling --disable-threaded-animation --disable-threaded-scrolling --num-raster-threads=1 --renderer-process-limit=2 --process-per-site --disable-background-networking --disable-component-update --disable-domain-reliability --no-pings --metrics-recording-only --disable-features=Translate,MediaRouter,OptimizationHints,BraveRewards,BraveWallet"
EXPOSE 6080
ENTRYPOINT ["./start.sh"]

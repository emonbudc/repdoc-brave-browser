FROM kasmweb/brave:1.18.0

USER root
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      nodejs npm fonts-noto-core fonts-noto-color-emoji \
      x11-xserver-utils procps \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json proxy.js backup.js restore.js start.sh ./
RUN npm install --omit=dev --no-audit --no-fund \
    && chmod +x start.sh \
    && mkdir -p /data/profile /data/downloads /data/uploads \
    && chown -R 1000:1000 /data /app

# Kasm base ships Node 12; our code/pg need newer. Official Node 20 binary.
COPY --from=node:20-bookworm-slim /usr/local/bin/node /usr/local/bin/node

USER 1000
ENV HOME=/home/kasm-user \
    PROFILE_DIR=/data/profile \
    START_PULSEAUDIO=0 KASM_SVC_AUDIO=0 \
    APP_ARGS="--start-maximized --no-sandbox --disable-dev-shm-usage --disable-gpu --user-data-dir=/data/profile --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --no-first-run --no-default-browser-check --force-prefers-reduced-motion --disable-smooth-scrolling --disable-threaded-animation --disable-threaded-scrolling --num-raster-threads=1 --renderer-process-limit=2 --process-per-site --disable-background-networking --disable-component-update --disable-domain-reliability --no-pings --metrics-recording-only --disable-features=Translate,MediaRouter,OptimizationHints,BraveRewards,BraveWallet"
EXPOSE 6080
ENTRYPOINT ["./start.sh"]

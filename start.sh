#!/bin/bash
set -u
mkdir -p /data/profile /data/downloads /data/uploads

# Restore Brave profile from PostgreSQL backup (FlyNode has no persistent
# volume) and record the persistent boot count. Before Brave starts.
ls -ld /data /data/profile; node /app/restore.js || true; echo "boot-count: $(cat /data/boot-count 2>/dev/null || echo MISSING)"

# KasmVNC gets a random internal password each boot; the owner never sees
# it. The front-door login form (VNC_PASSWORD env) is the only login, and
# the proxy injects this internal credential upstream.
export VNC_PW="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export INTERNAL_VNC_PW="$VNC_PW"
if [ -z "${VNC_PASSWORD:-}" ]; then
  echo "WARNING: VNC_PASSWORD not set; login form locked"
fi

# Kasm startup: KasmVNC web UI on :6901 + desktop + Brave (custom_startup,
# flags from APP_ARGS). Same stack as the kasmweb/firefox example.
HOME=/home/kasm-user /dockerstartup/kasm_default_profile.sh /dockerstartup/vnc_startup.sh --wait &

exec node /app/proxy.js

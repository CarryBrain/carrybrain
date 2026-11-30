#!/usr/bin/env bash
# Run your own CarryBrain on this machine and give it a temporary public address,
# so cloud agents (Grok Bot, OpenBot, claude.ai) can reach it.
# Uses a Cloudflare quick tunnel: no account needed, but the address changes on every run.
# For a stable address, deploy the hosted version or use a named Cloudflare tunnel.
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-7411}"
export DATA_DIR="${DATA_DIR:-$PWD/data}"
mkdir -p "$DATA_DIR"

# Admin password for the web UI: generated once, kept in data/ (git-ignored).
PW_FILE="$DATA_DIR/.admin-password"
if [ ! -s "$PW_FILE" ]; then
  openssl rand -base64 24 | tr -d '/+=' > "$PW_FILE"
  chmod 600 "$PW_FILE"
fi
export ADMIN_PASSWORD="$(cat "$PW_FILE")"

# Optional Jev judge: run with CARRYBRAIN_JUDGE=jev and put your TypeSafe key in data/.typesafe-key.
if [ "${CARRYBRAIN_JUDGE:-rules}" = "jev" ] && [ -s "$DATA_DIR/.typesafe-key" ]; then
  export TYPESAFE_API_KEY="$(tr -d '\n' < "$DATA_DIR/.typesafe-key")"
  echo "Judge: Jev (facts are sent to TypeSafe for checking)"
else
  export CARRYBRAIN_JUDGE=rules
  echo "Judge: rules (no outside calls)"
fi

[ -d dist ] || npm run build

LOG="$DATA_DIR/tunnel.log"
: > "$LOG"
cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:$PORT" > "$LOG" 2>&1 &
TUNNEL_PID=$!
trap 'kill $TUNNEL_PID 2>/dev/null || true' EXIT

URL=""
for _ in $(seq 1 60); do
  URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG" | head -1 || true)"
  [ -n "$URL" ] && break
  sleep 1
done
if [ -z "$URL" ]; then echo "Tunnel did not start; see $LOG"; exit 1; fi

echo "CarryBrain public address: $URL"
echo "Web UI password is in: $PW_FILE"
echo "Note: agent setup snippets include this address. If you restart, the address changes and cloud agents need the new one."
PUBLIC_URL="$URL" PORT="$PORT" node dist/cli.js serve

#!/usr/bin/env bash
# start-lab.sh — Deploy the Smart Grid containerlab topology and start the dashboard backend.
#
# Usage:
#   bash start-lab.sh          # deploy + start ping-service
#   bash start-lab.sh --redeploy   # destroy existing lab first (clab-Smart-Grid/ is kept), then deploy
#
# Preferred today: ./lab.sh from the repository root (lab standard / with PCE / with L2 services, status,
# repair, stop) and start-all.sh for the web applications. This script is kept for compatibility.

set -euo pipefail

DEMO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DASHBOARD_DIR="$(cd "$DEMO_DIR/../SmartGrid-Nokia-Dashboard" && pwd)"
TOPOLOGY="$DEMO_DIR/network.yaml"

# Impostazioni locali (non versionate): vedi .env.example. LAB_HTTP_PROXY = proxy usato da apk dentro i container
# (di default quello della shell, se c'è; vuoto = nessun proxy).
[[ -f "$DEMO_DIR/.env" ]] && { set -a; . "$DEMO_DIR/.env"; set +a; }
export LAB_HTTP_PROXY="${LAB_HTTP_PROXY:-${http_proxy:-${HTTP_PROXY:-}}}"
LOG="/tmp/ping-service.log"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; RESET='\033[0m'

echo ""
echo -e "${BOLD}${CYAN}╔══════════════════════════════════════════╗${RESET}"
echo -e "${BOLD}${CYAN}║    Smart Grid Lab — Startup              ║${RESET}"
echo -e "${BOLD}${CYAN}╚══════════════════════════════════════════╝${RESET}"
echo ""

# ── 1. Optional redeploy ──────────────────────────────────────────────────────
if [[ "${1:-}" == "--redeploy" ]]; then
    echo -e "${YELLOW}▶ Destroying existing lab...${RESET}"
    # senza --cleanup: --cleanup cancellerebbe clab-Smart-Grid/ con le configurazioni salvate dei router
    sudo --preserve-env=LAB_HTTP_PROXY clab destroy -t "$TOPOLOGY" 2>/dev/null || true
    echo -e "${GREEN}✓ Existing lab destroyed${RESET}"
fi

# ── 2. Deploy containerlab topology ──────────────────────────────────────────
echo -e "${CYAN}▶ Deploying containerlab topology...${RESET}"
sudo --preserve-env=LAB_HTTP_PROXY clab deploy -t "$TOPOLOGY"
echo -e "${GREEN}✓ Lab deployed${RESET}"

# ── 3. Stop any stale ping-service instance ───────────────────────────────────
if ss -tlnp 2>/dev/null | grep -q ':3000 '; then
    echo -e "${YELLOW}⚠ Stopping stale ping-service on port 3000...${RESET}"
    OLD_PID=$(ss -tlnp 2>/dev/null | awk '/:3000 /{print $NF}' | grep -oP 'pid=\K[0-9]+' | head -1)
    [ -n "$OLD_PID" ] && kill "$OLD_PID" 2>/dev/null || true
    sleep 1
fi

# ── 4. Start ping-service ─────────────────────────────────────────────────────
echo -e "${CYAN}▶ Starting ping-service (port 3000)...${RESET}"
cd "$DASHBOARD_DIR"
# NO_PROXY bypasses the corporate proxy for localhost and all lab container subnets.
_NO_PROXY=localhost,127.0.0.1,::1,192.168.30.*,192.168.100.*,192.168.200.*
NO_PROXY=$_NO_PROXY no_proxy=$_NO_PROXY \
    nohup node ping-service.js > "$LOG" 2>&1 &
PING_PID=$!
sleep 2
if kill -0 "$PING_PID" 2>/dev/null; then
    echo -e "${GREEN}✓ ping-service started (PID $PING_PID) — log: $LOG${RESET}"
else
    echo -e "${RED}✗ ping-service failed to start. Check: tail -20 $LOG${RESET}"
    exit 1
fi

# ── 5. Summary ────────────────────────────────────────────────────────────────
echo ""
echo -e "${GREEN}${BOLD}✓ Lab is up!${RESET}"
echo ""
echo -e "  ${BOLD}• Dashboard:${RESET}     http://localhost:3000/"
echo -e "  ${BOLD}• Telemetry:${RESET}     http://localhost:3000/telemetry.html"
echo -e "  ${BOLD}• ping-service:${RESET}  http://localhost:3000/health"
echo -e "  ${BOLD}• Log:${RESET}           tail -f $LOG"
echo ""

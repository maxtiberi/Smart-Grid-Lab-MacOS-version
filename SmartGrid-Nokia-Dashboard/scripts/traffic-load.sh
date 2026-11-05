#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════
#  traffic-load.sh — background traffic between RTU1 and RTU2
#
#  Drives the load generator built into tpt-daemon.py (UDP :61851, separate from
#  the GOOSE heartbeat). Both RTUs send to each other, so the load is bidirectional
#  over VPLS 100: RTU1 eth1 ↔ ACCESS1-1 ↔ ACCESS1-2 ↔ ACCESS1-3 ↔ RTU2 eth1.
#
#  Usage:
#    ./scripts/traffic-load.sh start [MBPS] [SIZE]   start both directions (default 8 Mbit/s, 1472 B)
#    ./scripts/traffic-load.sh profile low|medium|high
#    ./scripts/traffic-load.sh stop
#    ./scripts/traffic-load.sh status                what the daemons report (rate, loss, delay, GOOSE)
#    ./scripts/traffic-load.sh measure [SECONDS]     independent check: eth1 interface counters
#
#  Limits (measured on this lab, SR-SIM 25.10):
#    - the routers forward at most ~1000 packets/s per ingress port, whatever the packet size;
#      the daemon caps the load at 900 pkt/s so the GOOSE heartbeat sharing the access port keeps
#      getting through. At 1472 B that is ~10.6 Mbit/s of payload (~10.9 Mbit/s on the wire).
#    - the load stops by itself if the peer's GOOSE is lost for more than 10 s.
#    - bigger packets would raise the Mbit/s, but the SAP ports are 1514 B (see README).
#
#  Same transport as the dashboard backend (ping-service.js): `docker exec <rtu> wget`
#  against the daemon's HTTP API on localhost:8850 inside each container.
# ═══════════════════════════════════════════════════════════════════
set -euo pipefail

RTUS=(RTU1 RTU2)
API_PORT="${API_PORT:-8850}"
BLU='\033[0;34m'; GRN='\033[0;32m'; YLW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
info() { echo -e "${BLU}[INFO ]${NC}  $*"; }
ok()   { echo -e "${GRN}[ OK  ]${NC}  $*"; }
warn() { echo -e "${YLW}[WARN ]${NC}  $*"; }
die()  { echo -e "${RED}[FAIL ]${NC}  $*" >&2; exit 1; }

command -v docker >/dev/null || die "docker not found in PATH"
command -v python3 >/dev/null || die "python3 not found on the host"

api() {   # api <container> <GET|POST> <path> [json-body]
    local c="$1" method="$2" path="$3" body="${4:-}"
    if [[ "$method" == "POST" ]]; then
        docker exec "$c" wget -qO- --timeout=6 --post-data "$body" "http://localhost:${API_PORT}${path}"
    else
        docker exec "$c" wget -qO- --timeout=6 "http://localhost:${API_PORT}${path}"
    fi
}

check_daemon() {
    for c in "${RTUS[@]}"; do
        api "$c" GET /load >/dev/null 2>&1 \
            || die "$c: the daemon has no /load endpoint — deploy the updated tpt-daemon.py and restart it (see README)"
    done
}

cmd_start() {
    local mbps="${1:-8}" size="${2:-1472}"
    check_daemon
    for c in "${RTUS[@]}"; do
        local out; out=$(api "$c" POST /load/start "{\"mbps\": ${mbps}, \"size\": ${size}}") || die "$c: start failed"
        python3 - "$c" "$out" <<'PY'
import json, sys
c, d = sys.argv[1], json.loads(sys.argv[2]); t = d['target']
msg = f"{c}: sending {t['pps']:.0f} pkt/s x {t['size']} B  (~{t['mbps']:.2f} Mbit/s payload)"
if t.get('clamped'):
    msg += f"   [clamped to the {t['max_pps']} pkt/s safety cap, asked {t['clamped']['requested_pps']:.0f}]"
print("\033[0;32m[ OK  ]\033[0m  " + msg)
PY
    done
    info "run './scripts/traffic-load.sh status' in a few seconds for the measured rates"
}

cmd_stop() {
    for c in "${RTUS[@]}"; do
        api "$c" POST /load/stop "" >/dev/null 2>&1 && ok "$c: load stopped" || warn "$c: no /load endpoint"
    done
}

cmd_status() {
    check_daemon
    for c in "${RTUS[@]}"; do
        local l s; l=$(api "$c" GET /load); s=$(api "$c" GET /status)
        python3 - "$c" "$l" "$s" <<'PY'
import json, sys
c, l, s = sys.argv[1], json.loads(sys.argv[2]), json.loads(sys.argv[3])
tx, rx, t = l['tx'], l['rx'], l['target']
state = "RUNNING" if l['running'] else f"stopped ({l['stop_reason'] or 'never started'})"
print(f"{c}  load {state}")
print(f"   tx  {tx['pps']:7.1f} pkt/s  {tx['mbps']:6.2f} Mbit/s payload  {tx['wire_mbps']:6.2f} Mbit/s on the wire   (target {t['pps']:.0f} pkt/s x {t['size']} B, cap {t['max_pps']})")
print(f"   rx  {rx['pps']:7.1f} pkt/s  {rx['mbps']:6.2f} Mbit/s   loss {rx['loss_pct']}% ({rx['lost']} pkt)   delay {rx['delay_ms']} ms   jitter {rx['jitter_ms']} ms")
print(f"   GOOSE  peer_alive={s['peer_alive']}  sent={s['pub_sent']}  received={s['sub_recv']}  trip={s['trip_asserted']}")
PY
    done
}

cmd_measure() {   # independent of the daemon: kernel counters of eth1 (the VPLS-facing interface)
    local secs="${1:-10}"
    declare -A tx0 rx0 tx1 rx1
    for c in "${RTUS[@]}"; do
        tx0[$c]=$(docker exec "$c" cat /sys/class/net/eth1/statistics/tx_bytes)
        rx0[$c]=$(docker exec "$c" cat /sys/class/net/eth1/statistics/rx_bytes)
    done
    info "measuring eth1 counters for ${secs}s …"; sleep "$secs"
    for c in "${RTUS[@]}"; do
        tx1[$c]=$(docker exec "$c" cat /sys/class/net/eth1/statistics/tx_bytes)
        rx1[$c]=$(docker exec "$c" cat /sys/class/net/eth1/statistics/rx_bytes)
        python3 - "$c" "${tx0[$c]}" "${tx1[$c]}" "${rx0[$c]}" "${rx1[$c]}" "$secs" <<'PY'
import sys
c, t0, t1, r0, r1, s = sys.argv[1], *map(int, sys.argv[2:6]), float(sys.argv[6])
print(f"{c} eth1   tx {(t1-t0)*8/s/1e6:7.3f} Mbit/s   rx {(r1-r0)*8/s/1e6:7.3f} Mbit/s   (Ethernet frames, incl. headers)")
PY
    done
}

case "${1:-}" in
    start)   shift; cmd_start "$@" ;;
    stop)    cmd_stop ;;
    status)  cmd_status ;;
    measure) shift; cmd_measure "$@" ;;
    profile)
        case "${2:-}" in
            low)    cmd_start 2 ;;
            medium) cmd_start 6 ;;
            high)   cmd_start 10 ;;
            *) die "profile: low (2 Mbit/s) | medium (6) | high (10, ~ the 900 pkt/s cap)" ;;
        esac ;;
    *) sed -n '3,25p' "$0" | sed 's/^#  \{0,1\}//'; exit 1 ;;
esac

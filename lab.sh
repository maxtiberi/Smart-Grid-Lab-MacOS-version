#!/usr/bin/env bash
# lab.sh — guided launcher for the Smart-Grid lab.
#
#   ./lab.sh                    interactive menu (arrow keys): choose the lab type and start it
#   ./lab.sh standard [--yes]   standard lab (network.yaml)
#   ./lab.sh pce [--yes]        lab with PCE (Pola, GoBGP, pce-bridge: network.pce.yaml)
#   ./lab.sh pce-l2 [--yes]     lab with PCE + L2 service on VLAN 200 over PCE LSPs
#   ./lab.sh status             lab status
#   ./lab.sh fix                check RTU1/RTU2/SCADA and restart missing daemons
#   ./lab.sh stop [--yes]       stop the lab (clab-Smart-Grid/ is kept)
#
# It reuses the project scripts: SMART-GRID-DEMO/pce/pce-up.sh (PCE), pce-down.sh (standard),
# pce/l2/apply.sh (VLAN 200). Switching lab type RECREATES the routers: changes not
# saved on the routers (admin save) are lost. --yes skips the confirmations.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEMO="$ROOT/SMART-GRID-DEMO"
BRIDGE="${PCE_BRIDGE_URL:-http://192.168.30.41:8090}"
DASH="http://localhost:3000"
YES=0
for a in "$@"; do [[ "$a" == "--yes" || "$a" == "-y" ]] && YES=1; done
[[ -f "$DEMO/.env" ]] && { set -a; . "$DEMO/.env"; set +a; }
export LAB_HTTP_PROXY="${LAB_HTTP_PROXY:-${http_proxy:-${HTTP_PROXY:-}}}"

# ── colours ──────────────────────────────────────────────────────────────────
if [[ -t 1 ]]; then
    B=$'\033[1m'; D=$'\033[2m'; N=$'\033[0m'; RV=$'\033[7m'
    C=$'\033[1;36m'; G=$'\033[1;32m'; Y=$'\033[1;33m'; R=$'\033[1;31m'; M=$'\033[1;35m'; BL=$'\033[1;34m'; W=$'\033[1;37m'
    HL=$'\033[30;46m'          # highlighted menu row: black on cyan
else
    B=; D=; N=; RV=; C=; G=; Y=; R=; M=; BL=; W=; HL=
fi
say()  { printf '\n%s▶ %s%s\n' "$C" "$*" "$N"; }
ok()   { printf '  %s✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '  %s!%s %s\n' "$Y" "$N" "$*"; }
err()  { printf '  %s✗%s %s\n' "$R" "$N" "$*"; }
info() { printf '  %s·%s %s\n' "$D" "$N" "$*"; }
curl_() { curl -s --noproxy '*' -m 5 "$@"; }

# ── keyboard (arrow keys) ────────────────────────────────────────────────────
INTERACTIVE=0; [[ -t 0 && -t 1 ]] && INTERACTIVE=1
cursor_off() { (( INTERACTIVE )) && printf '\033[?25l'; }
cursor_on()  { (( INTERACTIVE )) && printf '\033[?25h'; }
trap 'cursor_on' EXIT
trap 'cursor_on; printf "\n"; exit 130' INT
read_key() {   # prints: up | down | left | right | enter | esc | <char>
    local k rest
    IFS= read -rsn1 k || { echo esc; return; }
    if [[ "$k" == $'\033' ]]; then
        IFS= read -rsn2 -t 0.05 rest || true
        case "$rest" in '[A') echo up;; '[B') echo down;; '[C') echo right;; '[D') echo left;; *) echo esc;; esac
    elif [[ -z "$k" ]]; then echo enter
    else echo "$k"; fi
}

# ── state ────────────────────────────────────────────────────────────────────
running() { docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$1"; }
variant() {
    if running pola; then echo pce
    elif running dc1; then echo standard
    else echo off; fi
}
variant_label() {
    case "$1" in pce) echo "with PCE (Pola)";; standard) echo "standard";; *) echo "stopped";; esac
}
variant_badge() {
    case "$1" in
        pce)      printf '%s● running — lab with PCE%s' "$M" "$N" ;;
        standard) printf '%s● running — standard lab%s' "$G" "$N" ;;
        *)        printf '%s○ stopped%s' "$D" "$N" ;;
    esac
}

confirm() {   # confirm "question" → 0 if yes. Arrow keys ←/→ (or y/n), Enter to confirm; default is No
    (( YES )) && return 0
    if (( ! INTERACTIVE )); then
        local r; read -r -p "  $1 [y/N] " r; [[ "$r" =~ ^[yY] ]]; return
    fi
    local sel=1 k   # 0 = Yes, 1 = No
    cursor_off
    while true; do
        local yes=" Yes " no=" No "
        if (( sel == 0 )); then yes="${HL}${B} Yes ${N}"; no="${D} No ${N}"; else yes="${D} Yes ${N}"; no="${HL}${B} No ${N}"; fi
        printf '\r\033[K  %s?%s %s   %s  %s   %s←/→ Enter%s' "$Y" "$N" "$1" "$yes" "$no" "$D" "$N"
        k="$(read_key)"
        case "$k" in
            left|right|h|l) sel=$((1 - sel)) ;;
            y|Y) sel=0; break ;;
            n|N|esc|q) sel=1; break ;;
            enter) break ;;
        esac
    done
    cursor_on; printf '\n'
    (( sel == 0 ))
}
pause() {
    (( INTERACTIVE )) || return 0
    printf '\n  %sPress any key to go back to the menu…%s' "$D" "$N"; read_key >/dev/null; printf '\n'
}

# ── check and repair RTU/SCADA after start-up ────────────────────────────────
# Sometimes `apk add python3` fails at deploy time (proxy briefly unreachable): the GOOSE, IEC 104 and
# SCADA daemons do not start. Here python3 is reinstalled and only the missing daemons are restarted,
# using the `exec` lines of the topology file.
procs() { docker exec "$1" sh -c 'for p in /proc/[0-9]*; do tr "\0" " " < $p/cmdline 2>/dev/null; echo; done' 2>/dev/null; }
fix_hosts() {
    local topo="$1"
    say "Checking RTU1, RTU2 and SCADA"
    local node need pat missing P
    for node in RTU1 RTU2 SCADA; do
        running "$node" || { warn "$node is not running"; continue; }
        case "$node" in SCADA) need="scada_server";; *) need="tpt-daemon rtu_responder";; esac
        missing=""
        P="$(procs "$node")"; for pat in $need; do grep -q -- "$pat" <<<"$P" || missing="$missing $pat"; done
        if [[ -z "$missing" ]]; then ok "$node: daemons running ($need)"; continue; fi
        warn "$node: missing$missing — restoring"
        local havepy=0; docker exec "$node" sh -c 'command -v python3' >/dev/null 2>&1 && havepy=1
        python3 - "$DEMO/$topo" "$node" "$havepy" "$missing" <<'PY' | while IFS= read -r -d '' line; do timeout 180 docker exec -e LAB_HTTP_PROXY="$LAB_HTTP_PROXY" "$node" sh -c "$line" >/dev/null 2>&1; done
import sys, yaml
topo, node, havepy, missing = sys.argv[1], sys.argv[2], sys.argv[3] == "1", sys.argv[4].split()
for cmd in yaml.safe_load(open(topo))["topology"]["nodes"][node].get("exec", []):
    if "apk add" in cmd and "python3" in cmd:
        if not havepy: sys.stdout.write(cmd + "\0")
    elif any(m in cmd for m in missing):
        sys.stdout.write(cmd + "\0")
PY
        sleep 2
        missing=""
        P="$(procs "$node")"; for pat in $need; do grep -q -- "$pat" <<<"$P" || missing="$missing $pat"; done
        if [[ -z "$missing" ]]; then ok "$node: restored"
        else err "$node: still missing$missing (is python3 installed? proxy LAB_HTTP_PROXY=${LAB_HTTP_PROXY:-empty})"; fi
    done
    local st
    st="$(curl_ "$DASH/api/tpt/status" 2>/dev/null)" || st=""
    if [[ -n "$st" ]] && python3 -c "import json,sys; d=json.loads(sys.argv[1]); sys.exit(0 if all((v.get('data') or v).get('peer_alive') for v in d.values()) else 1)" "$st" 2>/dev/null; then
        ok "GOOSE: peer_alive on both RTUs"
    else
        warn "GOOSE not confirmed yet (the dashboard may still be starting): run ./lab.sh status in a minute"
    fi
}

# ── start a lab type ─────────────────────────────────────────────────────────
start_variant() {   # start_variant standard|pce
    local want="$1" cur; cur="$(variant)"
    if [[ "$cur" == "$want" ]]; then
        ok "The $(variant_label "$want") lab is already running"
        confirm "Recreate it anyway (routers restart from their startup configs)?" || return 0
    elif [[ "$cur" != off ]]; then
        warn "The $(variant_label "$cur") lab is running: switching to $(variant_label "$want") recreates all the routers."
        warn "Changes not saved on the routers (admin save) are lost. GOOSE, telemetry and dashboard stop for a few minutes."
        confirm "Proceed?" || { info "Cancelled."; return 1; }
    fi
    local script topo
    if [[ "$want" == pce ]]; then script="$DEMO/pce/pce-up.sh"; topo=network.pce.yaml
    else script="$DEMO/pce/pce-down.sh"; topo=network.yaml; fi
    say "Starting the $(variant_label "$want") lab (a few minutes: SR-SIM routers are slow to boot)"
    bash "$script" || { err "start-up failed: see the messages above"; return 1; }
    fix_hosts "$topo"
    [[ "$want" == pce ]] && { say "PCE status"; pce_status; }
    return 0
}

# ── L2 service on VLAN 200 ───────────────────────────────────────────────────
ensure_lsp() {   # ensure_lsp name headend endpoint color
    local have
    have="$(curl_ "$BRIDGE/api/pce/policies" | python3 -c "import json,sys; print(any(p['name']=='$1' for p in json.load(sys.stdin)))" 2>/dev/null)"
    if [[ "$have" == True ]]; then ok "LSP $1 already present"; return 0; fi
    if curl_ -X POST "$BRIDGE/api/pce/policies" -d "{\"name\":\"$1\",\"headend\":\"$2\",\"endpoint\":\"$3\",\"metric\":\"te\",\"color\":$4}" | grep -q '"name"'; then
        ok "LSP $1 created by the PCE ($2 → $3)"
    else err "could not create $1"; return 1; fi
}
start_l2() {
    [[ "$(variant)" == pce ]] || start_variant pce || return 1
    say "L2 service on VLAN 200 (VPLS 300 over PCE LSPs)"
    ensure_lsp RTU-LSP ACCESS1-1 ACCESS1-3 1000 || return 1
    ensure_lsp RTU-LSP-BACK ACCESS1-3 ACCESS1-1 1001 || return 1
    bash "$DEMO/pce/l2/apply.sh" --commit || { err "router configuration not applied (exclusive configuration session open?)"; return 1; }
    say "Checking RTU1 → RTU2 traffic on eth1.200 (up to 2 minutes)"
    local t
    for t in $(seq 1 30); do
        if docker exec RTU1 ping -c 1 -W 2 -I eth1.200 172.16.200.2 >/dev/null 2>&1; then
            ok "ping RTU1 → RTU2 on VLAN 200 succeeded"
            warn "router configuration is not saved: run admin save on ACCESS1-1 and ACCESS1-3 to keep it"
            return 0
        fi
        sleep 4
    done
    err "ping on VLAN 200 does not get through: see docs/pce/L2-VLAN200.md"
    return 1
}

pce_status() {   # PCE state from the pce-bridge, in English
    local st; st="$(curl_ "$BRIDGE/api/pce/state")"
    [[ -n "$st" ]] || { err "pce-bridge not responding ($BRIDGE)"; return 1; }
    python3 - "$st" "$G" "$Y" "$R" "$D" "$N" <<'PY'
import json, sys
d = json.loads(sys.argv[1]); G, Y, R, D, N = sys.argv[2:7]
line = lambda ok, msg: print(f"  {G}✓{N} {msg}" if ok else f"  {R}✗{N} {msg}")
up = sum(1 for s in d["sessions"] if s["state"] == "up" and s["sync"] == "finished")
nup = sum(1 for n in d["nodes"] if n["up"]); lup = sum(1 for l in d["links"] if l["up"])
line(d["pola_up"], "Pola reachable from the bridge")
line(up == 7, f"PCEP sessions: {up}/7 up and synchronised")
line(d["ted_enabled"] and nup == 7 and lup == 8, f"TED (BGP-LS): {nup}/7 nodes, {lup}/8 links")
mine = sum(1 for p in d["policies"] if p["managed"])
print(f"  {D}·{N} LSPs managed by the PCE: {mine}; router LSPs (left untouched): {len(d['policies']) - mine}")
PY
}

# ── status and stop ──────────────────────────────────────────────────────────
status() {
    local v; v="$(variant)"
    say "Lab: $(variant_label "$v")"
    [[ "$v" == off ]] && return 0
    local n; n="$(docker ps --format '{{.Names}}' | grep -cE '^(dc1|dc2|SR1-ACC1|SR1-ACC2|ACCESS1-1|ACCESS1-2|ACCESS1-3)$')"
    [[ "$n" == 7 ]] && ok "7 routers running" || warn "$n of 7 routers running"
    if curl_ -o /dev/null "$DASH/health"; then ok "dashboard: $DASH"; else warn "dashboard not reachable ($DASH)"; fi
    local st; st="$(curl_ "$DASH/api/tpt/status")"
    if [[ -n "$st" ]] && python3 -c "import json,sys; d=json.loads(sys.argv[1]); sys.exit(0 if all((x.get('data') or x).get('peer_alive') for x in d.values()) else 1)" "$st" 2>/dev/null; then
        ok "GOOSE up between RTU1 and RTU2"; else warn "GOOSE not up (menu: «Repair RTU/SCADA»)"; fi
    if [[ "$v" == pce ]]; then
        pce_status
        if docker exec RTU1 ping -c 1 -W 2 -I eth1.200 172.16.200.2 >/dev/null 2>&1; then ok "VLAN 200 (L2 service over PCE LSPs): up"
        else info "VLAN 200: service not active (menu: «Lab with PCE + L2» to enable it)"; fi
    fi
}
stop_lab() {
    [[ "$(variant)" == off ]] && { ok "The lab is already stopped"; return 0; }
    warn "Stopping the lab (containerlab destroy WITHOUT --cleanup: clab-Smart-Grid/ is kept). Unsaved router changes are lost."
    confirm "Proceed?" || { info "Cancelled."; return 1; }
    if systemctl --user is-active --quiet smartgrid 2>/dev/null; then
        say "Stopping the smartgrid service (dashboard and Agentic IP Lab)"; systemctl --user stop smartgrid
    fi
    say "Stopping the lab"
    (cd "$DEMO" && sudo --preserve-env=LAB_HTTP_PROXY clab destroy -t network.yaml) && ok "lab stopped"
    info "To start again: ./lab.sh"
}
fix_current() {
    local v; v="$(variant)"
    [[ "$v" == off ]] && { warn "the lab is stopped"; return 0; }
    fix_hosts "$([[ "$v" == pce ]] && echo network.pce.yaml || echo network.yaml)"
}

# ── menu ─────────────────────────────────────────────────────────────────────
ITEMS=(  "Standard lab"            "Lab with PCE"                 "Lab with PCE + L2 (VLAN 200)"                    "Lab status"                 "Repair RTU/SCADA"                                  "Stop the lab"                       "Quit")
DESCS=(  "7 Nokia SR-SIM routers, RTUs, SCADA, telemetry, dashboard"
         "standard lab + Pola (PCE), GoBGP (BGP-LS), pce-bridge, /pce.html view"
         "lab with PCE + VLAN 200 service between the RTUs over PCE LSPs"
         "routers, dashboard, GOOSE, PCEP sessions, TED, VLAN 200"
         "reinstall python3 and restart missing daemons"
         "containerlab destroy (clab-Smart-Grid/ is kept)"
         "")
ICONS=(  "▣" "◆" "◈" "ℹ" "✚" "■" "⏻")
COLS=(   "$G" "$M" "$BL" "$C" "$Y" "$R" "$D")
ACTIONS=("start_variant standard" "start_variant pce" "start_l2" "status" "fix_current" "stop_lab" "quit")

draw_menu() {   # draw_menu selected-index current-variant
    local sel="$1" v="$2" i
    printf '\033[H\033[2J'
    printf '\n  %s╔══════════════════════════════════════════════════════════╗%s\n' "$C" "$N"
    printf '  %s║%s  %s⚡ Smart-Grid IP/MPLS lab%s                                %s║%s\n' "$C" "$N" "$W" "$N" "$C" "$N"
    printf '  %s║%s  %sNokia SR OS · containerlab · PCE (Pola) · IEC 61850 GOOSE%s %s║%s\n' "$C" "$N" "$D" "$N" "$C" "$N"
    printf '  %s╚══════════════════════════════════════════════════════════╝%s\n' "$C" "$N"
    printf '\n  Current state: %s\n\n' "$(variant_badge "$v")"
    for i in "${!ITEMS[@]}"; do
        if (( i == sel )); then
            printf '  %s❯ %s %-30s%s  %s%s%s\n' "$HL$B" "${ICONS[$i]}" "${ITEMS[$i]}" "$N" "$W" "${DESCS[$i]}" "$N"
        else
            printf '    %s%s%s %-30s  %s%s%s\n' "${COLS[$i]}" "${ICONS[$i]}" "$N" "${ITEMS[$i]}" "$D" "${DESCS[$i]}" "$N"
        fi
    done
    printf '\n  %s↑/↓ move · Enter select · 1-7 jump · q quit%s\n' "$D" "$N"
}

run_action() {   # run_action index
    local a="${ACTIONS[$1]}"
    [[ "$a" == quit ]] && { cursor_on; printf '\n'; exit 0; }
    cursor_on
    printf '\033[H\033[2J'
    printf '\n  %s%s %s%s\n' "${COLS[$1]}" "${ICONS[$1]}" "${ITEMS[$1]}" "$N"
    $a
    pause
}

menu_plain() {   # fallback without a terminal: numbered prompt
    local i c
    while true; do
        printf '\nSmart-Grid IP/MPLS lab — current state: %s\n' "$(variant_label "$(variant)")"
        for i in "${!ITEMS[@]}"; do printf '  %d) %s  %s\n' $((i + 1)) "${ITEMS[$i]}" "${DESCS[$i]}"; done
        read -r -p "Choice: " c || exit 0
        [[ "$c" =~ ^[1-7]$ ]] && run_action $((c - 1)) || { [[ "$c" =~ ^[qQ]$ ]] && exit 0; echo "invalid choice"; }
    done
}

menu() {
    (( INTERACTIVE )) || { menu_plain; return; }
    local sel=0 k v n=${#ITEMS[@]}
    while true; do
        v="$(variant)"
        cursor_off
        draw_menu "$sel" "$v"
        k="$(read_key)"
        case "$k" in
            up|k)     sel=$(( (sel - 1 + n) % n )) ;;
            down|j)   sel=$(( (sel + 1) % n )) ;;
            enter)    run_action "$sel" ;;
            [1-7])    sel=$((k - 1)); draw_menu "$sel" "$v"; run_action "$sel" ;;
            q|Q|esc)  cursor_on; printf '\n'; exit 0 ;;
        esac
    done
}

case "${1:-menu}" in
    menu|"") menu ;;
    standard) start_variant standard ;;
    pce) start_variant pce ;;
    pce-l2) start_l2 ;;
    status) status ;;
    stop) stop_lab ;;
    fix) fix_current ;;
    -h|--help|help) sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
    *) echo "unknown command: $1 (./lab.sh --help)"; exit 2 ;;
esac

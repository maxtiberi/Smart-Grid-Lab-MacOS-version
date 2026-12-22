#!/usr/bin/env bash
# lab.sh — guided launcher for the Smart-Grid lab.
#
#   ./lab.sh                    interactive menu (arrow keys): choose the lab type and start it
#   ./lab.sh standard [--yes]   standard lab (network.yaml)
#   ./lab.sh pce [--yes]        lab with PCE (Pola, GoBGP, pce-bridge: network.pce.yaml)
#   ./lab.sh pce-services [--yes]  lab with PCE + re-apply the L2 services of the registry (services/)
#   ./lab.sh services           re-apply the L2 services of the registry to the running lab
#   ./lab.sh status             lab status
#   ./lab.sh fix                check RTU1/RTU2/SCADA and restart missing daemons
#   ./lab.sh stop [--yes]       stop the lab (clab-Smart-Grid/ is kept)
#   ./lab.sh rtu [fisica|virtuale|stato]  RTU1 for the SCADA: physical Arduino UNO Q (VXLAN tunnel,
#                               unoq/unoq.sh) or virtual (container). Saved in .env, re-applied at every start
#
# It reuses the project scripts: SMART-GRID-DEMO/pce/pce-up.sh (PCE), pce-down.sh (standard),
# SmartGrid-Nokia-Dashboard/services.js (L2 services). Switching lab type RECREATES the routers: changes not
# saved on the routers (admin save) are lost. --yes skips the confirmations.
# Look: neon palette on 256-colour terminals (basic colours otherwise). NO_ANIM=1 skips the start-up sequence,
# NO_COLOR=1 disables colours.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEMO="$ROOT/SMART-GRID-DEMO"
BRIDGE="${PCE_BRIDGE_URL:-http://192.168.30.41:8090}"
LAB_BIND="${LAB_BIND:-$(grep -E '^[[:space:]]*LAB_BIND[[:space:]]*=' "$ROOT/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d "\"' ")}"
RTU1_MODE="${RTU1_MODE:-$(grep -E '^[[:space:]]*RTU1_MODE[[:space:]]*=' "$ROOT/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d "\"' ")}"
[[ "${RTU1_MODE:-}" == fisica ]] || RTU1_MODE=virtuale   # fisica = UNO Q via unoq/unoq.sh, virtuale = container
UNOQ="$ROOT/unoq/unoq.sh"
case "${LAB_BIND:-}" in ""|0.0.0.0) DASH="http://localhost:3000" ;; *) DASH="http://$LAB_BIND:3000" ;; esac   # dove ascolta la dashboard (start-all.sh)
YES=0
for a in "$@"; do [[ "$a" == "--yes" || "$a" == "-y" ]] && YES=1; done
[[ -f "$DEMO/.env" ]] && { set -a; . "$DEMO/.env"; set +a; }
export LAB_HTTP_PROXY="${LAB_HTTP_PROXY:-${http_proxy:-${HTTP_PROXY:-}}}"

# ── colours: neon palette (cyberpunk) ────────────────────────────────────────────
# 256 colours when the terminal supports them, the 8 basic colours otherwise; none with NO_COLOR or without a tty.
NEON=0
if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
    B=$'\033[1m'; N=$'\033[0m'; RV=$'\033[7m'
    if (( $(tput colors 2>/dev/null || echo 8) >= 256 )); then
        NEON=1
        C=$'\033[1;38;5;51m'    # neon cyan
        M=$'\033[1;38;5;199m'   # hot pink
        Y=$'\033[1;38;5;226m'   # acid yellow
        G=$'\033[1;38;5;46m'    # matrix green
        R=$'\033[1;38;5;197m'   # alarm red
        BL=$'\033[1;38;5;135m'  # electric violet
        W=$'\033[1;38;5;231m'   # white
        D=$'\033[38;5;103m'     # muted grey-violet (readable on dark backgrounds)
        HL=$'\033[48;5;199;38;5;16m'   # highlighted row: black on hot pink
        HL2=$'\033[48;5;51;38;5;16m'   # secondary highlight: black on cyan
    else
        D=$'\033[2m'; C=$'\033[1;36m'; G=$'\033[1;32m'; Y=$'\033[1;33m'; R=$'\033[1;31m'; M=$'\033[1;35m'; BL=$'\033[1;34m'; W=$'\033[1;37m'
        HL=$'\033[30;45m'; HL2=$'\033[30;46m'
    fi
else
    B=; D=; N=; RV=; C=; G=; Y=; R=; M=; BL=; W=; HL=; HL2=
fi
GRAD=("$C" "$C" "$BL" "$BL" "$M" "$M")      # banner gradient, top to bottom
(( NEON )) && GRAD=($'\033[1;38;5;51m' $'\033[1;38;5;45m' $'\033[1;38;5;39m' $'\033[1;38;5;135m' $'\033[1;38;5;171m' $'\033[1;38;5;199m')
say()  { printf '\n%s▓▒░%s %s%s%s\n' "$M" "$N" "$C$B" "$*" "$N"; }
ok()   { printf '  %s[ OK ]%s %s\n' "$G" "$N" "$*"; }
warn() { printf '  %s[WARN]%s %s\n' "$Y" "$N" "$*"; }
err()  { printf '  %s[FAIL]%s %s\n' "$R" "$N" "$*"; }
info() { printf '  %s[ ·· ]%s %s\n' "$D" "$N" "$*"; }
upper() { printf '%s' "$1" | tr '[:lower:]' '[:upper:]'; }   # no ${x^^}: macOS ships bash 3.2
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
        pce)      printf '%s◉ ONLINE%s %s//%s %slab with PCE · Pola linked%s' "$G" "$N" "$D" "$N" "$M" "$N" ;;
        standard) printf '%s◉ ONLINE%s %s//%s %sstandard lab%s' "$G" "$N" "$D" "$N" "$C" "$N" ;;
        *)        printf '%s◌ OFFLINE%s %s// no lab running%s' "$R" "$N" "$D" "$N" ;;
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
        if (( sel == 0 )); then yes="${HL}${B} YES ${N}"; no="${D} NO ${N}"; else yes="${D} YES ${N}"; no="${HL2}${B} NO ${N}"; fi
        printf '\r\033[K  %s⟫%s %s   %s  %s   %s←/→ · Enter%s' "$M" "$N" "$1" "$yes" "$no" "$D" "$N"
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
    printf '\n  %s◢%s %sPress any key to return to the grid…%s' "$M" "$N" "$D" "$N"; read_key >/dev/null; printf '\n'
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
        [[ "$node" == RTU1 && "$RTU1_MODE" == fisica ]] && need="tpt-daemon"   # IEC 104 served by the UNO Q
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
    apply_rtu_mode
    [[ "$want" == pce ]] && { say "PCE status"; pce_status; }
    return 0
}

# ── L2 services (registry in services/, applied by SmartGrid-Nokia-Dashboard/services.js) ─────────────
SVC_JS="$ROOT/SmartGrid-Nokia-Dashboard/services.js"
apply_services() {
    local n; n="$(ls "$ROOT/services"/*.json 2>/dev/null | wc -l)"
    say "L2 services: re-applying the $n service(s) of the registry (services/)"
    (( n )) || { info "no services in the registry: create them from $DASH/services.html"; return 0; }
    node "$SVC_JS" apply-all && ok "services applied" || { err "some services were not applied (see above; exclusive configuration session open on a router?)"; return 1; }
    warn "router configuration is not saved on flash: run admin save on the routers to keep it"
}
start_with_services() {
    [[ "$(variant)" == pce ]] || start_variant pce || return 1
    apply_services
}
services_status() {
    python3 - "$ROOT/services" <<'PY' | while IFS='|' read -r name vlan host ifn dst; do
import json, glob, os, sys
for f in sorted(glob.glob(os.path.join(sys.argv[1], "*.json"))):
    s = json.load(open(f)); ips = [x for x in s["sites"] if x.get("ip")]
    hosts = {"ACCESS1-1": "RTU1", "ACCESS1-3": "RTU2"}
    if len(ips) >= 2:
        print(f'{s["name"]}|{s["vlan"]}|{hosts.get(ips[0]["node"], "")}|eth1.{s["vlan"]}|{ips[1]["ip"].split("/")[0]}')
    else:
        print(f'{s["name"]}|{s["vlan"]}|||')
PY
        if [[ -n "$host" ]] && docker exec "$host" ping -c 1 -W 2 -I "$ifn" "$dst" >/dev/null 2>&1; then ok "L2 service $name (VLAN $vlan): traffic flows"
        else info "L2 service $name (VLAN $vlan): not active (menu: «Apply saved L2 services»)"; fi
    done
}

pce_status() {   # PCE state from the pce-bridge, in English
    local st; st="$(curl_ "$BRIDGE/api/pce/state")"
    [[ -n "$st" ]] || { err "pce-bridge not responding ($BRIDGE)"; return 1; }
    python3 - "$st" "$G" "$Y" "$R" "$D" "$N" <<'PY'
import json, sys
d = json.loads(sys.argv[1]); G, Y, R, D, N = sys.argv[2:7]
line = lambda ok, msg: print(f"  {G}[ OK ]{N} {msg}" if ok else f"  {R}[FAIL]{N} {msg}")
up = sum(1 for s in d["sessions"] if s["state"] == "up" and s["sync"] == "finished")
nup = sum(1 for n in d["nodes"] if n["up"]); lup = sum(1 for l in d["links"] if l["up"])
line(d["pola_up"], "Pola reachable from the bridge")
line(up == 7, f"PCEP sessions: {up}/7 up and synchronised")
line(d["ted_enabled"] and nup == 7 and lup == 8, f"TED (BGP-LS): {nup}/7 nodes, {lup}/8 links")
mine = sum(1 for p in d["policies"] if p["managed"])
print(f"  {D}·{N} LSPs managed by the PCE: {mine}; router LSPs (left untouched): {len(d['policies']) - mine}")
PY
}

# ── RTU1: physical (Arduino UNO Q) or virtual (container) ───────────────────
set_rtu_mode() {   # save RTU1_MODE in .env
    RTU1_MODE="$1"
    local f="$ROOT/.env"
    if grep -qE '^[[:space:]]*RTU1_MODE[[:space:]]*=' "$f" 2>/dev/null; then
        sed -i.bak -E "s/^[[:space:]]*RTU1_MODE[[:space:]]*=.*/RTU1_MODE=$1/" "$f" && rm -f "$f.bak"
    else
        printf 'RTU1_MODE=%s\n' "$1" >> "$f"
    fi
}
rtu_label() { [[ "$RTU1_MODE" == fisica ]] && echo "physical (Arduino UNO Q)" || echo "virtual (container)"; }
apply_rtu_mode() {   # apply the saved mode to the running lab
    running RTU1 || { warn "RTU1 is not running: RTU1 mode not applied"; return 0; }
    say "RTU1 for the SCADA: $(rtu_label)"
    if [[ "$RTU1_MODE" == fisica ]]; then
        [[ -x "$UNOQ" || -f "$UNOQ" ]] || { err "missing $UNOQ"; return 1; }
        bash "$UNOQ" su && ok "SCADA channel of RTU1 handed over to the UNO Q (tunnel + relay)" \
            || { err "unoq.sh failed: see above"; return 1; }
    else
        if docker exec RTU1 ip link show br-uno >/dev/null 2>&1; then
            bash "$UNOQ" giu && ok "RTU1 container is the SCADA RTU again"
        else
            ok "RTU1 container is the SCADA RTU"
        fi
    fi
}
rtu_cmd() {   # rtu_cmd fisica|virtuale|stato|toggle
    case "${1:-stato}" in
        fisica|physical)  set_rtu_mode fisica ;;
        virtuale|virtual) set_rtu_mode virtuale ;;
        toggle) [[ "$RTU1_MODE" == fisica ]] && set_rtu_mode virtuale || set_rtu_mode fisica ;;
        stato|status)
            say "RTU1 for the SCADA: $(rtu_label)"
            [[ "$RTU1_MODE" == fisica && "$(variant)" != off ]] && bash "$UNOQ" stato
            return 0 ;;
        *) err "use: ./lab.sh rtu fisica|virtuale|stato"; return 2 ;;
    esac
    ok "RTU1 mode saved: $(rtu_label) (.env)"
    if [[ "$(variant)" != off ]]; then apply_rtu_mode
    else info "the lab is stopped: it will be applied at the next start"; fi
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
    info "RTU1 for the SCADA: $(rtu_label)"
    [[ "$RTU1_MODE" == fisica ]] && bash "$UNOQ" stato
    if [[ "$v" == pce ]]; then
        pce_status
    fi
    services_status
}
stop_lab() {
    [[ "$(variant)" == off ]] && { ok "The lab is already stopped"; return 0; }
    warn "Stopping the lab (containerlab destroy WITHOUT --cleanup: clab-Smart-Grid/ is kept). Unsaved router changes are lost."
    confirm "Proceed?" || { info "Cancelled."; return 1; }
    if [[ -d /run/systemd/system ]] && systemctl --user is-active --quiet smartgrid 2>/dev/null; then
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
    apply_rtu_mode
}


# ── description pages: shown before starting, stopping or applying (choose Start or Back) ─────────────
hr()   { printf '  %s━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━%s╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍╍%s ▪ ▪ ▪%s\n' "$M" "$C" "$D" "$N"; }
h2()   { printf '\n  %s//%s %s%s%s\n' "$M" "$N" "$C$B" "$1" "$N"; }
para() { wrap 96 "  " "  " "$1"; }
wrap() {   # wrap <width> <indent-first> <indent-rest> <text>: a capo a parole contando solo i caratteri visibili
    awk -v W="$1" -v I1="$2" -v I2="$3" '{
        n = split($0, w, " "); line = I1; len = length(I1); first = 1
        for (i = 1; i <= n; i++) {
            v = w[i]; gsub(/\033\[[0-9;]*m/, "", v)
            if (!first && len + 1 + length(v) > W) { print line; line = I2 w[i]; len = length(I2) + length(v) }
            else { line = line (first ? "" : " ") w[i]; len += (first ? 0 : 1) + length(v) }
            first = 0
        }
        print line
    }' <<<"$4"
}
item() { wrap 100 "   ${M}▸${N} " "     " "$1"; }
topo_base() {
cat <<EOF
                        ${W}dc1${N} ─────────── ${W}dc2${N}                    core          ${D}(IP/MPLS)${N}
              SCADA ──┤  │                 │  ├── SCADA
                         │                 │
                   ${W}SR1-ACC1${N} ──────── ${W}SR1-ACC2${N}               aggregation   ${D}(PE/P, SR-TE)${N}
                         │                 │
      RTU1 ── ${W}ACCESS1-1${N} ─── ${W}ACCESS1-2${N} ─── ${W}ACCESS1-3${N} ── RTU2     access        ${D}(IS-IS)${N}
EOF
}
topo_pce() {
cat <<EOF
           ${M}Pola (PCE) .10${N}   ${BL}GoBGP .11${N}        ${D}192.168.90.0/24 (bridge pce-sw)${N}
                 └──────┬───────┘
                        │ PCEP to all 7 routers · BGP-LS from dc1
EOF
topo_base
}
impact() {   # impact <target: standard|pce|services|apply|stop>
    local cur; cur="$(variant)"
    h2 "What happens now"
    case "$1" in
        apply)
            if [[ "$cur" == off ]]; then item "${R}The lab is stopped${N}: start a lab first."; else item "The running lab ($(variant_label "$cur")) is ${G}not recreated${N}: only the services are (re)applied."; fi ;;
        stop)
            if [[ "$cur" == off ]]; then item "The lab is already stopped: nothing to do."
            else item "The running lab ($(variant_label "$cur")) is ${R}destroyed${N} (without --cleanup: clab-Smart-Grid/ is kept)."
                 item "The smartgrid service (dashboard and Agentic IP Lab) is stopped."
                 item "${Y}Changes not saved on the routers (admin save) are lost.${N}"; fi ;;
        *)
            local want="$1"; [[ "$want" == services ]] && want=pce
            if [[ "$cur" == off ]]; then item "The lab is stopped: it will be ${G}created${N}."
            elif [[ "$cur" == "$want" ]]; then
                if [[ "$1" == services ]]; then item "The lab with PCE is already running: it is ${G}not recreated${N}, only the services are applied."
                else item "This lab is ${Y}already running${N}: it will be ${Y}recreated${N} (routers restart from their startup configs)."; fi
            else item "The $(variant_label "$cur") lab is running: it will be ${R}replaced${N} and all routers recreated."; fi
            [[ "$cur" != off && ( "$cur" != "$want" || "$1" != services ) ]] && item "${Y}Changes not saved on the routers (admin save) are lost; GOOSE, telemetry and dashboard stop for a few minutes.${N}" ;;
    esac
}
services_table() {
    python3 - "$ROOT/services" "$W" "$D" "$N" <<'PY'
import json, glob, os, sys
d, W, D, N = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
fs = sorted(glob.glob(os.path.join(d, "*.json")))
if not fs: print(f"   {D}no services in the registry yet: create them from http://<host>:3000/services.html{N}")
for f in fs:
    s = json.load(open(f))
    tr = f"PCE LSPs ({s.get('metric','te')})" if s.get("transport") == "pce" else "SR-ISIS (IGP)"
    sites = " + ".join(f"{x['node']}{' ' + x['ip'] if x.get('ip') else ''}" for x in s["sites"])
    print(f"   {W}{s['name']}{N}  {s['type'].upper()} · VLAN {s['vlan']} · service {s['service_id']} · {tr}")
    print(f"      {D}{sites}{N}")
PY
}
page_body() {   # page_body index
    case "$1" in
    0)  para "The Smart-Grid IP/MPLS network as designed: seven Nokia SR-SIM routers (7750 SR-1, SR OS 25.10) running IS-IS with Segment Routing, TI-LFA and Flex-Algo 128. The network carries an IEC 61850 GOOSE teleprotection between RTU1 and RTU2 and an IEC 60870-5-104 SCADA channel, with live gNMI telemetry, a web dashboard and an AI agent that manages failures."
        h2 "Topology"; topo_base
        h2 "What gets started"
        item "7 routers: dc1, dc2 (core), SR1-ACC1, SR1-ACC2 (aggregation), ACCESS1-1/2/3 (access)"
        item "RTU1 and RTU2: GOOSE teleprotection daemon (VPLS 100) and IEC 104 responder; SCADA master on dc1/dc2 (VPRN 200)"
        item "Telemetry: gnmic → Prometheus → Grafana, plus gnmi-relay"
        item "Dashboard (port 3000) and Agentic IP Lab with the project home (port 3100), via the smartgrid service"
        h2 "Afterwards"
        item "Open http://<host>:3100 (home) or http://<host>:3000 (dashboard); ./lab.sh status to check"
        item "Topology file: SMART-GRID-DEMO/network.yaml · router configs: saved-configs/ · boot time 10–15 minutes" ;;
    1)  para "The standard lab plus a stateful PCE. Pola (nttcom/pola, built locally with five patches) computes SR-TE paths and installs them on the routers with PCEP; GoBGP receives the IS-IS topology from dc1 via BGP-LS (TED with IGP, TE and delay metrics) and Pola recomputes the dynamic paths when a link fails or its delay changes. The teleprotection LSPs of the routers are only reported to the PCE, never controlled."
        h2 "Topology"; topo_pce
        h2 "What gets started"
        item "Everything of the standard lab, with the PCE blocks added to the router configs (generated by pce/build.py)"
        item "PCEP sessions from all 7 routers (in-band, from the system IP) to Pola 192.168.90.10"
        item "BGP-LS from dc1 to GoBGP 192.168.90.11 · pce-bridge (REST/SSE) for the /pce.html view"
        h2 "Afterwards"
        item "http://<host>:3000/pce.html: map, LSPs, PCEP sessions, events, LSP creation, four scenarios"
        item "make pce-scenarios (low latency, disjoint 1+1, symmetry, failure and re-optimisation) · make pce-test"
        item "Topology file: SMART-GRID-DEMO/network.pce.yaml · images smartgrid/pola:local and gobgp:local (built if missing; needs Internet)" ;;
    2)  para "The lab with PCE plus the L2 services of the registry (services/): VPLS or EVPN services between ACCESS1-1 and ACCESS1-3 on dedicated 802.1Q VLANs, carried over PCE LSPs or over SR-ISIS. They are re-applied at every layer: access port in dot1q, BGP EVPN, PCE tunnel tag, service, one PCE LSP per direction and the eth1.<vlan> sub-interfaces of the RTUs."
        h2 "Topology"; topo_pce
        printf '            %sRTU1 eth1.<vlan> ═══ VLAN service (VPLS/EVPN) over PCE LSPs ═══ RTU2 eth1.<vlan>%s\n' "$BL" "$N"
        h2 "Services in the registry"; services_table
        h2 "Afterwards"
        item "Each service is verified (service state, EVPN destinations or SDP, ping between the RTUs on its VLAN)"
        item "http://<host>:3000/services.html to create, verify or delete services"
        item "${Y}The router configuration is applied but not saved on flash; the registry is the source of truth${N}" ;;
    3)  para "Re-apply the L2 services of the registry (services/) to the lab that is running now, without recreating it. Useful after a restart of the routers, after manual changes, or to repair a service."
        h2 "Services in the registry"; services_table
        h2 "For each service"
        item "PCE LSPs (one per direction) if the transport is the PCE"
        item "Router configuration in a private session (validate, commit; rollback on error)"
        item "RTU sub-interfaces eth1.<vlan>, then verification and ping between the RTUs"
        item "Services with PCE transport need the lab with PCE; on the standard lab they are reported as errors" ;;
    6)  para "Stop the Smart-Grid lab: the containers are destroyed but the lab folder (clab-Smart-Grid/) with the saved router configurations is kept. Start again at any time with ./lab.sh." ;;
    esac
}
PAGE_TITLES=([0]="Standard lab" [1]="Lab with PCE" [2]="Lab with PCE + L2 services" [3]="Apply saved L2 services" [6]="Stop the lab")
PAGE_GO=([0]="Start the standard lab" [1]="Start the lab with PCE" [2]="Start and apply the services" [3]="Apply the services" [6]="Stop the lab")
PAGE_IMPACT=([0]=standard [1]=pce [2]=services [3]=apply [6]=stop)
detail_page() {   # detail_page index → 0 = go, 1 = back
    local i="$1" sel=0 k
    cursor_off
    while true; do
        printf '\033[H\033[2J\n'
        printf '  %s▓▒░%s %s%s %s%s %s░▒▓%s   %s[%02d]%s\n' "$M" "$N" "${COLS[$i]}$B" "${ICONS[$i]}" "$(upper "${PAGE_TITLES[$i]}")" "$N" "$M" "$N" "$D" $((i + 1)) "$N"
        hr
        page_body "$i"
        impact "${PAGE_IMPACT[$i]}"
        printf '\n'; hr
        local go=" ▶▶ $(upper "${PAGE_GO[$i]}") " back=" ◀ BACK TO THE GRID "
        if (( sel == 0 )); then printf '\n   %s%s%s   %s%s%s' "$HL$B" "$go" "$N" "$D" "$back" "$N"
        else printf '\n   %s%s%s   %s%s%s' "$D" "$go" "$N" "$HL2$B" "$back" "$N"; fi
        printf '      %s←/→ select · ENTER execute · ESC abort%s\n' "$D" "$N"
        k="$(read_key)"
        case "$k" in
            left|right|h|l|up|down) sel=$((1 - sel)) ;;
            enter) (( sel == 0 )) && return 0 || return 1 ;;
            s|S) return 0 ;;
            esc|b|B|q|Q) return 1 ;;
        esac
    done
}

# ── menu ─────────────────────────────────────────────────────────────────────
ITEMS=(  "Standard lab" "Lab with PCE" "Lab with PCE + L2 services" "Apply saved L2 services" "Lab status" "Repair RTU/SCADA" "Stop the lab" "RTU1: physical/virtual" "Quit")
DESCS=(  "7 Nokia SR-SIM routers, RTUs, SCADA, telemetry, dashboard"
         "standard lab + Pola (PCE), GoBGP (BGP-LS), pce-bridge, /pce.html view"
         "lab with PCE + re-apply the L2 services of the registry (services/)"
         "re-apply the registry's VPLS/EVPN services to the running lab"
         "routers, dashboard, GOOSE, PCEP sessions, TED, L2 services"
         "reinstall python3 and restart missing daemons"
         "containerlab destroy (clab-Smart-Grid/ is kept)"
         ""
         "")
ICONS=(  "▣" "◆" "◈" "⇄" "◎" "✚" "■" "⇆" "⏻")
COLS=(   "$C" "$M" "$BL" "$BL" "$G" "$Y" "$R" "$W" "$D")
ACTIONS=("start_variant standard" "start_variant pce" "start_with_services" "apply_services" "status" "fix_current" "stop_lab" "rtu_cmd toggle" "quit")

BANNER=(
    '███████╗ ███╗   ███╗  █████╗  ██████╗  ████████╗      ██╗   ██████╗  ██████╗  ██╗ ██████╗ '
    '██╔════╝ ████╗ ████║ ██╔══██╗ ██╔══██╗ ╚══██╔══╝     ██╔╝  ██╔════╝  ██╔══██╗ ██║ ██╔══██╗'
    '███████╗ ██╔████╔██║ ███████║ ██████╔╝    ██║       ██╔╝   ██║  ███╗ ██████╔╝ ██║ ██║  ██║'
    '╚════██║ ██║╚██╔╝██║ ██╔══██║ ██╔══██╗    ██║      ██╔╝    ██║   ██║ ██╔══██╗ ██║ ██║  ██║'
    '███████║ ██║ ╚═╝ ██║ ██║  ██║ ██║  ██║    ██║     ██╔╝     ╚██████╔╝ ██║  ██║ ██║ ██████╔╝'
    '╚══════╝ ╚═╝     ╚═╝ ╚═╝  ╚═╝ ╚═╝  ╚═╝    ╚═╝     ╚═╝       ╚═════╝  ╚═╝  ╚═╝ ╚═╝ ╚═════╝ '
)
banner() {   # logo with a cyan → pink gradient; compact on narrow terminals
    local cols i; cols=$(tput cols 2>/dev/null || echo 100)
    if (( cols >= 92 )); then
        for i in "${!BANNER[@]}"; do printf '  %s%s%s\n' "${GRAD[$i]}" "${BANNER[$i]}" "$N"; done
    else
        printf '  %s▓▒░ SMART%s//%sGRID ░▒▓%s\n' "$C$B" "$M" "$C$B" "$N"
    fi
    printf '  %s▀▄▀▄▀▄%s %sIP/MPLS LAB%s %s::%s Nokia SR OS %s::%s containerlab %s::%s PCE//Pola %s::%s IEC 61850 GOOSE %s▄▀▄▀▄▀%s\n' \
        "$M" "$N" "$W$B" "$N" "$M" "$D" "$M" "$D" "$M" "$D" "$M" "$D" "$M" "$N"
}
BOOTED=0
boot() {   # short "jack-in" sequence, only the first time and only on a terminal (NO_ANIM=1 to skip)
    (( BOOTED || ! INTERACTIVE )) && return 0
    BOOTED=1; [[ -n "${NO_ANIM:-}" ]] && return 0
    local l
    printf '\033[H\033[2J\n'
    for l in "init  neural link" "scan  sr-os fabric // 7 nodes" "sync  pcep // bgp-ls // gnmi" "load  smart-grid control plane"; do
        printf '  %s>%s %s%-34s%s' "$M" "$N" "$C" "$l" "$N"; sleep 0.07
        printf '%s....%s %s[ OK ]%s\n' "$D" "$N" "$G" "$N"; sleep 0.05
    done
    printf '  %s>%s %sJACKING IN_%s\n' "$M" "$N" "$Y$B" "$N"; sleep 0.25
}

draw_menu() {   # draw_menu selected-index current-variant
    local sel="$1" v="$2" i
    DESCS[7]="now: $(rtu_label) — Enter switches"
    printf '\033[H\033[2J\n'
    banner
    printf '\n  %s▌%s %sSYS.STATE%s %s▸%s %s\n\n' "$M" "$N" "$D" "$N" "$M" "$N" "$(variant_badge "$v")"
    for i in "${!ITEMS[@]}"; do
        if (( i == sel )); then
            printf '  %s▶▶ %02d %s %-30s %s %s%s%s\n' "$HL$B" $((i + 1)) "${ICONS[$i]}" "$(upper "${ITEMS[$i]}")" "$N" "$C" "${DESCS[$i]}" "$N"
        else
            printf '     %s%02d%s %s%s%s %-30s  %s%s%s\n' "$D" $((i + 1)) "$N" "${COLS[$i]}" "${ICONS[$i]}" "$N" "${ITEMS[$i]}" "$D" "${DESCS[$i]}" "$N"
        fi
    done
    printf '\n  %s◢%s %s↑/↓ navigate%s %s◣%s %sENTER execute%s %s◢%s %s1-9 jump%s %s◣%s %sQ disconnect%s\n' \
        "$M" "$N" "$D" "$N" "$C" "$N" "$D" "$N" "$M" "$N" "$D" "$N" "$C" "$N" "$D" "$N"
}

run_action() {   # run_action index
    local a="${ACTIONS[$1]}"
    [[ "$a" == quit ]] && { cursor_on; printf '\n'; exit 0; }
    if (( INTERACTIVE )) && [[ -n "${PAGE_TITLES[$1]:-}" ]]; then
        detail_page "$1" || return 0          # Back: return to the menu
        local YES=1                           # the page was the confirmation
    fi
    cursor_on
    printf '\033[H\033[2J'
    printf '\n  %s▓▒░%s %s%s %s%s %s░▒▓%s\n' "$M" "$N" "${COLS[$1]}$B" "${ICONS[$1]}" "$(upper "${ITEMS[$1]}")" "$N" "$M" "$N"
    $a
    pause
}

menu_plain() {   # fallback without a terminal: numbered prompt
    local i c
    while true; do
        printf '\nSmart-Grid IP/MPLS lab — current state: %s\n' "$(variant_label "$(variant)")"
        DESCS[7]="now: $(rtu_label)"
        for i in "${!ITEMS[@]}"; do printf '  %d) %s  %s\n' $((i + 1)) "${ITEMS[$i]}" "${DESCS[$i]}"; done
        read -r -p "Choice: " c || exit 0
        [[ "$c" =~ ^[1-9]$ ]] && run_action $((c - 1)) || { [[ "$c" =~ ^[qQ]$ ]] && exit 0; echo "invalid choice"; }
    done
}

menu() {
    (( INTERACTIVE )) || { menu_plain; return; }
    local sel=0 k v n=${#ITEMS[@]}
    boot
    while true; do
        v="$(variant)"
        cursor_off
        draw_menu "$sel" "$v"
        k="$(read_key)"
        case "$k" in
            up|k)     sel=$(( (sel - 1 + n) % n )) ;;
            down|j)   sel=$(( (sel + 1) % n )) ;;
            enter)    run_action "$sel" ;;
            [1-9])    sel=$((k - 1)); draw_menu "$sel" "$v"; run_action "$sel" ;;
            q|Q|esc)  cursor_on; printf '\n  %s// connection closed%s\n\n' "$D" "$N"; exit 0 ;;
        esac
    done
}

case "${1:-menu}" in
    menu|"") menu ;;
    standard) start_variant standard ;;
    pce) start_variant pce ;;
    pce-services|pce-l2) start_with_services ;;
    services) apply_services ;;
    status) status ;;
    stop) stop_lab ;;
    fix) fix_current ;;
    rtu) rtu_cmd "${2:-stato}" ;;
    -h|--help|help) sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
    *) echo "unknown command: $1 (./lab.sh --help)"; exit 2 ;;
esac

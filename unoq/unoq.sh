#!/usr/bin/env bash
# unoq.sh — collega la UNO Q fisica al lab Smart-Grid al posto di RTU1 sul
# canale SCADA (ACCESS1-1 1/1/c4/1, VPRN 200). Da lanciare NEL DEVCONTAINER,
# dopo ogni avvio del lab (./lab.sh), dalla cartella del progetto:
#
#   ./unoq.sh          su: tunnel in RTU1 + ponte UDP in background
#   ./unoq.sh giu      rimette RTU1 com'era (responder IEC 104 compreso)
#   ./unoq.sh stato    controlla tunnel, ponte e ultimo stato dello SCADA
#
# Il GOOSE (eth1, VPLS 100) resta al container RTU1.
set -uo pipefail
QUI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNOQ_IP="${UNOQ_IP:-192.168.1.86}"          # non serve al tunnel: solo per il messaggio
RTU=RTU1
PONTE_LOG=/tmp/ponte_udp.log

gw_mgmt() { local g; g="$(docker network inspect smart_grid_lab_mgmt -f '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null)"; echo "${g:-192.168.30.1}"; }
rtu_ip()  { docker inspect "$RTU" -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' 2>/dev/null; }

su() {
    docker ps --format '{{.Names}}' | grep -qx "$RTU" || { echo "✗ $RTU non e' acceso: avvia prima il lab"; exit 1; }
    local gw ip; gw="$(gw_mgmt)"; ip="$(rtu_ip)"
    docker exec "$RTU" sh -c 'command -v bridge >/dev/null || apk add --no-cache iproute2 >/dev/null 2>&1'
    docker exec "$RTU" sh -c "
        pkill -f '[r]tu_responder.py' 2>/dev/null   # [r]: non deve trovare questa stessa shell
        ip link del br-uno 2>/dev/null; ip link del vx-uno 2>/dev/null
        ip addr flush dev eth2
        ip link set eth2 address 00:c1:ab:00:11:99
        ip link add vx-uno type vxlan id 50 remote $gw dstport 14790 srcport 14790 14791 dev eth0
        ip link add br-uno type bridge
        ip link set eth2 master br-uno
        ip link set vx-uno master br-uno
        ip link set vx-uno up && ip link set br-uno up" || { echo "✗ configurazione di $RTU fallita"; exit 1; }
    pkill -f 'ponte_udp.py --ascolta 14789' 2>/dev/null; sleep 1
    nohup python3 "$QUI/ponte_udp.py" --ascolta 14789 --verso "$ip:14790" --sorgente 14790 >"$PONTE_LOG" 2>&1 &
    sleep 1
    echo "✓ $RTU: eth2 (ACCESS1-1 1/1/c4/1) in bridge con il tunnel verso la UNO Q"
    echo "✓ ponte UDP: :14789 -> $ip:14790 (log $PONTE_LOG)"
    echo "  IP di questo devcontainer (va nel ponte del Mac): $( (ip -4 -o addr show eth0 2>/dev/null | awk "{print \$4}" | cut -d/ -f1) || hostname -I | cut -d" " -f1)"
}

giu() {
    pkill -f 'ponte_udp.py --ascolta 14789' 2>/dev/null
    docker exec "$RTU" sh -c '
        ip link del br-uno 2>/dev/null; ip link del vx-uno 2>/dev/null
        ip link set eth2 address 00:c1:ab:00:11:03
        ip addr add 192.168.200.20/29 dev eth2 2>/dev/null
        ip route add 192.168.200.0/29 via 192.168.200.21 2>/dev/null
        PYTHONDONTWRITEBYTECODE=1 RTU_BIND=192.168.200.20 nohup python3 /opt/scada/rtu_responder.py >/tmp/rtu-responder.log 2>&1 </dev/null &'
    echo "✓ $RTU di nuovo RTU dello SCADA (container), UNO Q scollegata"
}

stato() {
    docker exec "$RTU" bridge link 2>/dev/null | grep -q vx-uno && echo "✓ tunnel in $RTU" || echo "✗ tunnel in $RTU assente"
    pgrep -f 'ponte_udp.py --ascolta 14789' >/dev/null && echo "✓ ponte UDP acceso" || echo "✗ ponte UDP spento"
    tail -2 "$PONTE_LOG" 2>/dev/null | sed 's/^/  /'
    echo "  MAC di ACCESS1-1 visto da $RTU (per MAC_GATEWAY sulla UNO Q): $(docker exec "$RTU" bridge fdb show br br-uno 2>/dev/null | awk '/dev eth2/ && !/permanent/ {print $1; exit}')"
    echo "  SCADA:"; docker exec SCADA tail -3 /tmp/scada.log 2>/dev/null | sed 's/^/    /'
}

case "${1:-su}" in su) su ;; giu) giu ;; stato) stato ;; *) echo "uso: $0 [su|giu|stato]"; exit 1 ;; esac

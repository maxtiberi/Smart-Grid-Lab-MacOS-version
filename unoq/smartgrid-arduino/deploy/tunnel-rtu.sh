#!/bin/sh
# Tunnel VXLAN dalla UNO Q al lab Containerlab che gira sul Mac (OrbStack).
# La UNO Q prende l'indirizzo che nel lab aveva il container RTU1 sulla porta
# SCADA di ACCESS1-1 (1/1/c4/1, VPRN 200) e lo raggiunge attraverso:
#   UNO Q vx-lab --UDP 14789--> Mac (ponte_udp.py) --> devcontainer (ponte_udp.py)
#     --> RTU1 vx-uno + bridge con eth2 --> ACCESS1-1 1/1/c4/1
# Valori in /etc/default/rtu-tunnel (esempio: rtu-tunnel.default).
set -eu
[ -f /etc/default/rtu-tunnel ] && . /etc/default/rtu-tunnel

PORTA_FISICA=${PORTA_FISICA:-wlan0}           # wlan0 = Wi-Fi; eth0 = cavo sull'hub
IP_FISICO=${IP_FISICO-}                       # vuoto = l'indirizzo c'e' gia' (DHCP)
IP_MAC=${IP_MAC:?manca IP_MAC in /etc/default/rtu-tunnel}   # IP del Mac sulla rete di casa
VNI=${VNI:-50}
PORTA_UDP=${PORTA_UDP:-14789}
PORTA_SORGENTE=${PORTA_SORGENTE:-14789}       # fissa: le risposte tornano dai ponti UDP
IP_LAB=${IP_LAB:-192.168.200.20/29}
GATEWAY_LAB=${GATEWAY_LAB:-192.168.200.21}    # ACCESS1-1, VPRN RTU-SCADA
MAC_GATEWAY=${MAC_GATEWAY:-}                  # MAC di ACCESS1-1 su 1/1/c4/1 (ARP statico)
RETI_SCADA=${RETI_SCADA:-192.168.200.0/29}
MAC_LAB=${MAC_LAB:-00:c1:ab:00:11:03}         # stesso MAC del vecchio RTU1 eth2

case "${1:-su}" in
  su)
    if [ -n "$IP_FISICO" ]; then
      ip addr replace "$IP_FISICO" dev "$PORTA_FISICA"
      ip link set "$PORTA_FISICA" up
    fi
    ip link del vx-lab 2>/dev/null || true
    ip link add vx-lab type vxlan id "$VNI" remote "$IP_MAC" dstport "$PORTA_UDP" \
      srcport "$PORTA_SORGENTE" $((PORTA_SORGENTE + 1)) dev "$PORTA_FISICA"
    ip link set vx-lab address "$MAC_LAB"
    ip link set vx-lab mtu 1400 up          # 1500 meno l'intestazione VXLAN, con margine
    ip addr replace "$IP_LAB" dev vx-lab
    ip route replace "$RETI_SCADA" via "$GATEWAY_LAB" dev vx-lab
    if [ -n "$MAC_GATEWAY" ]; then
      # le risposte ARP del router nel tunnel non sempre arrivano: ARP statico
      ip neigh replace "$GATEWAY_LAB" lladdr "$MAC_GATEWAY" dev vx-lab nud permanent
    fi
    echo "tunnel su: $IP_LAB su vx-lab -> $IP_MAC:$PORTA_UDP (VNI $VNI, sorgente $PORTA_SORGENTE)"
    ;;
  giu)
    ip link del vx-lab 2>/dev/null || true
    ;;
  *)
    echo "uso: $0 [su|giu]"; exit 1 ;;
esac

#!/bin/sh
# Installa sulla UNO Q tutto quello che serve per fare da RTU1 nel lab:
# rtu.py, ponte LED/OLED, tunnel verso il Mac e RTU IEC 104. Dopo, a ogni
# accensione parte tutto da solo.
#
#   cd ~/smartgrid-arduino && sudo sh deploy/installa-unoq.sh ~/scada-simulator
#
# Il parametro e' la cartella scada-simulator del progetto SMART-GRID-LAB
# (copiala prima dal Mac con scp). /etc/default/rtu-tunnel non viene
# sovrascritto se c'e' gia'.
set -eu
SIM=${1:?uso: sudo sh deploy/installa-unoq.sh <cartella scada-simulator>}
QUI=$(cd "$(dirname "$0")/.." && pwd)

mkdir -p /opt/rtu/iec104
cp "$QUI"/scada/*.py /opt/rtu/
cp "$QUI"/deploy/tunnel-rtu.sh /opt/rtu/
[ -f /opt/rtu/rtu.json ] || cp "$QUI"/deploy/rtu-a.json /opt/rtu/rtu.json
cp "$SIM"/iec104.py "$SIM"/rtu_responder.py /opt/rtu/iec104/
[ -f /etc/default/rtu-tunnel ] || cp "$QUI"/deploy/rtu-tunnel.default /etc/default/rtu-tunnel
cp "$QUI"/deploy/rtu.service "$QUI"/deploy/rtu-led.service \
   "$QUI"/deploy/rtu-tunnel.service "$QUI"/deploy/rtu-iec104.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable rtu rtu-led rtu-tunnel rtu-iec104
systemctl restart rtu-tunnel rtu rtu-led rtu-iec104
sleep 2
systemctl --no-pager --lines=0 status rtu-tunnel rtu rtu-led rtu-iec104 | grep -E '●|Active:'

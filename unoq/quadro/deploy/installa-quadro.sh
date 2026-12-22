#!/bin/sh
# Installa sulla UNO Q la RTU con quadro simulato (versione a due RTU, senza IED).
#   cd ~/quadro && sudo sh deploy/installa-quadro.sh rtu1     (o rtu2)
# Prima carica lo sketch firmware/rtu_unoq_quadro con App Lab.
set -e
QUALE=${1:?uso: sudo sh deploy/installa-quadro.sh rtu1|rtu2}
QUI=$(cd "$(dirname "$0")/.." && pwd)

mkdir -p /opt/rtu /var/lib/rtu
cp "$QUI"/scada/rtu_quadro.py "$QUI"/scada/comando_quadro.py "$QUI"/scada/bridge_router.py /opt/rtu/
cp "$QUI"/deploy/"$QUALE".json /opt/rtu/rtu.json
cp "$QUI"/deploy/rtu-quadro.service /etc/systemd/system/

# i servizi della versione con gli IED usano la porta 2404 e il Bridge: fermati
for s in rtu rtu-led rtu-iec104 rtu-display; do
    systemctl disable --now "$s" 2>/dev/null || true
done
systemctl daemon-reload
systemctl enable --now rtu-quadro
sleep 2
systemctl --no-pager --lines=5 status rtu-quadro
echo
echo "Prova:  python3 /opt/rtu/comando_quadro.py 127.0.0.1 stato"

#!/bin/sh
# Installa sul Mac il ponte UDP verso il devcontainer come servizio (launchd):
# parte al login e si riavvia da solo. Da lanciare nel Terminale del Mac:
#
#   sh installa-mac.sh 192.168.215.2      (IP del devcontainer: lo stampa ./unoq.sh)
#
# Per toglierlo: launchctl unload ~/Library/LaunchAgents/it.smartgrid.ponte-udp.plist
set -eu
DEV=${1:?uso: sh installa-mac.sh <IP del devcontainer>}
QUI=$(cd "$(dirname "$0")" && pwd)
PL="$HOME/Library/LaunchAgents/it.smartgrid.ponte-udp.plist"
mkdir -p "$HOME/.smartgrid" "$HOME/Library/LaunchAgents"
cp "$QUI/ponte_udp.py" "$HOME/.smartgrid/"      # fuori da Documenti: launchd non ha accesso li'
PY=$(command -v python3)
sed -e "s|__PYTHON__|$PY|g" -e "s|__HOME__|$HOME|g" -e "s|__DEVCONTAINER__|$DEV|g" "$QUI/it.smartgrid.ponte-udp.plist" > "$PL"
launchctl unload "$PL" 2>/dev/null || true
pkill -f 'ponte_udp.py --ascolta 14789' 2>/dev/null || true
launchctl load "$PL"
sleep 1
echo "ponte UDP attivo verso $DEV:14789 — log: $HOME/.smartgrid/ponte_udp.log"
tail -3 "$HOME/.smartgrid/ponte_udp.log" 2>/dev/null || true

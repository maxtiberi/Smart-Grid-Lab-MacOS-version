#!/bin/sh
# Installa sul Mac il ponte UDP verso il devcontainer. Da lanciare nel Terminale del Mac:
#
#   sh installa-mac.sh 192.168.215.2      (IP del devcontainer: lo stampa ./unoq.sh)
#
# Il ponte gira in una finestra del Terminale aperta da sola al login (elemento di login
# "ponte-rtu.command"). Non usa launchd: macOS non da' ai servizi launchd il permesso
# "Rete locale" e il ponte non riceverebbe i pacchetti della UNO Q.
# Per toglierlo: Impostazioni di Sistema -> Generali -> Elementi login -> ponte-rtu.command (-)
set -eu
DEV=${1:?uso: sh installa-mac.sh <IP del devcontainer>}
QUI=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$HOME/.smartgrid"
cp "$QUI/ponte_udp.py" "$QUI/ponte-rtu.command" "$HOME/.smartgrid/"
chmod +x "$HOME/.smartgrid/ponte-rtu.command"
echo "$DEV" > "$HOME/.smartgrid/devcontainer"

# vecchia versione con launchd: va tolta, non riceve pacchetti
PL="$HOME/Library/LaunchAgents/it.smartgrid.ponte-udp.plist"
if [ -f "$PL" ]; then launchctl unload "$PL" 2>/dev/null || true; mv "$PL" "$HOME/.smartgrid/" ; fi

# elemento di login (macOS chiede una volta il permesso di controllare "Eventi di Sistema")
osascript >/dev/null <<OSA || echo "! elemento di login non aggiunto: aggiungi a mano ~/.smartgrid/ponte-rtu.command in Impostazioni -> Generali -> Elementi login"
tell application "System Events"
    if not (exists login item "ponte-rtu.command") then
        make login item at end with properties {path:"$HOME/.smartgrid/ponte-rtu.command", hidden:false}
    end if
end tell
OSA

open -a Terminal "$HOME/.smartgrid/ponte-rtu.command"
echo "ponte avviato in una nuova finestra del Terminale verso $DEV:14789; ripartira' da solo a ogni login"

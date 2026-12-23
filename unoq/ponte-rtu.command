#!/bin/sh
# Ponte UDP UNO Q -> devcontainer, aperto nel Terminale al login (elemento di login).
# Gira nel Terminale perche' macOS da' il permesso "Rete locale" al Terminale ma non
# ai servizi launchd: avviato da launchd il ponte non riceve i pacchetti della UNO Q.
# Il file ~/.smartgrid/devcontainer contiene l'IP del devcontainer (lo scrive installa-mac.sh).
DEV=$(cat "$HOME/.smartgrid/devcontainer" 2>/dev/null || echo 192.168.215.2)
printf '\033]0;Ponte RTU fisica\007'
echo "Ponte RTU fisica: UNO Q -> devcontainer $DEV (lascia aperta questa finestra)"
pkill -f 'ponte_udp.py --ascolta 14789' 2>/dev/null; sleep 1
while true; do
    python3 "$HOME/.smartgrid/ponte_udp.py" --ascolta 14789 --verso "$DEV:14789" --porta-risposta 14789
    echo "ponte terminato, riavvio fra 2 s"; sleep 2
done

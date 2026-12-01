#!/bin/sh
# Riavvia polad se esce: dopo una modifica a polad.yaml basta `pkill polad`, senza ricreare il container
# (ricreandolo si perderebbero le interfacce collegate da containerlab).
# Il pce-bridge (REST/SSE per la dashboard, :8090) gira nello stesso container e parla con polad su 127.0.0.1:50051.
(while true; do
    pce-bridge
    echo "pce-bridge terminato, riavvio tra 2 s" >&2
    sleep 2
done) &
while true; do
    polad "$@"
    echo "polad terminato, riavvio tra 1 s" >&2
    sleep 1
done

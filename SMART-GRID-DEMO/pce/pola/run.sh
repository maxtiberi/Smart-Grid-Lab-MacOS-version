#!/bin/sh
# Riavvia polad se esce: dopo una modifica a polad.yaml basta `pkill polad`, senza ricreare il container
# (ricreandolo si perderebbero le interfacce collegate da containerlab).
while true; do
    polad "$@"
    echo "polad terminato, riavvio tra 1 s" >&2
    sleep 1
done

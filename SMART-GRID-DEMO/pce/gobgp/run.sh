#!/bin/sh
# Come pola/run.sh: `pkill gobgpd` dopo una modifica a gobgpd.yaml.
while true; do
    gobgpd "$@"
    echo "gobgpd terminato, riavvio tra 1 s" >&2
    sleep 1
done

#!/bin/sh
# Installa RETROGEN su Alpine (o qualsiasi Linux con python3)
set -e
if ! command -v python3 >/dev/null 2>&1; then
    if command -v apk >/dev/null 2>&1; then apk add --no-cache python3; else
        echo "python3 non trovato: installalo prima" >&2; exit 1; fi
fi
command -v apk >/dev/null 2>&1 && apk add --no-cache iproute2 ncurses-terminfo-base >/dev/null || true
install -m 0755 "$(dirname "$0")/retrogen.py" /usr/local/bin/retrogen
echo "Installato: /usr/local/bin/retrogen  (avvia come root: retrogen)"

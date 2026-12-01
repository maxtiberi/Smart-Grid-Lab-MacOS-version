#!/usr/bin/env bash
# apply.sh — applica ai router ACCESS1-1 e ACCESS1-3 il servizio L2 della VLAN 200 (VPLS 300 in EVPN-MPLS su LSP del PCE).
#
#   bash pce/l2/apply.sh --check     valida e mostra le differenze con la configurazione in esecuzione, senza modificare nulla
#   bash pce/l2/apply.sh --commit    applica (commit). NON salva su flash: poi `admin save` su ogni router
#
# I comandi sono in ACCESS1-1.cli e ACCESS1-3.cli (una riga = un comando MD-CLI; «#» inizia un commento).
# Con la configurazione già presente il confronto è vuoto: lo script è idempotente.
# Attenzione: se un router ha una sessione di configurazione ESCLUSIVA aperta (MGMT_CORE #2102) il commit viene rifiutato.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE="${1:---check}"
[[ "$MODE" == "--check" || "$MODE" == "--commit" ]] || { sed -n '2,10p' "${BASH_SOURCE[0]}"; exit 2; }
PASS="${SROS_PASSWORD:-NokiaSros1!}"
declare -A IP=( [ACCESS1-1]=192.168.30.11 [ACCESS1-3]=192.168.30.13 )
rc=0
for node in ACCESS1-1 ACCESS1-3; do
    echo "══ $node (${IP[$node]}) — $MODE"
    cmds="$(sed -e 's/[[:space:]]#.*$//' -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' "$HERE/$node.cli")"
    end="discard"; [[ "$MODE" == "--commit" ]] && end="commit"
    out="$({ printf 'environment more false\nedit-config private\n%s\nexit all\nvalidate\ncompare\n%s\nquit-config\nlogout\n' "$cmds" "$end"; } \
        | sshpass -p "$PASS" ssh -tt -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o StrictHostKeyChecking=no "admin@${IP[$node]}" 2>&1 | tr -d '\r')"
    if grep -aqE "MINOR|MAJOR" <<<"$out"; then echo "  ✗ errore:"; grep -aE "MINOR|MAJOR" <<<"$out" | sed 's/^/    /'; rc=1; continue; fi
    diff="$(sed -n '/^[^ ]*# compare/,/^[^ ]*# \(discard\|commit\)/p' <<<"$out" | grep -aE '^[+-] ' || true)"
    if [[ -z "$diff" ]]; then echo "  ✓ nessuna differenza: la configurazione in esecuzione è già quella del file"
    else echo "  differenze (+ da aggiungere, - da togliere):"; sed 's/^/    /' <<<"$diff"; fi
    [[ "$MODE" == "--commit" ]] && echo "  ✓ commit eseguito (non salvato su flash: admin save)"
done
exit $rc

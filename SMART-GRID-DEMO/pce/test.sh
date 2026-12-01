#!/usr/bin/env bash
# test.sh — prova di fumo della variante PCE: stato, protezione delle LSP dei router, uno scenario completo.
#   bash pce/test.sh [scenario]     default: symmetry (nessun guasto, ~10 s). 'all' esegue i quattro (~6 min)
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
BRIDGE="${PCE_BRIDGE_URL:-http://192.168.30.41:8090}"
SCEN="${1:-symmetry}"
fail=0
echo "▶ Stato"; bash "$HERE/status.sh" || fail=1
echo "▶ Le LSP dei router non sono toccabili"
victim="$(curl -s --noproxy '*' "$BRIDGE/api/pce/policies" | python3 -c "import json,sys; print(next((p['name'] for p in json.load(sys.stdin) if not p['managed']), ''))")"
if [[ -z "$victim" ]]; then echo "  (nessuna LSP dei router da provare)"; else
    code="$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' -X DELETE "$BRIDGE/api/pce/policies/$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))" "$victim")")"
    [[ "$code" == 403 ]] && echo "  ✓ DELETE di «$victim» rifiutato (403)" || { echo "  ✗ DELETE di «$victim» ha risposto $code"; fail=1; }
fi
echo "▶ Scenario: $SCEN"
python3 "$ROOT/scenarios/run.py" run "$SCEN" || fail=1
(( fail )) && { echo "✗ PROVA FALLITA"; exit 1; } || echo "✓ PROVA SUPERATA"

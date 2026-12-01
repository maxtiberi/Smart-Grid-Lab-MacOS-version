#!/usr/bin/env bash
# status.sh — stato della variante PCE del lab. Codice di uscita 0 solo se tutto è in ordine.
#   bash pce/status.sh [-q]     -q: solo il codice di uscita
set -uo pipefail
BRIDGE="${PCE_BRIDGE_URL:-http://192.168.30.41:8090}"
QUIET=0; [[ "${1:-}" == "-q" ]] && QUIET=1
rc=0
say() { (( QUIET )) || printf '%s\n' "$*"; }
ok()  { say "  ✓ $*"; }
ko()  { say "  ✗ $*"; rc=1; }

for c in pola gobgp pce-sw dc1 dc2 SR1-ACC1 SR1-ACC2 ACCESS1-1 ACCESS1-2 ACCESS1-3; do
    docker ps --format '{{.Names}}' | grep -qx "$c" || ko "container $c non in esecuzione"
done
(( rc == 0 )) && ok "container PCE e router in esecuzione"

state="$(curl -s --noproxy '*' -m 5 "$BRIDGE/api/pce/state" || true)"
if [[ -z "$state" ]]; then ko "pce-bridge non risponde su $BRIDGE"; exit 1; fi
python3 - "$state" "$QUIET" <<'PY' || rc=1
import json, sys
d = json.loads(sys.argv[1]); quiet = sys.argv[2] == "1"
bad = 0
def line(ok, msg):
    global bad
    if not ok: bad = 1
    if not quiet: print(f"  {'✓' if ok else '✗'} {msg}")
up = sum(1 for s in d["sessions"] if s["state"] == "up" and s["sync"] == "finished")
line(d["pola_up"], "Pola raggiungibile dal bridge")
line(up == 7, f"sessioni PCEP: {up}/7 su e sincronizzate")
nup = sum(1 for n in d["nodes"] if n["up"]); lup = sum(1 for l in d["links"] if l["up"])
line(d["ted_enabled"] and nup == 7 and lup == 8, f"TED (BGP-LS): {nup}/7 nodi, {lup}/8 link")
mine = [p for p in d["policies"] if p["managed"]]
other = [p for p in d["policies"] if not p["managed"]]
if not quiet: print(f"  · LSP gestite dal PCE: {len(mine)}; LSP dei router (non toccate): {len(other)}")
sys.exit(bad)
PY
exit $rc

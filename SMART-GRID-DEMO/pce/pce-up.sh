#!/usr/bin/env bash
# pce-up.sh — porta il lab Smart-Grid nella variante CON PCE (Pola + bridge in-band).
#
#   bash pce/pce-up.sh           genera network.pce.yaml, ferma il servizio dashboard,
#                                distrugge il lab attuale (SENZA --cleanup: clab-Smart-Grid/ resta)
#                                e rilancia network.pce.yaml
#   bash pce/pce-up.sh --no-service   non tocca il servizio systemd «smartgrid»
#
# Il lab si riavvia: GOOSE, telemetria, dashboard e Agentic IP Lab si fermano per 10-15 minuti.
# Per tornare al lab senza PCE: bash pce/pce-down.sh
set -euo pipefail
PCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEMO_DIR="$(dirname "$PCE_DIR")"
cd "$DEMO_DIR"
[[ -f .env ]] && { set -a; . ./.env; set +a; }
export LAB_HTTP_PROXY="${LAB_HTTP_PROXY:-${http_proxy:-${HTTP_PROXY:-}}}"
SERVICE=1; [[ "${1:-}" == "--no-service" ]] && SERVICE=0
TARGET="${PCE_TOPOLOGY:-network.pce.yaml}"

say() { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }

# systemd è attivo? Nei devcontainer «systemctl» è un segnaposto che risponde sempre OK: senza systemd non c'è servizio.
[[ -d /run/systemd/system ]] || SERVICE=0

# ── Controlli prima di toccare il lab ─────────────────────────────────────────
CLAB_MIN=0.69.0      # prima versione con il tipo nokia_srsim e il campo «components»
fail=0
command -v clab >/dev/null || { echo "✗ containerlab non trovato"; exit 1; }
CLAB_VER="$(clab version 2>/dev/null | awk '$1=="version:" {print $2; exit}')"
if [[ -n "$CLAB_VER" && "$(printf '%s\n%s\n' "$CLAB_MIN" "$CLAB_VER" | sort -V | head -1)" != "$CLAB_MIN" ]]; then
    echo "✗ containerlab $CLAB_VER è troppo vecchio: serve almeno $CLAB_MIN. Ricostruisci il devcontainer oppure:"
    echo "  bash -c \"\$(curl -sL https://get.containerlab.dev)\" -- -v 0.83.0"
    fail=1
fi
SRSIM_IMG="$(awk '$1=="image:" && $2 ~ /srsim/ {print $2; exit}' "$TARGET" 2>/dev/null || true)"
SRSIM_IMG="${SRSIM_IMG:-localhost/nokia/srsim:25.10.R1}"
docker image inspect "$SRSIM_IMG" >/dev/null 2>&1 || { echo "✗ manca l'immagine $SRSIM_IMG: docker load -i <file SR-SIM>.tar"; fail=1; }
[[ -s license.txt ]] || { echo "✗ manca la licenza SR-SIM: copiala in $DEMO_DIR/license.txt"; fail=1; }
(( fail == 0 )) || { echo "Il lab non è stato toccato."; exit 1; }
ROUTERS="192.168.30.2 192.168.30.3 192.168.30.4 192.168.30.5 192.168.30.11 192.168.30.12 192.168.30.13"

if [[ "$TARGET" == "network.pce.yaml" ]]; then
    if ! docker image inspect smartgrid/pola:local >/dev/null 2>&1; then
        say "Costruisco l'immagine di Pola (smartgrid/pola:local)"
        bash pce/pola/build-image.sh
    fi
    if ! docker image inspect smartgrid/gobgp:local >/dev/null 2>&1; then
        say "Costruisco l'immagine di GoBGP (smartgrid/gobgp:local)"
        bash pce/gobgp/build-image.sh
    fi
    say "Genero network.pce.yaml e le configurazioni dei router"
    python3 pce/build.py
fi

if [[ $SERVICE = 1 ]] && systemctl --user is-active --quiet smartgrid 2>/dev/null; then
    say "Fermo il servizio smartgrid (l'Agentic IP Lab ripristina il lab prima di uscire, fino a ~45 s)"
    systemctl --user stop smartgrid
fi

say "Distruggo il lab attuale (senza --cleanup)"
sudo --preserve-env=LAB_HTTP_PROXY clab destroy -t network.yaml || echo "  (nessun lab attivo da distruggere)"

# containerlab NON sovrascrive i config.cfg già presenti in clab-Smart-Grid/: senza questo passo i router
# ripartirebbero con la configurazione precedente e ignorerebbero lo startup-config del file di topologia.
say "Copio gli startup-config di $TARGET nella cartella del lab"
sudo python3 - "$TARGET" <<'PY'
import os, shutil, sys, yaml
topo = yaml.safe_load(open(sys.argv[1]))
lab = "clab-" + yaml.safe_load(open(sys.argv[1]))["name"]
for name, node in topo["topology"]["nodes"].items():
    src = node.get("startup-config")
    dst = os.path.join(lab, name, "A", "config", "cf3", "config.cfg")
    if src and os.path.isdir(os.path.dirname(dst)):
        if os.path.exists(dst):
            shutil.copy2(dst, dst + ".before-pce-up")
        shutil.copyfile(src, dst)
        print(f"  {name}: {src}")
PY

say "Avvio $TARGET"
sudo --preserve-env=LAB_HTTP_PROXY clab deploy -t "$TARGET"

say "Attendo che i router rispondano via gNMI (fino a 15 minuti)"
deadline=$((SECONDS + 900))
for ip in $ROUTERS; do
    until timeout 5 bash -c "exec 3<>/dev/tcp/$ip/57400" 2>/dev/null; do
        (( SECONDS < deadline )) || { echo "✗ $ip non risponde sulla 57400"; exit 1; }
        sleep 5
    done
    echo "  ✓ $ip"
done

if [[ $TARGET == *pce* ]]; then
    say "Attendo il pce-bridge (sessioni PCEP e TED di Pola, fino a 5 minuti)"
    deadline=$((SECONDS + 300)); ok=0
    while (( SECONDS < deadline )); do
        st="$(curl -s --noproxy '*' -m 4 http://192.168.30.41:8090/api/pce/state 2>/dev/null || true)"
        if [[ -n "$st" ]] && python3 - "$st" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
up = sum(1 for s in d["sessions"] if s["state"] == "up" and s["sync"] == "finished")
sys.exit(0 if d["pola_up"] and d["ted_enabled"] and up == 7 and sum(1 for l in d["links"] if l["up"]) == 8 else 1)
PY
        then ok=1; break; fi
        sleep 5
    done
    (( ok )) && echo "  ✓ 7 sessioni PCEP, TED completo (7 nodi, 8 link): http://192.168.30.41:8090/api/pce/state" \
             || echo "  ! il bridge non ha ancora un quadro completo: controlla 'docker exec pola pola session' e 'docker logs pola'"
fi

if [[ $SERVICE = 1 ]] && systemctl --user cat smartgrid >/dev/null 2>&1; then
    say "Riavvio il servizio smartgrid"
    systemctl --user start smartgrid
fi
say "Fatto. Verifica: docker exec pola pola session"

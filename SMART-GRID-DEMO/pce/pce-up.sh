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

if [[ $SERVICE = 1 ]] && systemctl --user cat smartgrid >/dev/null 2>&1; then
    say "Riavvio il servizio smartgrid"
    systemctl --user start smartgrid
fi
say "Fatto. Verifica: docker exec pola pola session"

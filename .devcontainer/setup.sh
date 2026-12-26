#!/usr/bin/env bash
# Preparazione dell'ambiente (Codespaces / devcontainer): strumenti usati dal lab e dal PCE.
# NON fornisce l'immagine dei router (localhost/nokia/srsim:25.10.R1) né la licenza: sono di Nokia e vanno
# caricate a parte (vedi docs/pce/README.md, «Requisiti»).
set -uo pipefail
# apt-get update può fallire per un repository terzo dell'immagine (es. chiave GPG di Yarn scaduta):
# non deve impedire l'installazione dei pacchetti, quindi niente «&&».
sudo apt-get update -qq >/dev/null 2>&1 || echo "! apt-get update con errori (proseguo)"
sudo apt-get install -y -qq sshpass python3 python3-yaml git curl >/dev/null 2>&1 || \
    echo "! installazione pacchetti non riuscita: servono sshpass, python3, python3-yaml"
# Il python3 nel PATH dell'immagine è /usr/local/bin/python3, che non vede python3-yaml di apt:
# installo i pacchetti di requirements.txt (PyYAML) anche lì (per l'utente e per sudo).
for py in "python3" "sudo python3"; do
    $py -c "import yaml" 2>/dev/null || $py -m pip install --quiet --root-user-action=ignore -r requirements.txt >/dev/null 2>&1 || \
        echo "! PyYAML non installato per: $py"
done
# gnmic: usato dal backend della dashboard per i guasti e la telemetria
command -v gnmic >/dev/null || bash -c "$(curl -sL https://get-gnmic.openconfig.net)" || echo "! gnmic non installato"
( cd SmartGrid-Nokia-Dashboard && [ -f package.json ] && npm install --no-audit --no-fund --silent ) || true
# SDK di Claude per l'Agentic IP Lab (facoltativo: senza, l'agente usa il cervello deterministico)
( cd agentic-ip-lab && npm ci --no-audit --no-fund --silent ) || echo "! dipendenze di agentic-ip-lab non installate (servono solo per usare Claude)"
echo
echo "Ambiente pronto. Prossimi passi (vedi docs/pce/README.md):"
echo "  1. carica l'immagine SR-SIM:  docker load -i srsim-25.10.R1.tar   e copia la licenza in SMART-GRID-DEMO/license.txt"
echo "  2. make pce-images && make pce-up"
echo "  3. make dashboard   → porta 3000 (vista PCE: /pce.html)"

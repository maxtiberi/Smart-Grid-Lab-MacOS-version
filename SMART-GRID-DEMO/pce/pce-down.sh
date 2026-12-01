#!/usr/bin/env bash
# pce-down.sh — torna al lab SENZA PCE (network.yaml). Stesse regole di pce-up.sh.
set -euo pipefail
PCE_TOPOLOGY=network.yaml exec bash "$(dirname "${BASH_SOURCE[0]}")/pce-up.sh" "$@"

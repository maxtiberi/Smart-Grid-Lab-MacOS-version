#!/usr/bin/env bash
# build-image.sh — compila Pola dal sorgente e crea l'immagine smartgrid/pola:local (amd64 e arm64).
#
# Perché non usare ghcr.io/nttcom/pola: l'immagine pubblicata (9 ottobre 2026) invia ai PCC un oggetto
# ASSOCIATION di tipo 6 (SR Policy) anche se il PCC non lo annuncia; SR OS 25.10 risponde con
# PCErr 26/1 «Association Type is not supported». Il sorgente aggiornato lo invia solo se negoziato.
#
#   bash pce/pola/build-image.sh            usa POLA_REF (default sotto)
#   POLA_REF=<commit|tag> bash ...          altra versione
# Serve internet (GitHub, go.dev, proxy.golang.org). Il toolchain Go, se manca, va in ~/.cache/smartgrid-pce.
set -euo pipefail
POLA_REF="${POLA_REF:-90367084916ab010b4f0deca4b4608ff5072bf71}"
IMAGE="${POLA_IMAGE:-smartgrid/pola:local}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CACHE="${HOME}/.cache/smartgrid-pce"; mkdir -p "$CACHE"
case "$(uname -m)" in x86_64|amd64) ARCH=amd64;; aarch64|arm64) ARCH=arm64;; *) echo "arch non supportata: $(uname -m)"; exit 1;; esac

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
git init -q "$WORK/src" && git -C "$WORK/src" remote add origin https://github.com/nttcom/pola.git
git -C "$WORK/src" fetch -q --depth 1 origin "$POLA_REF" && git -C "$WORK/src" checkout -q FETCH_HEAD
for P in "$HERE"/patches/*.patch; do   # patch locali a Pola (vedi patches/ e docs/pce/PHASE_2.md)
    [[ -e "$P" ]] && git -C "$WORK/src" apply "$P" && echo "  patch applicata: $(basename "$P")"
done
mkdir -p "$WORK/src/cmd/pce-bridge" && cp "$HERE/../bridge/main.go" "$WORK/src/cmd/pce-bridge/"   # sidecar REST/SSE (Fase 3)
NEED="$(awk '/^go /{print $2; exit}' "$WORK/src/go.mod")"

GO="$(command -v go || true)"
if [[ -z "$GO" ]] || [[ "$("$GO" env GOVERSION 2>/dev/null)" != "go$NEED" ]]; then
    GOROOT_DIR="$CACHE/go$NEED"
    if [[ ! -x "$GOROOT_DIR/go/bin/go" ]]; then
        echo "▶ Scarico Go $NEED ($ARCH)"; mkdir -p "$GOROOT_DIR"
        curl -sSfL "https://go.dev/dl/go$NEED.linux-$ARCH.tar.gz" | tar xz -C "$GOROOT_DIR"
    fi
    GO="$GOROOT_DIR/go/bin/go"
fi
echo "▶ Compilo Pola $(git -C "$WORK/src" rev-parse --short HEAD) con $("$GO" version)"
mkdir -p "$WORK/bin"
(cd "$WORK/src" && GOPATH="$CACHE/gopath" CGO_ENABLED=0 GOOS=linux GOARCH="$ARCH" \
    "$GO" build -ldflags "-X github.com/nttcom/pola/internal/version.version=$(git rev-parse --short HEAD)" -o "$WORK/bin/" ./cmd/polad ./cmd/pola ./cmd/pce-bridge)
cp "$HERE/Dockerfile" "$HERE/run.sh" "$WORK/bin/"
PROXY_ARGS=()
for v in http_proxy https_proxy no_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY; do
    [[ -n "${!v:-}" ]] && PROXY_ARGS+=(--build-arg "$v=${!v}")
done
docker build -q -t "$IMAGE" "${PROXY_ARGS[@]}" "$WORK/bin" >/dev/null
echo "✓ $IMAGE pronta: $(docker run --rm --entrypoint polad "$IMAGE" --version)"

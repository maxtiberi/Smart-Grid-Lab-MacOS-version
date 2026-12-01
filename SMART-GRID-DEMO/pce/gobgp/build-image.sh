#!/usr/bin/env bash
# build-image.sh — compila GoBGP (stessa versione che Pola usa come libreria) e crea smartgrid/gobgp:local.
# Non esiste un'immagine multi-arch ufficiale usabile (osrg/gobgp è single-arch, ghcr.io negata).
#   GOBGP_VERSION=v4.11.0 bash pce/gobgp/build-image.sh
set -euo pipefail
GOBGP_VERSION="${GOBGP_VERSION:-v4.11.0}"
IMAGE="${GOBGP_IMAGE:-smartgrid/gobgp:local}"
GO_VERSION="${GO_VERSION:-1.27.4}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CACHE="${HOME}/.cache/smartgrid-pce"; mkdir -p "$CACHE"
case "$(uname -m)" in x86_64|amd64) ARCH=amd64;; aarch64|arm64) ARCH=arm64;; *) echo "arch non supportata"; exit 1;; esac
GO="$(command -v go || true)"
if [[ -z "$GO" ]] || [[ "$("$GO" env GOVERSION 2>/dev/null)" != "go$GO_VERSION" ]]; then
    D="$CACHE/go$GO_VERSION"
    [[ -x "$D/go/bin/go" ]] || { echo "▶ Scarico Go $GO_VERSION ($ARCH)"; mkdir -p "$D"; curl -sSfL "https://go.dev/dl/go$GO_VERSION.linux-$ARCH.tar.gz" | tar xz -C "$D"; }
    GO="$D/go/bin/go"
fi
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
echo "▶ Compilo GoBGP $GOBGP_VERSION"
GOPATH="$CACHE/gopath" GOBIN="$WORK" CGO_ENABLED=0 GOOS=linux GOARCH="$ARCH" GOFLAGS=-mod=mod \
    "$GO" install "github.com/osrg/gobgp/v4/cmd/gobgpd@$GOBGP_VERSION" "github.com/osrg/gobgp/v4/cmd/gobgp@$GOBGP_VERSION"
# con GOARCH diverso dall'host go install usa una sottocartella linux_<arch>
find "$WORK" -mindepth 2 -type f -exec mv {} "$WORK/" \; 2>/dev/null || true
cp "$HERE/Dockerfile" "$HERE/run.sh" "$WORK/"
PROXY_ARGS=(); for v in http_proxy https_proxy no_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY; do [[ -n "${!v:-}" ]] && PROXY_ARGS+=(--build-arg "$v=${!v}"); done
docker build -q -t "$IMAGE" "${PROXY_ARGS[@]}" "$WORK" >/dev/null
echo "✓ $IMAGE pronta: $(docker run --rm --entrypoint gobgpd "$IMAGE" --version 2>&1 | head -1)"

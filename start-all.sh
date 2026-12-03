#!/bin/bash
# ============================================================
#  start-all.sh — avvia insieme la Smart Grid Dashboard e l'Agentic IP Lab
#
#    Smart Grid Dashboard   http://<indirizzo>:3000       SmartGrid-Nokia-Dashboard/ping-service.js
#    Agentic IP Lab         http://<indirizzo>:3100/lab   agentic-ip-lab/server.js
#    Home del progetto      http://<indirizzo>:3100/      servita dallo stesso server; da lì si raggiungono le dashboard
#
#  Uso:  bash start-all.sh [--sim] [--no-open] [--supervised] [--host <indirizzo>] [--reconfigure]
#    --sim          l'Agentic IP Lab usa solo il simulatore e non tocca i router
#    --no-open      non apre il browser
#    --supervised   se un servizio cade, ferma l'altro ed esce con errore (per systemd Restart=always)
#    --host <ind.>  indirizzo su cui i due web server ascoltano: un IP del server, 0.0.0.0 (tutte le
#                   interfacce) o 127.0.0.1 (solo locale). Viene salvato in .env (LAB_BIND) e riusato
#    --reconfigure  richiede di nuovo l'indirizzo anche se è già salvato
#
#  Indirizzo di ascolto: alla prima esecuzione interattiva lo script elenca gli IP del server e chiede
#  quale usare, poi lo salva in .env (LAB_BIND, file non versionato). Senza terminale (systemd) usa il
#  valore salvato; se non c'è, la dashboard ascolta su tutte le interfacce e l'Agentic IP Lab su HOST
#  di agentic-ip-lab/.env (default 127.0.0.1, solo locale).
#
#  Nel browser apre, in quest'ordine: la Home, la Smart Grid Dashboard, l'Agentic IP Lab.
#
#  Resta in primo piano. Ctrl+C ferma i servizi avviati da questo script: l'Agentic IP Lab prima
#  riporta il lab com'era (porte, metriche, perdite, traffico), può servire fino a mezzo minuto.
#  Un servizio già in ascolto sulla sua porta non viene riavviato e non viene fermato.
#
#  Log: /tmp/ping-service.log e /tmp/agentic-ip-lab.log (cartella cambiabile con LOG_DIR).
#  Le porte sono quelle dei due progetti: la dashboard in SmartGrid-Nokia-Dashboard/config.json,
#  l'Agentic IP Lab in PORT e HOST (variabili d'ambiente o agentic-ip-lab/.env).
#  Il lab (containerlab) non viene avviato da qui: per quello c'è SMART-GRID-DEMO/start-lab.sh.
# ============================================================

ROOT="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
DASH_DIR="$ROOT/SmartGrid-Nokia-Dashboard"
LAB_DIR="$ROOT/agentic-ip-lab"
LOG_DIR="${LOG_DIR:-/tmp}"
DASH_LOG="$LOG_DIR/ping-service.log"
LAB_LOG="$LOG_DIR/agentic-ip-lab.log"
READY_WAIT=40      # secondi di attesa perché un servizio sia pronto
STOP_WAIT=45       # secondi di attesa all'arresto (il ripristino del lab ne usa fino a 30)
ENV_FILE="$ROOT/.env"   # impostazioni locali (non versionate): LAB_BIND = indirizzo di ascolto dei web server
if [ -z "${LAB_BIND:-}" ] && [ -f "$ENV_FILE" ]; then
    LAB_BIND=$(sed -n 's/^[[:space:]]*LAB_BIND[[:space:]]*=[[:space:]]*["'\'']\{0,1\}\([^"'\'' ]*\).*/\1/p' "$ENV_FILE" | tail -1)
fi

if [ -t 1 ]; then
    RED=$'\033[0;31m'; GREEN=$'\033[0;32m'; YELLOW=$'\033[1;33m'; CYAN=$'\033[0;36m'; BOLD=$'\033[1m'; RESET=$'\033[0m'
else
    RED=; GREEN=; YELLOW=; CYAN=; BOLD=; RESET=
fi

usage() {   # stampa il commento d'intestazione, fino alla riga di chiusura
    awk 'NR >= 3 { if ($0 ~ /^# =+$/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
}

OPEN=1
SIM=0
SUPERVISED=0
RECONF=0
HOST_ARG=
while [ $# -gt 0 ]; do
    case "$1" in
        --no-open) OPEN=0 ;;
        --sim)     SIM=1 ;;
        --supervised) SUPERVISED=1 ;;
        --reconfigure) RECONF=1 ;;
        --host) shift; HOST_ARG="${1:-}" ;;
        --host=*) HOST_ARG="${1#--host=}" ;;
        -h|--help) usage; exit 0 ;;
        *) echo "${RED}Opzione sconosciuta: $1${RESET}"; usage; exit 2 ;;
    esac
    shift
done

die() { echo "${RED}✗ $*${RESET}"; exit 1; }

# ── Indirizzo su cui pubblicare i web server ──────────────────
valid_ipv4() { [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] && for o in "${BASH_REMATCH[@]:1}"; do [ "$o" -le 255 ] || return 1; done; }
host_ips() {   # «IP interfaccia» per ogni IPv4 globale del server
    # escluse le interfacce interne di Docker e containerlab (docker0, br-<id>, veth): a un client remoto non servono
    if command -v ip >/dev/null 2>&1; then ip -4 -o addr show scope global 2>/dev/null | awk '$2 !~ /^(docker[0-9]*|br-[0-9a-f]+|veth.*)$/ {split($4,a,"/"); print a[1], $2}'
    else hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9.]+$' | awk '{print $1, "-"}'; fi
}
save_bind() {
    local tmp; tmp=$(mktemp)
    { [ -f "$ENV_FILE" ] && grep -v '^[[:space:]]*LAB_BIND[[:space:]]*=' "$ENV_FILE"; echo "LAB_BIND=$1"; } >"$tmp" && mv "$tmp" "$ENV_FILE" && chmod 600 "$ENV_FILE"
    echo "${GREEN}✓ Indirizzo salvato in .env (LAB_BIND=$1): verrà riusato ai prossimi avvii (--reconfigure per cambiarlo)${RESET}"
}
ask_bind() {
    local ips=() names=() line i choice
    while read -r line; do [ -n "$line" ] && ips+=("${line%% *}") && names+=("${line#* }"); done < <(host_ips)
    echo ""
    echo "${BOLD}Su quale indirizzo vuoi pubblicare la dashboard (porta $DASH_PORT_HINT) e la Home / Agentic IP Lab (porta 3100)?${RESET}"
    echo "  I client remoti raggiungono il server solo se ascolta su un indirizzo che possono vedere."
    i=1
    for n in "${!ips[@]}"; do printf '  %d) %-16s interfaccia %s\n' "$i" "${ips[$n]}" "${names[$n]}"; i=$((i + 1)); done
    printf '  %d) %-16s tutte le interfacce\n' "$i" "0.0.0.0"; local all=$i; i=$((i + 1))
    printf '  %d) %-16s solo questo server (nessun accesso remoto)\n' "$i" "127.0.0.1"; local loc=$i; i=$((i + 1))
    printf '  %d) un altro indirizzo\n' "$i"; local other=$i
    while true; do
        read -r -p "  Scelta [1]: " choice </dev/tty || return 1
        choice=${choice:-1}
        if [[ "$choice" =~ ^[0-9]+$ ]] && [ "$choice" -ge 1 ] && [ "$choice" -le "${#ips[@]}" ]; then LAB_BIND="${ips[$((choice - 1))]}"; break
        elif [ "$choice" = "$all" ]; then LAB_BIND=0.0.0.0; break
        elif [ "$choice" = "$loc" ]; then LAB_BIND=127.0.0.1; break
        elif [ "$choice" = "$other" ]; then
            read -r -p "  Indirizzo IPv4: " LAB_BIND </dev/tty
            valid_ipv4 "$LAB_BIND" && break || echo "${RED}  indirizzo non valido${RESET}"
        else echo "${RED}  scelta non valida${RESET}"; fi
    done
}
DASH_PORT_HINT=3000
if [ -n "$HOST_ARG" ]; then
    valid_ipv4 "$HOST_ARG" || die "--host: indirizzo IPv4 non valido: $HOST_ARG"
    LAB_BIND="$HOST_ARG"; save_bind "$LAB_BIND"
elif { [ -z "${LAB_BIND:-}" ] || [ "$RECONF" = 1 ]; } && [ "$SUPERVISED" = 0 ] && [ -t 0 ] && [ -t 1 ]; then
    ask_bind && save_bind "$LAB_BIND"
fi
if [ -n "${LAB_BIND:-}" ]; then
    valid_ipv4 "$LAB_BIND" || die "LAB_BIND in .env non è un indirizzo IPv4 valido: $LAB_BIND"
    export DASH_HOST="$LAB_BIND" HOST="$LAB_BIND"     # HOST prevale su quello di agentic-ip-lab/.env
    if [ "$LAB_BIND" != 127.0.0.1 ]; then
        echo "${YELLOW}⚠ I web server saranno raggiungibili da altre macchine su $LAB_BIND, senza autenticazione: la dashboard"
        echo "  può anche cambiare la configurazione dei router (servizi L2, LSP). Limita l'accesso con un firewall se serve.${RESET}"
    fi
fi

# ── Prerequisiti ──────────────────────────────────────────────
command -v node >/dev/null 2>&1 || die "Node.js non trovato. Installalo da https://nodejs.org e riprova."
node -e 'process.exit(parseInt(process.versions.node, 10) >= 18 ? 0 : 1)' || die "Serve Node.js 18 o successivo (trovato $(node --version))."
[ -f "$DASH_DIR/ping-service.js" ] || die "Non trovo $DASH_DIR/ping-service.js"
[ -f "$LAB_DIR/server.js" ]        || die "Non trovo $LAB_DIR/server.js"
mkdir -p "$LOG_DIR" 2>/dev/null || die "Non posso scrivere i log in $LOG_DIR"

# Le porte si leggono dai progetti stessi, così lo script non ne tiene una copia che potrebbe invecchiare.
DASH_PORT=$(cd "$DASH_DIR" && node -e "console.log(require('./config.json').services.pingService.port)" 2>/dev/null)
[ -n "$DASH_PORT" ] || die "Non riesco a leggere la porta da $DASH_DIR/config.json"
LAB_ADDR=$(cd "$LAB_DIR" && node -e "require('./lib/env'); console.log((process.env.PORT || 3100) + ' ' + (process.env.HOST || '127.0.0.1'))" 2>/dev/null)
LAB_PORT=${LAB_ADDR% *}
[ -n "$LAB_PORT" ] || die "Non riesco a leggere la porta dell'Agentic IP Lab"

port_busy() {
    if command -v lsof >/dev/null 2>&1; then
        lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
    elif command -v ss >/dev/null 2>&1; then
        ss -tln 2>/dev/null | awk '{print $4}' | grep -q ":$1\$"
    else
        (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
    fi
}
listener_pid() { lsof -t -nP -iTCP:"$1" -sTCP:LISTEN 2>/dev/null | head -1; }

open_url() {
    if [ "$(uname)" = "Darwin" ]; then open "$1" >/dev/null 2>&1
    elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$1" >/dev/null 2>&1 &
    fi
}

# ── Arresto ───────────────────────────────────────────────────
DASH_PID=
LAB_PID=

stop_all() {
    local pid n=0 alive
    for pid in $DASH_PID $LAB_PID; do kill -TERM "$pid" 2>/dev/null; done
    while [ $n -lt $STOP_WAIT ]; do
        alive=0
        for pid in $DASH_PID $LAB_PID; do kill -0 "$pid" 2>/dev/null && alive=1; done
        [ $alive = 0 ] && return 0
        if [ $n = 3 ] && [ -n "$LAB_PID" ] && kill -0 "$LAB_PID" 2>/dev/null; then
            echo "  L'Agentic IP Lab sta riportando il lab com'era: attendo (fino a $((STOP_WAIT - n)) s)..."
        fi
        sleep 1; n=$((n + 1))
    done
    for pid in $DASH_PID $LAB_PID; do
        kill -0 "$pid" 2>/dev/null && echo "${RED}✗ Il processo $pid non si è fermato entro $STOP_WAIT s.${RESET}"
    done
    [ -n "$LAB_PID" ] && kill -0 "$LAB_PID" 2>/dev/null && echo "  Se l'Agentic IP Lab aveva guasti attivi, ripristina il lab con: node $LAB_DIR/bin/restore-lab.js --force"
    return 1
}

on_signal() {
    trap '' INT TERM HUP       # un secondo Ctrl+C non deve interrompere il ripristino del lab
    echo
    echo "${YELLOW}Arresto dei servizi avviati da questo script...${RESET}"
    stop_all && echo "${GREEN}✓ Fatto.${RESET}"
    exit 0
}
trap on_signal INT TERM HUP

# ── Avvio ─────────────────────────────────────────────────────
echo ""
echo "${BOLD}${CYAN}Smart Grid: avvio di dashboard e Agentic IP Lab${RESET}"
echo ""

if port_busy "$DASH_PORT"; then
    pid=$(listener_pid "$DASH_PORT")
    echo "${YELLOW}⚠ Smart Grid Dashboard già in ascolto sulla porta $DASH_PORT${pid:+ (PID $pid)}: la lascio com'è.${RESET}"
else
    echo "${CYAN}▶ Avvio la Smart Grid Dashboard (porta $DASH_PORT)...${RESET}"
    # NO_PROXY evita che un proxy aziendale intercetti le richieste a localhost.
    ( cd "$DASH_DIR" && NO_PROXY=localhost,127.0.0.1,::1,${LAB_BIND:-} no_proxy=localhost,127.0.0.1,::1,${LAB_BIND:-} exec node ping-service.js ) >"$DASH_LOG" 2>&1 </dev/null &
    DASH_PID=$!
fi

if port_busy "$LAB_PORT"; then
    pid=$(listener_pid "$LAB_PORT")
    echo "${YELLOW}⚠ Agentic IP Lab già in ascolto sulla porta $LAB_PORT${pid:+ (PID $pid)}: lo lascio com'è.${RESET}"
else
    if [ "$SIM" = 1 ]; then
        echo "${CYAN}▶ Avvio l'Agentic IP Lab in sola simulazione (porta $LAB_PORT)...${RESET}"
        export DRIVER=sim
    else
        echo "${CYAN}▶ Avvio l'Agentic IP Lab (porta $LAB_PORT)...${RESET}"
    fi
    ( cd "$LAB_DIR" && exec node server.js ) >"$LAB_LOG" 2>&1 </dev/null &
    LAB_PID=$!
fi

# Attesa che ogni servizio scriva la riga con cui annuncia di essere in ascolto.
wait_ready() {    # pid  log  espressione  secondi
    local pid=$1 log=$2 re=$3 max=$4 n=0
    while [ $n -lt "$max" ]; do
        grep -q "$re" "$log" 2>/dev/null && return 0
        kill -0 "$pid" 2>/dev/null || return 1
        sleep 1; n=$((n + 1))
    done
    return 2
}

start_failed() {  # nome  log  esito
    if [ "$3" = 1 ]; then echo "${RED}✗ $1 si è fermata subito.${RESET}"
    else echo "${RED}✗ $1 non risponde dopo $READY_WAIT s.${RESET}"; fi
    echo "  Ultime righe di $2:"
    tail -n 12 "$2" 2>/dev/null | sed 's/^/    /'
    echo "${YELLOW}Arresto quanto era già partito...${RESET}"
    trap '' INT TERM HUP
    stop_all
    exit 1
}

if [ -n "$DASH_PID" ]; then
    wait_ready "$DASH_PID" "$DASH_LOG" 'Ping service running on' "$READY_WAIT"; rc=$?
    [ $rc = 0 ] || start_failed "La Smart Grid Dashboard" "$DASH_LOG" $rc
    echo "${GREEN}✓ Smart Grid Dashboard avviata (PID $DASH_PID)${RESET}"
fi
if [ -n "$LAB_PID" ]; then
    wait_ready "$LAB_PID" "$LAB_LOG" 'Agentic IP Lab .*http://' "$READY_WAIT"; rc=$?
    [ $rc = 0 ] || start_failed "L'Agentic IP Lab" "$LAB_LOG" $rc
    echo "${GREEN}✓ Agentic IP Lab avviato (PID $LAB_PID)${RESET}"
fi

# indirizzo da mostrare: quello di ascolto; con 0.0.0.0 (o senza scelta) il primo IP del server
SHOW_HOST="${LAB_BIND:-}"
if [ -z "$SHOW_HOST" ] || [ "$SHOW_HOST" = 0.0.0.0 ]; then SHOW_HOST=$(host_ips | head -1 | cut -d' ' -f1); fi
[ -n "$SHOW_HOST" ] || SHOW_HOST=localhost
DASH_URL="http://$SHOW_HOST:$DASH_PORT/"
LAB_URL=
[ -n "$LAB_PID" ] && LAB_URL=$(grep -o 'http://[^ ]*' "$LAB_LOG" 2>/dev/null | head -1)
[ -n "$LAB_URL" ] || LAB_URL="http://$SHOW_HOST:$LAB_PORT"
LAB_URL=${LAB_URL/0.0.0.0/$SHOW_HOST}
LAB_URL=${LAB_URL%/}

HOME_URL="$LAB_URL/home"    # la Home: il server la serve su «/»; «/home» è il vecchio indirizzo e rimanda lì
LAB_URL="$LAB_URL/lab"      # la pagina dell'Agentic IP Lab

echo ""
echo "  ${BOLD}• Home del progetto${RESET}     $HOME_URL"
echo "  ${BOLD}• Smart Grid Dashboard${RESET}  $DASH_URL"
echo "  ${BOLD}• Agentic IP Lab${RESET}        $LAB_URL"
[ -n "$DASH_PID$LAB_PID" ] && echo "  ${BOLD}• Log${RESET}                   tail -f $DASH_LOG $LAB_LOG"
echo ""

if [ "$OPEN" = 1 ]; then
    # Prima la Home, da cui si raggiungono le dashboard, poi le due dashboard; una breve pausa tiene le schede in quest'ordine.
    for url in "$HOME_URL" "$DASH_URL" "$LAB_URL"; do
        open_url "$url"
        sleep 0.5
    done
fi

if [ -z "$DASH_PID$LAB_PID" ]; then
    echo "Entrambi i servizi erano già attivi: non c'è nulla da avviare."
    exit 0
fi

echo "${YELLOW}Lascia questa finestra aperta finché usi i servizi.${RESET}"
echo "Ctrl+C li ferma (solo quelli avviati da questo script)."
echo ""

# ── Sorveglianza ──────────────────────────────────────────────
# Se un servizio si ferma da solo lo si dice una volta; l'altro continua. Si esce quando non ne resta nessuno.
DASH_LOST=0
LAB_LOST=0
while true; do
    alive=0
    if [ -n "$DASH_PID" ]; then
        if kill -0 "$DASH_PID" 2>/dev/null; then alive=1
        elif [ $DASH_LOST = 0 ]; then
            DASH_LOST=1
            echo "${RED}✗ La Smart Grid Dashboard si è fermata. Ultime righe di $DASH_LOG:${RESET}"
            tail -n 8 "$DASH_LOG" 2>/dev/null | sed 's/^/    /'
        fi
    fi
    if [ -n "$LAB_PID" ]; then
        if kill -0 "$LAB_PID" 2>/dev/null; then alive=1
        elif [ $LAB_LOST = 0 ]; then
            LAB_LOST=1
            echo "${RED}✗ L'Agentic IP Lab si è fermato. Ultime righe di $LAB_LOG:${RESET}"
            tail -n 8 "$LAB_LOG" 2>/dev/null | sed 's/^/    /'
        fi
    fi
    [ $alive = 0 ] && break
    # Se uno dei due servizi avviati da qui è caduto, fermo l'altro e esco con errore:
    # un supervisore (es. systemd con Restart=always) può così riavviare tutto.
    if [ $((DASH_LOST + LAB_LOST)) -gt 0 ] && [ "$SUPERVISED" = 1 ]; then
        echo "${YELLOW}Un servizio è caduto: fermo l'altro ed esco, per il riavvio da parte del supervisore.${RESET}"
        trap '' INT TERM HUP
        stop_all
        exit 1
    fi
    sleep 2
done
echo "${RED}Nessun servizio avviato da questo script è più attivo: esco.${RESET}"
exit 1

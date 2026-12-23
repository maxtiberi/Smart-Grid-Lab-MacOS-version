#!/usr/bin/env python3
"""Ponte UDP per il tunnel VXLAN UNO Q <-> lab (al posto di socat).

Ascolta su una porta, inoltra al bersaglio e rimanda indietro le risposte
all'ultimo mittente. Non si chiude mai per un errore di rete (porta giu',
bersaglio non ancora pronto): lo segnala e continua.

  Mac:           python3 ponte_udp.py --ascolta 14789 --verso 192.168.215.2:14789 --porta-risposta 14789
  devcontainer:  python3 ponte_udp.py --ascolta 14789 --verso 192.168.30.6:14790 --sorgente 14790
"""
import argparse
import select
import socket
import time


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ascolta", type=int, required=True)
    ap.add_argument("--verso", required=True, help="host:porta")
    ap.add_argument("--sorgente", type=int, default=0, help="porta locale verso il bersaglio")
    ap.add_argument("--porta-risposta", type=int, default=0,
                    help="rimanda le risposte sempre a questa porta del mittente (la dstport VXLAN della UNO Q), "
                         "qualunque porta sorgente usi il mittente")
    a = ap.parse_args()
    host, porta = a.verso.rsplit(":", 1)
    bersaglio = (host, int(porta))

    entrata = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    entrata.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    entrata.bind(("0.0.0.0", a.ascolta))
    uscita = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    uscita.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    uscita.bind(("0.0.0.0", a.sorgente))

    mittente = None
    conta = {"andata": 0, "ritorno": 0}
    ultimo_log = time.monotonic()
    print(f"ponte: :{a.ascolta} -> {a.verso} (sorgente :{uscita.getsockname()[1]})", flush=True)
    while True:
        pronti, _, _ = select.select([entrata, uscita], [], [], 5)
        for s in pronti:
            try:
                dati, da = s.recvfrom(65535)
            except OSError as e:          # es. ICMP "port unreachable" di un invio precedente
                print(f"avviso: {e}", flush=True)
                continue
            try:
                if s is entrata:
                    if a.porta_risposta:
                        da = (da[0], a.porta_risposta)
                    if da != mittente:
                        print(f"mittente: {da[0]}:{da[1]}", flush=True)
                        mittente = da
                    uscita.sendto(dati, bersaglio)
                    conta["andata"] += 1
                elif da[0] == bersaglio[0] and mittente:
                    entrata.sendto(dati, mittente)
                    conta["ritorno"] += 1
            except OSError as e:
                print(f"avviso: {e}", flush=True)
        if time.monotonic() - ultimo_log >= 30:
            print(f"pacchetti: andata {conta['andata']}, ritorno {conta['ritorno']}", flush=True)
            ultimo_log = time.monotonic()


if __name__ == "__main__":
    main()

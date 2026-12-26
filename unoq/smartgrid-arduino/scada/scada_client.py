#!/usr/bin/env python3
"""SCADA minimale a riga di comando, solo libreria standard.

Uso:
    python3 scada_client.py --host 10.50.1.10 monitor       # quadro aggiornato ogni secondo
    python3 scada_client.py --host 10.50.1.10 chiudi 1      # chiude l'apparato in posizione 1
    python3 scada_client.py --host 10.50.1.10 apri 2        # apre l'apparato in posizione 2
    python3 scada_client.py --host 10.50.1.10 reset 1       # resetta lo scatto in posizione 1

Il numero e' la POSIZIONE nella mappa della RTU (1 = indirizzi 100..199, ...),
non l'indirizzo Modbus dell'IED: la colonna "tipo" del quadro dice cosa c'e'.

Con l'emulatore locale: --host 127.0.0.1 --porta 5020

In modalita' monitor stampa anche gli EVENTI (cambi di stato) con l'ora,
e il tempo di risposta della RTU: utile per misurare l'effetto di un guasto
di link nella rete IP/MPLS.
"""

from __future__ import annotations   # «X | None» anche con Python 3.9 (macOS)

import argparse
import sys
import time
from datetime import datetime

import mappa as M
from modbus_tcp import ClientModbus, EccezioneModbus


def leggi_quadro(c: ClientModbus) -> dict:
    rtu = c.leggi_ingressi(0, M.RTU_N_IR)
    quadro = {"uptime": rtu[M.RTU_IR_UPTIME], "cicli": rtu[M.RTU_IR_CICLI],
              "rifiutati": rtu[M.RTU_IR_CMD_RIFIUTATI], "ied": []}
    for pos in range(1, rtu[M.RTU_IR_N_IED] + 1):
        ir = c.leggi_ingressi(M.base(pos), M.N_IR)
        di = c.leggi_ingressi_discreti(M.base(pos), M.N_DI)
        quadro["ied"].append({
            "tipo": ir[M.IR_TIPO], "posizione": ir[M.IR_POSIZIONE],
            "a": ir[M.IR_MISURA_A], "b": ir[M.IR_MISURA_B],
            "comm": ir[M.IR_STATO_COMM], "errori": ir[M.IR_ERRORI],
            "scatto": di[M.DI_SCATTO],
        })
    return quadro


def eventi(prec: dict | None, ora: dict) -> list[str]:
    if prec is None or len(prec["ied"]) != len(ora["ied"]):
        return []
    out = []
    for i, (a, b) in enumerate(zip(prec["ied"], ora["ied"]), start=1):
        if a["posizione"] != b["posizione"]:
            out.append(f"IED {i}: {M.NOMI_POSIZIONE[a['posizione']]} -> {M.NOMI_POSIZIONE[b['posizione']]}")
        if a["scatto"] != b["scatto"]:
            out.append(f"IED {i}: " + ("SCATTO PROTEZIONE" if b["scatto"] else "scatto resettato"))
        if a["comm"] != b["comm"]:
            out.append(f"IED {i}: comunicazione {M.NOMI_COMM[a['comm']]} -> {M.NOMI_COMM[b['comm']]}")
    if ora["rifiutati"] != prec["rifiutati"]:
        out.append(f"RTU: comandi rifiutati {ora['rifiutati']}")
    return out


def stampa_quadro(q: dict, rtt_ms: float):
    print(f"\n{datetime.now():%H:%M:%S}  RTU uptime {q['uptime']} s  cicli {q['cicli']}  "
          f"risposta {rtt_ms:.0f} ms  comandi rifiutati {q['rifiutati']}")
    print("  pos  tipo          posizione      scatto  misura A  misura B  comm       errori")
    for i, d in enumerate(q["ied"], start=1):
        print(f"  {i:<4} {M.NOMI_TIPO.get(d['tipo'], '?'):13} {M.NOMI_POSIZIONE.get(d['posizione'], '?'):14} "
              f"{'SI' if d['scatto'] else 'no':7} {d['a']:8}  {d['b']:8}  {M.NOMI_COMM[d['comm']]:10} {d['errori']}")


def monitor(c: ClientModbus, periodo: float):
    prec = None
    collegata = None
    while True:
        t0 = time.monotonic()
        try:
            q = leggi_quadro(c)
            rtt = (time.monotonic() - t0) * 1000
            if collegata is False:
                print(f"{datetime.now():%H:%M:%S.%f}"[:-3] + "  EVENTO  RTU di nuovo raggiungibile")
            collegata = True
            for e in eventi(prec, q):
                print(f"{datetime.now():%H:%M:%S.%f}"[:-3] + f"  EVENTO  {e}")
            stampa_quadro(q, rtt)
            prec = q
        except (OSError, ConnectionError, EccezioneModbus) as e:
            if collegata is not False:
                print(f"{datetime.now():%H:%M:%S.%f}"[:-3] + f"  EVENTO  RTU irraggiungibile ({e})")
            collegata = False
            c.chiudi()
        time.sleep(max(0.0, periodo - (time.monotonic() - t0)))


def comando(c: ClientModbus, azione: str, pos: int):
    n = c.leggi_ingressi(M.RTU_IR_N_IED, 1)[0]
    if not 1 <= pos <= n:
        sys.exit(f"posizione {pos} inesistente: questa RTU ha IED nelle posizioni 1..{n}")
    try:
        if azione == "reset":
            c.scrivi_coil(M.base(pos) + M.CO_RESET, True)
        else:
            c.scrivi_coil(M.base(pos) + M.CO_COMANDO, azione == "chiudi")
        print(f"Comando '{azione}' accettato dalla RTU per IED {pos}")
    except EccezioneModbus as e:
        print(f"Comando '{azione}' RIFIUTATO per IED {pos}: {e}")
        sys.exit(1)


def main():
    ap = argparse.ArgumentParser(description="SCADA minimale Modbus TCP")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--porta", type=int, default=502)
    ap.add_argument("--periodo", type=float, default=1.0, help="secondi tra due letture (monitor)")
    ap.add_argument("azione", nargs="?", default="monitor", choices=["monitor", "chiudi", "apri", "reset"])
    ap.add_argument("ied", nargs="?", type=int, help="posizione dell'IED nella mappa della RTU")
    args = ap.parse_args()

    c = ClientModbus(args.host, args.porta)
    try:
        if args.azione == "monitor":
            monitor(c, args.periodo)
        else:
            if args.ied is None:
                sys.exit("indica il numero dell'IED, per esempio: chiudi 1")
            comando(c, args.azione, args.ied)
    except KeyboardInterrupt:
        pass
    finally:
        c.chiudi()


if __name__ == "__main__":
    main()

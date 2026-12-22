#!/usr/bin/env python3
"""Riconfigurazione automatica tra due sottostazioni (trasferimento del carico).

In condizioni normali il carico condiviso e' alimentato dalla sottostazione A
(interruttore A chiuso) e l'interruttore B e' aperto, di riserva.
Quando la protezione fa scattare l'interruttore A, l'automazione:
  1. vede lo scatto leggendo la RTU A attraverso la rete IP/MPLS
  2. controlla che sia sicuro chiudere B (A aperto, B raggiungibile, senza scatto)
  3. comanda la chiusura di B sulla RTU B
  4. aspetta la conferma di B chiuso e stampa i tempi di ogni passaggio

Regole di sicurezza:
  - mai chiudere B se A risulta chiuso (niente parallelo tra le due alimentazioni)
  - con una RTU irraggiungibile o uno stato sconosciuto non si fa nulla
  - un intervento per volta: si riarma solo quando l'operatore ripristina
    lo stato normale (A chiuso, B aperto)

Uso:
    python3 automazione.py --rtu-a 10.50.1.10 --rtu-b 10.51.1.10
Con gli emulatori locali:
    python3 automazione.py --rtu-a 127.0.0.1 --porta-a 5020 --rtu-b 127.0.0.1 --porta-b 5021
"""

import argparse
import time
from datetime import datetime

import mappa as M
from modbus_tcp import ClientModbus, EccezioneModbus


def ora() -> str:
    return datetime.now().strftime("%H:%M:%S.%f")[:-3]


def log(testo: str):
    print(f"{ora()}  {testo}", flush=True)


class Interruttore:
    """Un interruttore visto attraverso la sua RTU (posizione nella mappa)."""

    def __init__(self, nome: str, host: str, porta: int, pos: int):
        self.nome, self.pos = nome, pos
        self.c = ClientModbus(host, porta, timeout=1.0)

    def leggi(self):
        """Ritorna (chiuso, scatto, raggiungibile) oppure None se la RTU non risponde."""
        try:
            ir = self.c.leggi_ingressi(M.base(self.pos), M.N_IR)
            di = self.c.leggi_ingressi_discreti(M.base(self.pos), M.N_DI)
        except (OSError, ConnectionError, EccezioneModbus):
            self.c.chiudi()
            return None
        if ir[M.IR_TIPO] != M.TIPO_INTERRUTTORE:
            raise SystemExit(f"{self.nome}: la posizione {self.pos} non e' un interruttore")
        return (ir[M.IR_POSIZIONE] == M.POS_CHIUSO, di[M.DI_SCATTO],
                ir[M.IR_STATO_COMM] != M.COMM_PERSA)

    def chiudi_interruttore(self):
        self.c.scrivi_coil(M.base(self.pos) + M.CO_COMANDO, True)


def main():
    ap = argparse.ArgumentParser(description="Riconfigurazione automatica A -> B")
    ap.add_argument("--rtu-a", required=True)
    ap.add_argument("--rtu-b", required=True)
    ap.add_argument("--porta-a", type=int, default=502)
    ap.add_argument("--porta-b", type=int, default=502)
    ap.add_argument("--pos-a", type=int, default=1, help="posizione dell'interruttore nella RTU A")
    ap.add_argument("--pos-b", type=int, default=1, help="posizione dell'interruttore nella RTU B")
    ap.add_argument("--periodo", type=float, default=0.2, help="secondi tra due letture")
    ap.add_argument("--timeout-chiusura", type=float, default=5.0)
    args = ap.parse_args()

    A = Interruttore("interruttore A", args.rtu_a, args.porta_a, args.pos_a)
    B = Interruttore("interruttore B", args.rtu_b, args.porta_b, args.pos_b)
    armata = False
    ultimo_stato = None
    log("automazione avviata: in attesa dello stato normale (A chiuso, B aperto)")

    while True:
        t_lettura = time.monotonic()
        sa, sb = A.leggi(), B.leggi()
        stato = (sa, sb)
        if stato != ultimo_stato:
            if sa is None or sb is None:
                log("una RTU non risponde: nessuna azione automatica possibile")
            ultimo_stato = stato

        if sa and sb:
            a_chiuso, a_scatto, a_ok = sa
            b_chiuso, b_scatto, b_ok = sb

            if not armata and a_chiuso and not b_chiuso and a_ok and b_ok:
                armata = True
                log("stato normale: carico alimentato da A, B di riserva. Automazione ARMATA")

            elif armata and a_scatto and not a_chiuso:
                armata = False
                t0 = t_lettura
                log("SCATTO dell'interruttore A rilevato: carico senza alimentazione")
                if not b_ok or b_scatto or b_chiuso:
                    log("riconfigurazione IMPOSSIBILE: interruttore B non disponibile "
                        f"(raggiungibile={b_ok}, scatto={b_scatto}, chiuso={b_chiuso})")
                else:
                    try:
                        conferma = A.leggi()                  # ultima verifica: A deve essere aperto
                        if conferma is None or conferma[0]:
                            log("riconfigurazione ANNULLATA: stato di A cambiato o ignoto")
                            continue
                        B.chiudi_interruttore()
                        t1 = time.monotonic()
                        log(f"comando di chiusura inviato alla RTU B ({(t1 - t0) * 1000:.0f} ms dallo scatto rilevato)")
                        while time.monotonic() - t1 < args.timeout_chiusura:
                            sb2 = B.leggi()
                            if sb2 and sb2[0]:
                                t2 = time.monotonic()
                                log(f"RICONFIGURAZIONE COMPLETATA: carico alimentato da B "
                                    f"(conferma dopo {(t2 - t1) * 1000:.0f} ms, totale {(t2 - t0) * 1000:.0f} ms)")
                                break
                            time.sleep(0.05)
                        else:
                            log("riconfigurazione FALLITA: B non ha confermato la chiusura")
                    except EccezioneModbus as e:
                        log(f"riconfigurazione RIFIUTATA dalla RTU B: {e}")
                    except (OSError, ConnectionError) as e:
                        log(f"riconfigurazione FALLITA: RTU B irraggiungibile ({e})")
                log("ripristino manuale: reset e apertura di B, poi chiusura di A")

        time.sleep(max(0.0, args.periodo - (time.monotonic() - t_lettura)))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass

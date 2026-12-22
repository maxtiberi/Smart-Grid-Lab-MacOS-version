#!/usr/bin/env python3
"""Prova della riconfigurazione automatica con due RTU emulate.

RTU A: IED 1 interruttore, IED 3 sezionatore.  RTU B: IED 4 interruttore, IED 2 misure.
Uso: python3 test_automazione.py
"""

import os
import subprocess
import sys
import threading
import time

QUI = os.path.dirname(os.path.abspath(__file__))
SCADA = os.path.join(QUI, "..", "scada")
sys.path.insert(0, SCADA)

import mappa as M                       # noqa: E402
from modbus_tcp import ClientModbus     # noqa: E402

fallimenti = 0
righe = []


def verifica(cond, testo):
    global fallimenti
    print(("  ok      " if cond else "  FALLITO ") + testo, flush=True)
    if not cond:
        fallimenti += 1


def attendi(cond, timeout=8.0):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        try:
            if cond():
                return True
        except (OSError, ConnectionError):
            pass
        time.sleep(0.1)
    return False


def emulatore(porta, ied):
    return subprocess.Popen([sys.executable, os.path.join(SCADA, "rtu_emulator.py"), "--host", "127.0.0.1",
                             "--porta", str(porta), "--ied", ied, "--console"],
                            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, text=True)


def console(p, riga):
    p.stdin.write(riga + "\n")
    p.stdin.flush()


def main():
    ea, eb = emulatore(15061, "1,3"), emulatore(15062, "4,2")
    time.sleep(1.2)
    a, b = ClientModbus("127.0.0.1", 15061), ClientModbus("127.0.0.1", 15062)
    pos = lambda c: c.leggi_ingressi(M.base(1), M.N_IR)[M.IR_POSIZIONE]          # noqa: E731
    auto = None
    try:
        print("[riconfigurazione automatica A -> B]")
        verifica(b.leggi_ingressi(M.base(1), M.N_IR)[M.IR_TIPO] == M.TIPO_INTERRUTTORE,
                 "RTU B: posizione 1 = interruttore (IED 4)")
        a.scrivi_coil(M.base(1) + M.CO_COMANDO, True)
        verifica(attendi(lambda: pos(a) == M.POS_CHIUSO), "stato normale: A chiuso, B aperto")

        auto = subprocess.Popen([sys.executable, "-u", os.path.join(SCADA, "automazione.py"),
                                 "--rtu-a", "127.0.0.1", "--porta-a", "15061",
                                 "--rtu-b", "127.0.0.1", "--porta-b", "15062"],
                                stdout=subprocess.PIPE, text=True)
        threading.Thread(target=lambda: [righe.append(r.strip()) for r in auto.stdout], daemon=True).start()
        verifica(attendi(lambda: any("ARMATA" in r for r in righe), 5), "automazione armata")
        time.sleep(1.0)
        verifica(pos(b) == M.POS_APERTO, "senza guasti B resta aperto")

        console(ea, "corrente 1 950")
        verifica(attendi(lambda: pos(b) == M.POS_CHIUSO, 6), "scatto di A: l'automazione chiude B")
        verifica(pos(a) == M.POS_APERTO, "A resta aperto: mai le due alimentazioni in parallelo")
        verifica(attendi(lambda: any("RICONFIGURAZIONE COMPLETATA" in r for r in righe), 3),
                 "tempi della riconfigurazione stampati")

        # ripristino manuale e nuovo guasto con B irraggiungibile
        console(ea, "corrente 1 auto")
        a.scrivi_coil(M.base(1) + M.CO_RESET, True)
        b.scrivi_coil(M.base(1) + M.CO_COMANDO, False)
        verifica(attendi(lambda: pos(b) == M.POS_APERTO), "ripristino: B riaperto")
        verifica(attendi(lambda: not a.leggi_ingressi_discreti(M.base(1), 3)[M.DI_SCATTO]), "ripristino: scatto di A resettato")
        a.scrivi_coil(M.base(1) + M.CO_COMANDO, True)
        verifica(attendi(lambda: pos(a) == M.POS_CHIUSO), "ripristino: A richiuso")
        verifica(attendi(lambda: sum("ARMATA" in r for r in righe) >= 2, 5), "automazione di nuovo armata")

        console(eb, "scollega 4")
        verifica(attendi(lambda: b.leggi_ingressi(M.base(1), M.N_IR)[M.IR_STATO_COMM] == M.COMM_PERSA, 8),
                 "IED 4 irraggiungibile")
        console(ea, "corrente 1 950")
        verifica(attendi(lambda: any("IMPOSSIBILE" in r for r in righe), 6),
                 "con B non disponibile l'automazione non agisce e lo segnala")
        verifica(pos(b) == M.POS_APERTO, "B resta aperto")
        print("\n  log dell'automazione:")
        for r in righe:
            print("   ", r)
    finally:
        for p in (auto, ea, eb):
            if p:
                p.terminate()
        a.chiudi()
        b.chiudi()

    print(f"\n{'TUTTO OK' if not fallimenti else f'FALLIMENTI: {fallimenti}'}")
    sys.exit(1 if fallimenti else 0)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Prova del display e-ink senza hardware.

Un finto arduino-router su socket Unix fa la parte dello sketch
rtu_unoq_display: riceve epd_blocco/epd_mostra in MessagePack-RPC e ricompone
il frame. Si controlla che:
  - il frame ricomposto sia identico alla pagina disegnata
  - dopo il primo invio passino solo i blocchi cambiati, con refresh parziale
  - un allarme riporti sulla pagina di stato, con refresh completo
  - con rtu.py fermo compaia l'avviso "DATI FERMI"
  - nessun messaggio superi i 256 byte del Bridge

Uso: python3 test_display.py   (richiede python3-pil)
"""

import os
import socket
import sys
import tempfile
import threading

QUI = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(QUI, "..", "scada"))

import display_eink as D                                           # noqa: E402
from bridge_router import BridgeRouter, impacchetta, spacchetta   # noqa: E402

fallimenti = 0


def verifica(cond, testo):
    global fallimenti
    print(("  ok      " if cond else "  FALLITO ") + testo, flush=True)
    if not cond:
        fallimenti += 1


class SketchFinto(threading.Thread):
    def __init__(self, percorso):
        super().__init__(daemon=True)
        self.srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.srv.bind(percorso)
        self.srv.listen(1)
        self.frame = bytearray(D.BYTE_FRAME)
        self.mostrati = []            # (completo, copia del frame)
        self.blocchi = 0
        self.max_messaggio = 0

    def run(self):
        c, _ = self.srv.accept()
        buf = b""
        while True:
            dati = c.recv(4096)
            if not dati:
                return
            buf += dati
            while True:
                try:
                    msg, n = spacchetta(buf)
                except Exception:
                    break
                self.max_messaggio = max(self.max_messaggio, n)
                buf = buf[n:]
                _, msgid, metodo, par = msg
                if metodo == "epd_blocco":
                    off, pezzo = par
                    ok = len(pezzo) <= 128 and off + len(pezzo) <= D.BYTE_FRAME
                    if ok:
                        self.frame[off:off + len(pezzo)] = pezzo
                        self.blocchi += 1
                    c.sendall(impacchetta([1, msgid, None, ok]))
                elif metodo == "epd_mostra":
                    self.mostrati.append((par[0], bytes(self.frame)))
                    c.sendall(impacchetta([1, msgid, None, True]))
                else:
                    c.sendall(impacchetta([1, msgid, "metodo sconosciuto", None]))


def stato(chiuso=True, scatto=False, comm3="OK", corrente=400):
    return {"ied": [
        {"id": 1, "posizione": 1, "tipo": "interruttore", "comunicazione": "OK",
         "chiuso": chiuso, "scatto": scatto, "misura_a": corrente, "misura_b": 0},
        {"id": 3, "posizione": 2, "tipo": "sezionatore", "comunicazione": comm3,
         "chiuso": True, "scatto": False, "misura_a": 0, "misura_b": 0}],
        "cicli": 10, "comandi_rifiutati": 0, "scada": True}


def main():
    print("MessagePack")
    for v in [0, 127, 128, 300, 70000, -5, -1000, "epd", b"\x00" * 200, [1, [2, "x"]], True, None, 1.5]:
        verifica(spacchetta(impacchetta(v))[0] == v, f"andata e ritorno di {str(v)[:20]}")

    cartella = tempfile.mkdtemp()
    percorso = os.path.join(cartella, "router.sock")
    sketch = SketchFinto(percorso)
    sketch.start()

    t = [0.0]
    cfg = {"nome": "RTU A", "rete": "pe1 · 10.50.1.10",
           "display": {"pagine": ["stato", "schema"], "periodo_pagina_s": 60,
                       "intervallo_minimo_s": 3, "parziali_prima_del_completo": 30}}
    uscita = D.DisplayBridge(BridgeRouter(percorso))
    pilota = D.Pilota(cfg, uscita, orologio=lambda: t[0])

    print("Primo invio")
    pagina, tipo, n = pilota.passo(stato(), 0.5)
    verifica(pagina == "stato" and tipo == "completo", f"pagina stato, refresh completo ({tipo})")
    verifica(n == (D.BYTE_FRAME + 127) // 128, f"inviato tutto il frame in {n} blocchi")
    verifica(sketch.mostrati[-1][1] == D.in_byte(D.pagina_stato(cfg, stato(), 0.5)),
             "frame ricomposto dallo sketch identico alla pagina")
    verifica(sketch.max_messaggio <= 256, f"messaggio piu' lungo {sketch.max_messaggio} byte (limite 256)")

    print("Cambia una misura")
    t[0] += 1
    verifica(pilota.passo(stato(corrente=512), 0.5)[1] is None, "entro l'intervallo minimo: aspetta")
    t[0] += 3
    pagina, tipo, n = pilota.passo(stato(corrente=512), 0.5)
    verifica(tipo == "parziale" and 0 < n < 30, f"refresh parziale con {n} blocchi")

    print("Nessun cambiamento")
    t[0] += 5
    verifica(pilota.passo(stato(corrente=512), 0.5)[1] is None, "stessa pagina: il display non si aggiorna")

    print("Rotazione delle pagine")
    t[0] += 61
    pagina, tipo, _ = pilota.passo(stato(corrente=512), 0.5)
    verifica(pagina == "schema" and tipo == "completo", f"dopo 60 s pagina {pagina}, refresh {tipo}")

    print("Allarme")
    t[0] += 5
    pagina, tipo, _ = pilota.passo(stato(chiuso=False, scatto=True, corrente=950), 0.5)
    verifica(pagina == "stato" and tipo == "completo", f"scatto: torna su {pagina}, refresh {tipo}")
    t[0] += 61
    pagina, _, _ = pilota.passo(stato(chiuso=False, scatto=True, corrente=0), 0.5)
    verifica(pagina == "stato", "finche' dura l'allarme resta sulla pagina di stato")

    print("rtu.py fermo")
    t[0] += 5
    img = D.pagina_stato(cfg, stato(), 30.0)
    # l'avviso e' una fascia nera in basso
    nero_in_basso = sum(1 for x in range(0, 400, 10) if img.getpixel((x, 298)) == 0)
    verifica(nero_in_basso > 30, "dati vecchi di 30 s: fascia DATI FERMI")
    verifica(D.in_allarme(None), "nessun file di stato conta come allarme")

    print("Pagine con IED persi e immagine mancante")
    D.pagina_stato(cfg, stato(comm3="PERSA"), 0.5)
    D.pagina_schema(cfg, stato(comm3="PERSA"), 0.5)
    D.pagina_immagine({"display": {"immagine": "/non/esiste.png"}}, stato(), 0.5)
    verifica(True, "disegnate senza errori")

    print(f"\n{'TUTTO OK' if not fallimenti else f'{fallimenti} FALLITI'}")
    sys.exit(1 if fallimenti else 0)


if __name__ == "__main__":
    main()

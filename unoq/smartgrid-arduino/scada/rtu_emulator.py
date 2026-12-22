#!/usr/bin/env python3
"""Emulatore della RTU e dei suoi tre IED, solo libreria standard.

Espone la stessa mappa Modbus TCP della RTU su ESP32, con lo stesso
comportamento: comunicazione ok/degradata/persa, scatto per sovracorrente,
sezionatore lento, interblocco sezionatore-interruttore.

Serve per provare lo SCADA senza hardware, e per far girare la RTU
come container dentro Containerlab o su GitHub Codespaces.

Uso:
    python3 rtu_emulator.py [--host 0.0.0.0] [--porta 5020] [--console]

Con --console (o da terminale interattivo) accetta comandi per i test:
    guasto N           preme il pulsante "guasto" dell'IED N
    corrente N VAL     forza la misura A dell'IED N (0-1023); 'corrente N auto' la libera
    scollega N         l'IED N smette di rispondere sul bus
    ricollega N        l'IED N torna a rispondere
    stato              stampa lo stato dei tre IED
"""

import argparse
import asyncio
import json
import os
import random
import sys
import time

import mappa as M
from logica_rtu import LogicaRtu
from modbus_tcp import elabora, lunghezza_frame, MAX_ADU

PERIODO_POLL_S = 0.5
TIMEOUT_S = 5.0
SOGLIA_SOVRACORRENTE = 900
TEMPO_CORSA_S = 1.5


def adesso() -> float:
    return time.monotonic()


class IedSimulato:
    """Fa le veci di ied_nano.ino."""

    def __init__(self, id_modbus: int, tipo: int):
        self.id, self.tipo = id_modbus, tipo
        self.raggiungibile = True
        self.comando = False
        self.scatto = False
        self.posizione = M.POS_APERTO
        self.obiettivo = False
        self.inizio_corsa = 0.0
        self.hb_contati = 0
        self.corrente_forzata = None
        self.pulsante = False
        self.misura_a = 0
        self.misura_b = 0

    def passo(self):
        ora = adesso()
        # Misure simulate
        if self.corrente_forzata is not None:
            self.misura_a = self.corrente_forzata
        elif self.tipo == M.TIPO_INTERRUTTORE:
            self.misura_a = random.randint(380, 420) if self.posizione == M.POS_CHIUSO else 0
        elif self.tipo == M.TIPO_MISURE:
            self.misura_a = random.randint(450, 550)
        else:
            self.misura_a = 0
        self.misura_b = random.randint(690, 710) if self.tipo == M.TIPO_MISURE else 0

        # Protezione locale
        sovracorrente = self.misura_a > SOGLIA_SOVRACORRENTE
        if self.tipo == M.TIPO_INTERRUTTORE:
            if (sovracorrente and self.posizione == M.POS_CHIUSO) or self.pulsante:
                self.scatto = True
            if self.scatto:
                self.comando = False
        elif self.tipo == M.TIPO_MISURE and (sovracorrente or self.pulsante):
            self.scatto = True
        self.pulsante = False

        # Attuazione
        if self.tipo == M.TIPO_INTERRUTTORE:
            self.posizione = M.POS_CHIUSO if self.comando else M.POS_APERTO
        elif self.tipo == M.TIPO_SEZIONATORE:
            fermo_altrove = (self.posizione != M.POS_MOVIMENTO and
                             (self.posizione == M.POS_CHIUSO) != self.comando)
            if self.comando != self.obiettivo or fermo_altrove:
                self.obiettivo = self.comando
                self.posizione = M.POS_MOVIMENTO
                self.inizio_corsa = ora
            if self.posizione == M.POS_MOVIMENTO and ora - self.inizio_corsa >= TEMPO_CORSA_S:
                self.posizione = M.POS_CHIUSO if self.obiettivo else M.POS_APERTO


TIPI_PREDEFINITI = {1: M.TIPO_INTERRUTTORE, 2: M.TIPO_MISURE, 3: M.TIPO_SEZIONATORE,
                    4: M.TIPO_INTERRUTTORE}


class RtuEmulata(LogicaRtu):
    """LogicaRtu (la stessa di rtu.py) con un campo simulato al posto del bus RS-485."""

    def __init__(self, ied_ids=(1, 2, 3)):
        super().__init__(list(ied_ids), timeout_s=TIMEOUT_S)
        self.campo = [IedSimulato(i, TIPI_PREDEFINITI.get(i, M.TIPO_INTERRUTTORE)) for i in ied_ids]

    def ciclo(self):
        for i, fisico in enumerate(self.campo):
            s = self.ied[i]
            if not fisico.raggiungibile:
                fisico.passo()
                self.registra_fallimento(i)
                continue
            if s.reset_pendente:
                fisico.scatto = False
                s.reset_pendente = False
            if s.comando_pendente:
                fisico.comando = s.comando_chiudi
                s.comando_pendente = False
            fisico.hb_contati = (fisico.hb_contati + 1) & 0xFFFF
            fisico.passo()
            self.aggiorna_da_ied(i, [fisico.misura_a, fisico.misura_b, fisico.hb_contati, fisico.tipo,
                                     fisico.posizione],
                                 [fisico.posizione == M.POS_CHIUSO, fisico.scatto, True])
        self.fine_ciclo()

    # ----- console di test -----
    def esegui_console(self, riga: str) -> str:
        parti = riga.split()
        if not parti:
            return ""
        try:
            cmd = parti[0]
            if cmd == "stato":
                righe = []
                for i, s in enumerate(self.ied):
                    righe.append(f"IED {s.id} {M.NOMI_TIPO[s.tipo]:12} pos={M.NOMI_POSIZIONE[s.posizione]:12} "
                                 f"scatto={int(s.scatto)} A={s.misura_a:4} comm={M.NOMI_COMM[self.stato_comunicazione(i)]}")
                return "\n".join(righe)
            n = int(parti[1])
            fisico = next(f for f in self.campo if f.id == n)
            if cmd == "guasto":
                fisico.pulsante = True
                return f"IED {n}: pulsante guasto premuto"
            if cmd == "corrente":
                fisico.corrente_forzata = None if parti[2] == "auto" else int(parti[2])
                return f"IED {n}: corrente {parti[2]}"
            if cmd == "scollega":
                fisico.raggiungibile = False
                return f"IED {n}: scollegato dal bus"
            if cmd == "ricollega":
                fisico.raggiungibile = True
                return f"IED {n}: ricollegato"
        except (IndexError, ValueError, StopIteration):
            pass
        return "comandi: guasto N | corrente N VAL|auto | scollega N | ricollega N | stato"


async def servi_client(rtu: RtuEmulata, reader, writer):
    peer = writer.get_extra_info("peername")
    print(f"SCADA collegato da {peer}", flush=True)
    buf = b""
    try:
        while True:
            dati = await reader.read(MAX_ADU)
            if not dati:
                break
            buf += dati
            while True:
                n = lunghezza_frame(buf)
                if n and (n < 8 or n > MAX_ADU):
                    raise ConnectionError("frame non valido")
                if not n or len(buf) < n:
                    break
                frame, buf = buf[:n], buf[n:]
                risposta = elabora(frame, rtu)
                if risposta:
                    writer.write(risposta)
                    await writer.drain()
    except (ConnectionError, asyncio.IncompleteReadError) as e:
        print(f"SCADA {peer}: {e}", flush=True)
    finally:
        writer.close()
        print(f"SCADA {peer} scollegato", flush=True)


async def ciclo_campo(rtu: RtuEmulata, file_stato=None):
    while True:
        rtu.ciclo()
        if file_stato:                      # stesso file di rtu.py: per provare display_eink.py
            r = rtu.riepilogo()
            r["scada"] = False
            tmp = file_stato + ".tmp"
            with open(tmp, "w") as f:
                json.dump(r, f)
            os.replace(tmp, file_stato)
        await asyncio.sleep(PERIODO_POLL_S)


async def console(rtu: RtuEmulata):
    loop = asyncio.get_running_loop()
    while True:
        riga = await loop.run_in_executor(None, sys.stdin.readline)
        if not riga:
            return
        uscita = rtu.esegui_console(riga.strip())
        if uscita:
            print(uscita, flush=True)


async def main():
    ap = argparse.ArgumentParser(description="Emulatore RTU Modbus TCP")
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--porta", type=int, default=5020)
    ap.add_argument("--console", action="store_true", help="accetta comandi di test da stdin")
    ap.add_argument("--ied", default="1,2,3", help="indirizzi degli IED simulati, in ordine di posizione")
    ap.add_argument("--file-stato", help="scrive lo stato come rtu.py (per display_eink.py)")
    args = ap.parse_args()

    rtu = RtuEmulata([int(x) for x in args.ied.split(',')])
    server = await asyncio.start_server(lambda r, w: servi_client(rtu, r, w), args.host, args.porta)
    print(f"RTU emulata in ascolto su {args.host}:{args.porta}", flush=True)
    compiti = [ciclo_campo(rtu, args.file_stato), server.serve_forever()]
    if args.console or sys.stdin.isatty():
        compiti.append(console(rtu))
    await asyncio.gather(*compiti)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass

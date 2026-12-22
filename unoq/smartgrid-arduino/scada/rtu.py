#!/usr/bin/env python3
"""RTU software per il bus reale: gira sulla UNO Q (o su qualsiasi Linux), solo libreria standard.

  - lato campo  : master Modbus RTU sul bus RS-485 verso gli IED (thread dedicato)
  - lato SCADA  : server Modbus TCP, stessa mappa di rtu_emulator.py e del firmware ESP32
  - stato       : log dei cambi di stato e file JSON per il ponte dei LED e il display e-ink

Uso:
    python3 rtu.py --config rtu-a.json

Esempio di configurazione (rtu-a.json):
    {"indirizzo": "0.0.0.0", "porta": 502,
     "seriale": "/dev/ttyUSB0", "baud": 19200,
     "ied": [1, 3], "periodo_s": 0.5, "timeout_risposta_s": 0.3,
     "file_stato": "/run/rtu/stato.json"}

"ied" e' l'elenco degli indirizzi Modbus sul bus: l'ordine decide la posizione
nella mappa (il primo da 100, il secondo da 200, ...).
"""

import argparse
import asyncio
import json
import os
import threading
import time

import mappa as M
from logica_rtu import LogicaRtu
from modbus_rtu import ErroreRtu, MasterRtu, TrasportoRiconnettente
from modbus_tcp import MAX_ADU, elabora, lunghezza_frame

TIMEOUT_SCADA_S = 5.0
FILE_STATO_MAX_S = 2.0


class Rtu:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.logica = LogicaRtu(cfg["ied"])
        self.lucchetto = threading.Lock()
        self.master = MasterRtu(TrasportoRiconnettente(cfg["seriale"], cfg.get("baud", 19200)),
                                cfg.get("timeout_risposta_s", 0.3))
        self.periodo = cfg.get("periodo_s", 0.5)
        self.ultimo_scada = None
        self.stato_prec = None
        self.file_prec, self.file_scritto = None, -1e9

    # ----- lato campo -----
    def interroga(self, i: int, heartbeat: int):
        L, m = self.logica, self.master
        with self.lucchetto:
            s = L.ied[i]
            slave, reset, cmd, valore = s.id, s.reset_pendente, s.comando_pendente, s.comando_chiudi
        try:
            if reset:
                m.scrivi_coil(slave, M.CO_RESET, True)
                with self.lucchetto:
                    s.reset_pendente = False
            if cmd:
                m.scrivi_coil(slave, M.CO_COMANDO, valore)
                with self.lucchetto:
                    if s.comando_chiudi == valore:
                        s.comando_pendente = False
            m.scrivi_registro(slave, 0, heartbeat)          # heartbeat: holding 0 dell'IED
            ir = m.leggi_ingressi(slave, 0, 5)
            di = m.leggi_ingressi_discreti(slave, 0, 3)
            with self.lucchetto:
                L.aggiorna_da_ied(i, ir, di)
        except ErroreRtu:
            with self.lucchetto:
                L.registra_fallimento(i)

    def ciclo_campo(self):
        heartbeat = 0
        while True:
            t0 = time.monotonic()
            heartbeat = (heartbeat + 1) & 0xFFFF
            for i in range(self.logica.n_ied):
                self.interroga(i, heartbeat)
            with self.lucchetto:
                self.logica.fine_ciclo()
            self.pubblica_stato()
            time.sleep(max(0.0, self.periodo - (time.monotonic() - t0)))

    # ----- stato per LED e log -----
    def pubblica_stato(self):
        with self.lucchetto:
            r = self.logica.riepilogo()
        r["scada"] = (self.ultimo_scada is not None
                      and time.monotonic() - self.ultimo_scada < TIMEOUT_SCADA_S)
        firma = [(x["id"], x["comunicazione"]) for x in r["ied"]] + [r["scada"]]
        if firma != self.stato_prec:
            ora = time.strftime("%H:%M:%S")
            for x in r["ied"]:
                print(f"{ora} IED {x['id']} ({x['tipo']}): comunicazione {x['comunicazione']}", flush=True)
            print(f"{ora} SCADA: {'collegato' if r['scada'] else 'silente'}", flush=True)
            self.stato_prec = firma
        # il file serve ai LED e al display e-ink: si riscrive quando cambia qualcosa
        # (stati, misure) e comunque ogni FILE_STATO_MAX_S, cosi' chi lo legge capisce
        # dalla data del file se rtu.py e' ancora vivo
        percorso = self.cfg.get("file_stato")
        contenuto = {k: v for k, v in r.items() if k != "cicli"}
        adesso = time.monotonic()
        if percorso and (contenuto != self.file_prec or adesso - self.file_scritto >= FILE_STATO_MAX_S):
            tmp = percorso + ".tmp"
            os.makedirs(os.path.dirname(percorso) or ".", exist_ok=True)
            with open(tmp, "w") as f:
                json.dump(r, f)
            os.replace(tmp, percorso)
            self.file_prec, self.file_scritto = contenuto, adesso

    # ----- lato SCADA -----
    async def servi(self, reader, writer):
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
                    with self.lucchetto:
                        risposta = elabora(frame, self.logica)
                    if risposta:
                        self.ultimo_scada = time.monotonic()
                        writer.write(risposta)
                        await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()

    async def avvia(self):
        threading.Thread(target=self.ciclo_campo, daemon=True).start()
        server = await asyncio.start_server(self.servi, self.cfg.get("indirizzo", "0.0.0.0"),
                                            self.cfg.get("porta", 502))
        print(f"RTU in ascolto su {self.cfg.get('indirizzo', '0.0.0.0')}:{self.cfg.get('porta', 502)}, "
              f"IED {self.cfg['ied']} su {self.cfg['seriale']}", flush=True)
        await server.serve_forever()


def main():
    ap = argparse.ArgumentParser(description="RTU software Modbus RTU -> Modbus TCP")
    ap.add_argument("--config", required=True)
    cfg = json.load(open(ap.parse_args().config))
    try:
        asyncio.run(Rtu(cfg).avvia())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

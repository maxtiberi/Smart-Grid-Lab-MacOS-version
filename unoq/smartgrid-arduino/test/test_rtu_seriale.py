#!/usr/bin/env python3
"""Prova di rtu.py su un bus seriale simulato, senza hardware.

Uno pseudo-terminale fa da bus RS-485: da un lato rtu.py (master Modbus RTU),
dall'altro un simulatore di IED che risponde come gli slave veri (CRC compreso).
Poi pymodbus e il client SCADA del progetto interrogano rtu.py in Modbus TCP.

Uso: python3 test_rtu_seriale.py   (richiede: pip install -r ../requirements.txt)
"""

import json
import os
import select
import struct
import subprocess
import sys
import tempfile
import threading
import time

QUI = os.path.dirname(os.path.abspath(__file__))
SCADA = os.path.join(QUI, "..", "scada")
sys.path.insert(0, SCADA)

import mappa as M                                       # noqa: E402
from modbus_rtu import con_crc, crc_ok                  # noqa: E402
from modbus_tcp import ClientModbus, EccezioneModbus    # noqa: E402
from rtu_emulator import IedSimulato                    # noqa: E402
from pymodbus.client import ModbusTcpClient              # noqa: E402

fallimenti = 0


def verifica(cond, testo):
    global fallimenti
    print(("  ok      " if cond else "  FALLITO ") + testo, flush=True)
    if not cond:
        fallimenti += 1


class BusSimulato(threading.Thread):
    """Lato IED del bus: risponde alle richieste Modbus RTU come ied_nano.ino."""

    def __init__(self, fd, ied):
        super().__init__(daemon=True)
        self.fd, self.ied = fd, {x.id: x for x in ied}
        self.richieste = 0

    def rispondi(self, frame):
        if not crc_ok(frame):
            return
        slave, fc = frame[0], frame[1]
        x = self.ied.get(slave)
        if x is None or not x.raggiungibile:
            return                                   # nessuno risponde: timeout per la RTU
        self.richieste += 1
        d = frame[2:-2]
        ind, val = struct.unpack(">HH", d[:4])
        if fc == 0x06 and ind == 0:                  # heartbeat
            if val != getattr(x, "ultimo_hb", None):
                x.ultimo_hb = val
                x.hb_contati = (x.hb_contati + 1) & 0xFFFF
            pdu = bytes([fc]) + d[:4]
        elif fc == 0x05:
            if ind == 0:
                x.comando = val == 0xFF00
            elif ind == 1 and val == 0xFF00:
                x.scatto = False
            pdu = bytes([fc]) + d[:4]
        elif fc == 0x04:
            x.passo()
            regs = [x.misura_a, x.misura_b, x.hb_contati, x.tipo, x.posizione][ind:ind + val]
            pdu = bytes([fc, 2 * len(regs)]) + struct.pack(f">{len(regs)}H", *regs)
        elif fc == 0x02:
            bits = [x.posizione == M.POS_CHIUSO, x.scatto, True][ind:ind + val]
            pdu = bytes([fc, 1, sum(1 << k for k, b in enumerate(bits) if b)])
        else:
            pdu = bytes([fc | 0x80, 1])
        os.write(self.fd, con_crc(bytes([slave]) + pdu))

    def run(self):
        buf = b""
        while True:
            pronti, _, _ = select.select([self.fd], [], [], 0.004)
            if pronti:
                buf += os.read(self.fd, 256)
            elif buf:                                # silenzio: fine della richiesta
                self.rispondi(buf)
                buf = b""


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


def main():
    master_fd, slave_fd = os.openpty()
    porta_seriale = os.ttyname(slave_fd)
    ied = [IedSimulato(1, M.TIPO_INTERRUTTORE), IedSimulato(3, M.TIPO_SEZIONATORE)]
    bus = BusSimulato(master_fd, ied)
    bus.start()

    cartella = tempfile.mkdtemp()
    stato = os.path.join(cartella, "stato.json")
    cfg = {"indirizzo": "127.0.0.1", "porta": 15040, "seriale": porta_seriale, "baud": 19200,
           "ied": [1, 3], "periodo_s": 0.3, "timeout_risposta_s": 0.2, "file_stato": stato}
    percorso_cfg = os.path.join(cartella, "rtu.json")
    json.dump(cfg, open(percorso_cfg, "w"))
    rtu = subprocess.Popen([sys.executable, os.path.join(SCADA, "rtu.py"), "--config", percorso_cfg],
                           stdout=subprocess.DEVNULL)
    try:
        print("[rtu.py su bus seriale simulato: RTU A con IED 1 e IED 3]")
        c = ClientModbus("127.0.0.1", 15040)
        ir = lambda pos: c.leggi_ingressi(M.base(pos), M.N_IR)            # noqa: E731

        verifica(attendi(lambda: c.leggi_ingressi(0, 4)[M.RTU_IR_N_IED] == 2), "la RTU espone 2 IED")
        verifica(attendi(lambda: all(ir(p)[M.IR_STATO_COMM] == M.COMM_OK for p in (1, 2))),
                 "entrambi gli IED in comunicazione OK sul bus")
        verifica(ir(1)[M.IR_TIPO] == M.TIPO_INTERRUTTORE and ir(2)[M.IR_TIPO] == M.TIPO_SEZIONATORE,
                 "posizione 1 = interruttore (ID 1), posizione 2 = sezionatore (ID 3)")
        verifica(attendi(lambda: ir(1)[M.IR_HB_CONTATI] > 2), "gli IED vedono l'heartbeat")
        verifica(bus.richieste > 0, "traffico Modbus RTU con CRC valido sul bus")

        p = ModbusTcpClient("127.0.0.1", port=15040)
        p.connect()
        r = p.write_coil(M.base(1) + M.CO_COMANDO, True, device_id=1)
        verifica(not r.isError(), "pymodbus: comando di chiusura accettato")
        verifica(attendi(lambda: ir(1)[M.IR_POSIZIONE] == M.POS_CHIUSO), "il comando arriva sul bus e l'interruttore chiude")
        r = p.write_coil(M.base(2) + M.CO_COMANDO, True, device_id=1)
        verifica(r.isError() and r.exception_code == 4, "interblocco: sezionatore rifiutato con interruttore chiuso")
        p.close()

        c.scrivi_coil(M.base(1) + M.CO_COMANDO, False)
        verifica(attendi(lambda: ir(1)[M.IR_POSIZIONE] == M.POS_APERTO), "apertura interruttore")
        c.scrivi_coil(M.base(2) + M.CO_COMANDO, True)
        verifica(attendi(lambda: ir(2)[M.IR_POSIZIONE] == M.POS_CHIUSO, 5), "sezionatore chiuso dopo la manovra")

        ied[0].corrente_forzata = 950
        c.scrivi_coil(M.base(1) + M.CO_COMANDO, True)
        verifica(attendi(lambda: c.leggi_ingressi_discreti(M.base(1), 3)[M.DI_SCATTO]), "sovracorrente: scatto letto dal bus")
        ied[0].corrente_forzata = None
        c.scrivi_coil(M.base(1) + M.CO_RESET, True)
        verifica(attendi(lambda: not c.leggi_ingressi_discreti(M.base(1), 3)[M.DI_SCATTO]), "reset inoltrato sul bus")

        ied[1].raggiungibile = False
        verifica(attendi(lambda: ir(2)[M.IR_STATO_COMM] == M.COMM_DEGRADATA, 3), "IED 3 muto: DEGRADATA")
        verifica(attendi(lambda: ir(2)[M.IR_STATO_COMM] == M.COMM_PERSA, 8), "dopo 5 s: PERSA")
        verifica(attendi(lambda: json.load(open(stato))["ied"][1]["comunicazione"] == "PERSA", 2),
                 "file di stato per i LED aggiornato")
        verifica(ir(1)[M.IR_STATO_COMM] == M.COMM_OK, "l'altro IED resta OK")
        ied[1].raggiungibile = True
        verifica(attendi(lambda: ir(2)[M.IR_STATO_COMM] == M.COMM_OK, 3), "ricollegato: OK")
        c.chiudi()
    finally:
        rtu.terminate()

    print(f"\n{'TUTTO OK' if not fallimenti else f'FALLIMENTI: {fallimenti}'}")
    sys.exit(1 if fallimenti else 0)


if __name__ == "__main__":
    main()

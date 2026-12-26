#!/usr/bin/env python3
"""Prove di interoperabilita' e di scenario sul PC.

1. pymodbus (client indipendente) contro il codice C++ della RTU compilato sul PC
2. pymodbus contro l'emulatore Python
3. scenari completi (manovre, interblocco, scatto, perdita di comunicazione)
   con il client SCADA del progetto contro l'emulatore

Uso: python3 test_interop.py   (richiede: pip install -r ../requirements.txt; g++)
"""

import os
import subprocess
import sys
import time

QUI = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(QUI, "..", "scada"))

import mappa as M                                    # noqa: E402
from modbus_tcp import ClientModbus, EccezioneModbus  # noqa: E402
from pymodbus.client import ModbusTcpClient           # noqa: E402

fallimenti = 0


def verifica(cond, testo):
    global fallimenti
    print(("  ok      " if cond else "  FALLITO ") + testo)
    if not cond:
        fallimenti += 1


def prova_pymodbus(porta, nome):
    print(f"\n[pymodbus contro {nome}]")
    c = ModbusTcpClient("127.0.0.1", port=porta)
    verifica(c.connect(), "connessione")
    r = c.read_input_registers(0, count=4, device_id=1)
    verifica(not r.isError() and r.registers[M.RTU_IR_N_IED] == 3, "FC04 registri della RTU")
    r = c.read_input_registers(M.base(1), count=M.N_IR, device_id=1)
    verifica(not r.isError() and r.registers[M.IR_TIPO] == M.TIPO_INTERRUTTORE, "FC04 blocco IED 1")
    r = c.read_input_registers(M.base(2), count=M.N_IR, device_id=1)
    verifica(not r.isError() and r.registers[M.IR_TIPO] == M.TIPO_MISURE, "FC04 blocco IED 2")
    r = c.read_discrete_inputs(M.base(1), count=M.N_DI, device_id=1)
    verifica(not r.isError() and r.bits[M.DI_COMM_OK], "FC02 ingressi discreti IED 1")
    r = c.read_coils(M.base(1), count=M.N_CO, device_id=1)
    verifica(not r.isError(), "FC01 coil IED 1")
    r = c.write_coil(M.base(1) + M.CO_COMANDO, True, device_id=1)
    verifica(not r.isError(), "FC05 comando chiusura IED 1")
    r = c.write_coils(M.base(1) + M.CO_COMANDO, [False], device_id=1)
    verifica(not r.isError(), "FC15 comando apertura IED 1")
    r = c.read_input_registers(150, count=1, device_id=1)
    verifica(r.isError() and r.exception_code == 2, "indirizzo inesistente -> eccezione 02")
    r = c.read_holding_registers(0, count=1, device_id=1)
    verifica(r.isError() and r.exception_code == 2, "holding non esposti -> eccezione 02")
    r = c.write_registers(0, [1, 2], device_id=1)
    verifica(r.isError() and r.exception_code == 2, "FC16 su holding -> eccezione 02")
    c.close()


def attendi(cond, timeout=8.0):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if cond():
            return True
        time.sleep(0.1)
    return False


def scenari(porta, emu):
    print("\n[scenari sull'emulatore con il client SCADA del progetto]")

    def console(riga):
        emu.stdin.write(riga + "\n")
        emu.stdin.flush()

    c = ClientModbus("127.0.0.1", porta)
    ir = lambda pos: c.leggi_ingressi(M.base(pos), M.N_IR)            # noqa: E731
    di = lambda pos: c.leggi_ingressi_discreti(M.base(pos), M.N_DI)  # noqa: E731

    def rifiutato(pos, valore, coil=M.CO_COMANDO):
        try:
            c.scrivi_coil(M.base(pos) + coil, valore)
            return False
        except EccezioneModbus as e:
            return e.codice == M.ECC_GUASTO_DISPOSITIVO

    verifica(attendi(lambda: all(ir(p)[M.IR_STATO_COMM] == M.COMM_OK for p in (1, 2, 3))),
             "all'avvio tutti e tre gli IED in comunicazione OK")

    c.scrivi_coil(M.base(1) + M.CO_COMANDO, True)
    verifica(attendi(lambda: ir(1)[M.IR_POSIZIONE] == M.POS_CHIUSO), "chiusura interruttore")
    verifica(attendi(lambda: ir(1)[M.IR_MISURA_A] > 0, 2), "con l'interruttore chiuso scorre corrente")

    verifica(rifiutato(3, True), "interblocco: sezionatore bloccato con interruttore chiuso")
    verifica(c.leggi_ingressi(0, 4)[M.RTU_IR_CMD_RIFIUTATI] == 1, "contatore comandi rifiutati = 1")

    c.scrivi_coil(M.base(1) + M.CO_COMANDO, False)
    verifica(attendi(lambda: ir(1)[M.IR_POSIZIONE] == M.POS_APERTO), "apertura interruttore")
    c.scrivi_coil(M.base(3) + M.CO_COMANDO, True)
    verifica(attendi(lambda: ir(3)[M.IR_POSIZIONE] == M.POS_MOVIMENTO, 3), "sezionatore in movimento")
    verifica(attendi(lambda: ir(3)[M.IR_POSIZIONE] == M.POS_CHIUSO, 4), "sezionatore chiuso dopo la corsa")

    try:
        c.scrivi_coil(M.base(2) + M.CO_COMANDO, True)
        verifica(False, "IED di misura non manovrabile")
    except EccezioneModbus as e:
        verifica(e.codice == M.ECC_INDIRIZZO, "IED di misura non manovrabile -> eccezione 02")

    c.scrivi_coil(M.base(1) + M.CO_COMANDO, True)
    verifica(attendi(lambda: ir(1)[M.IR_POSIZIONE] == M.POS_CHIUSO), "richiusura interruttore")
    console("corrente 1 950")
    verifica(attendi(lambda: di(1)[M.DI_SCATTO]), "sovracorrente -> scatto")
    verifica(attendi(lambda: ir(1)[M.IR_POSIZIONE] == M.POS_APERTO), "lo scatto apre l'interruttore")
    verifica(c.leggi_coil(M.base(1) + M.CO_COMANDO, 1) == [False], "coil di comando riallineato a 0")
    verifica(rifiutato(1, True), "richiusura bloccata finche' c'e' lo scatto")
    console("corrente 1 auto")
    c.scrivi_coil(M.base(1) + M.CO_RESET, True)
    verifica(attendi(lambda: not di(1)[M.DI_SCATTO]), "reset dello scatto")
    c.scrivi_coil(M.base(1) + M.CO_COMANDO, True)
    verifica(attendi(lambda: ir(1)[M.IR_POSIZIONE] == M.POS_CHIUSO), "richiusura dopo il reset")

    console("scollega 2")
    verifica(attendi(lambda: ir(2)[M.IR_STATO_COMM] == M.COMM_DEGRADATA, 2), "IED 2 scollegato -> DEGRADATA")
    verifica(attendi(lambda: ir(2)[M.IR_STATO_COMM] == M.COMM_PERSA, 7), "dopo 5 s -> PERSA")
    verifica(not di(2)[M.DI_COMM_OK], "ingresso discreto comm ok = 0")
    console("ricollega 2")
    verifica(attendi(lambda: ir(2)[M.IR_STATO_COMM] == M.COMM_OK, 2), "ricollegato -> OK")
    verifica(ir(2)[M.IR_ERRORI] > 0, "errori di comunicazione contati")
    c.chiudi()


def main():
    binario = "/tmp/test_rtu_host"
    subprocess.run(["g++", "-std=c++17", "-Wall", "-Wextra", "-Werror",
                    "-I", os.path.join(QUI, "..", "firmware", "rtu_esp32"),
                    os.path.join(QUI, "test_rtu_host.cpp"), "-o", binario], check=True)
    unitari = subprocess.run([binario], capture_output=True, text=True)
    print("[test unitari C++]\n  " + unitari.stdout.strip())
    verifica(unitari.returncode == 0, "test unitari C++")

    srv = subprocess.Popen([binario, "--server", "15020"], stdout=subprocess.PIPE, text=True)
    srv.stdout.readline()
    emu = subprocess.Popen([sys.executable, os.path.join(QUI, "..", "scada", "rtu_emulator.py"),
                            "--host", "127.0.0.1", "--porta", "15021", "--console"],
                           stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, text=True)
    time.sleep(1.0)
    try:
        prova_pymodbus(15020, "RTU C++ (stesso codice del firmware)")
        emu.terminate(); emu.wait()
        emu = subprocess.Popen([sys.executable, os.path.join(QUI, "..", "scada", "rtu_emulator.py"),
                                "--host", "127.0.0.1", "--porta", "15021", "--console"],
                               stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, text=True)
        time.sleep(1.0)
        prova_pymodbus(15021, "emulatore Python")
        emu.terminate(); emu.wait()
        emu = subprocess.Popen([sys.executable, os.path.join(QUI, "..", "scada", "rtu_emulator.py"),
                                "--host", "127.0.0.1", "--porta", "15021", "--console"],
                               stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, text=True)
        time.sleep(1.0)
        scenari(15021, emu)
    finally:
        srv.terminate()
        emu.terminate()

    print(f"\n{'TUTTO OK' if not fallimenti else f'FALLIMENTI: {fallimenti}'}")
    sys.exit(1 if fallimenti else 0)


if __name__ == "__main__":
    main()

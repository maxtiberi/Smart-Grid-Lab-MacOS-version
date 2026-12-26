#!/usr/bin/env python3
"""Prova degli IED dal PC con un adattatore USB-RS485 (fasi 1 e 2).

Il PC fa la parte della RTU: scrive l'heartbeat, legge misure e stati,
e su richiesta manda un comando. Serve per collaudare ogni IED prima
di avere la RTU.

Requisiti: pip install -r ../requirements.txt

Uso:
    python3 prova_ied_usb.py --porta /dev/ttyUSB0 --id 1                 # monitor IED 1
    python3 prova_ied_usb.py --porta /dev/ttyUSB0 --id 1 --comando chiudi
    python3 prova_ied_usb.py --porta /dev/ttyUSB0 --id 1 --comando reset
    python3 prova_ied_usb.py --porta /dev/ttyUSB0 --scansione            # chi risponde da 1 a 10?
Su macOS la porta e' del tipo /dev/tty.usbserial-XXXX, su Windows COM3.
"""

import argparse
import time

from pymodbus.client import ModbusSerialClient

NOMI_TIPO = {1: "interruttore", 2: "misure", 3: "sezionatore"}
NOMI_POS = {0: "aperto", 1: "in movimento", 2: "chiuso"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--porta", required=True)
    ap.add_argument("--baud", type=int, default=19200)
    ap.add_argument("--id", type=int, default=1)
    ap.add_argument("--comando", choices=["chiudi", "apri", "reset"])
    ap.add_argument("--scansione", action="store_true")
    args = ap.parse_args()

    c = ModbusSerialClient(port=args.porta, baudrate=args.baud, bytesize=8,
                           parity="N", stopbits=1, timeout=0.5)
    if not c.connect():
        raise SystemExit(f"impossibile aprire {args.porta}")

    if args.scansione:
        for i in range(1, 11):
            r = c.read_input_registers(3, count=1, device_id=i)
            if not r.isError():
                print(f"ID {i}: risponde, tipo {NOMI_TIPO.get(r.registers[0], '?')}")
        c.close()
        return

    if args.comando == "reset":
        c.write_coil(1, True, device_id=args.id)
    elif args.comando:
        c.write_coil(0, args.comando == "chiudi", device_id=args.id)

    heartbeat = 0
    try:
        while True:
            heartbeat = (heartbeat + 1) & 0xFFFF
            t0 = time.monotonic()
            w = c.write_register(0, heartbeat, device_id=args.id)
            ir = c.read_input_registers(0, count=5, device_id=args.id)
            di = c.read_discrete_inputs(0, count=3, device_id=args.id)
            ms = (time.monotonic() - t0) * 1000
            if w.isError() or ir.isError() or di.isError():
                print("nessuna risposta (controlla A/B, ID, baud, alimentazione)")
            else:
                a, b, hb, tipo, pos = ir.registers
                chiuso, scatto, comm = di.bits[:3]
                print(f"IED {args.id} {NOMI_TIPO.get(tipo, '?'):12} {NOMI_POS.get(pos, '?'):12} "
                      f"A={a:4} B={b:4} scatto={'SI' if scatto else 'no'} "
                      f"heartbeat visti={hb} comm={'ok' if comm else 'no'}  ({ms:.0f} ms)")
            time.sleep(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        c.close()


if __name__ == "__main__":
    main()

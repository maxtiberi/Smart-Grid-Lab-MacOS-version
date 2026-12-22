#!/usr/bin/env python3
"""Comando dello SCADA verso il quadro simulato di una RTU (IEC 60870-5-104).

Si collega alla RTU, avvia il trasferimento dati (STARTDT) e:
    stato   -> interrogazione generale, stampa IN TENSIONE / SEZIONATO
    chiudi  -> C_SC_NA_1 IOA 2001 SCS=1: quadro IN TENSIONE (LED rossi)
    apri    -> C_SC_NA_1 IOA 2001 SCS=0: quadro SEZIONATO   (LED verdi)

Solo libreria standard: gira sul Mac, nel container SCADA o sulla UNO Q stessa.

Esempi:
    python3 comando_quadro.py 192.168.1.86 stato
    python3 comando_quadro.py 192.168.1.86 apri
    python3 comando_quadro.py 192.168.200.20 chiudi --sbo      # select-before-operate
    docker exec SCADA python3 /tmp/comando_quadro.py 192.168.200.20 apri
"""

import argparse
import socket
import struct
import sys
import time

START = 0x68
COT = {6: "attivazione", 7: "conferma", 10: "terminato", 3: "spontaneo",
       11: "ritorno da comando", 20: "interrogazione", 44: "tipo sconosciuto",
       45: "causa sconosciuta", 46: "indirizzo comune sconosciuto", 47: "IOA sconosciuto"}


def u(fn):
    return bytes([START, 4, fn, 0, 0, 0])


class Cliente:
    def __init__(self, host, porta, ca):
        self.s = socket.create_connection((host, porta), timeout=5)
        self.ca, self.ss, self.rr, self.buf = ca, 0, 0, b""

    def invia(self, asdu):
        s, r = self.ss << 1, self.rr << 1
        corpo = bytes([s & 0xFF, s >> 8, r & 0xFF, r >> 8]) + asdu
        self.s.sendall(bytes([START, len(corpo)]) + corpo)
        self.ss = (self.ss + 1) & 0x7FFF

    def asdu(self, tipo, cot, ioa, dati):
        return bytes([tipo, 1, cot, 0, self.ca & 0xFF, self.ca >> 8,
                      ioa & 0xFF, (ioa >> 8) & 0xFF, ioa >> 16]) + dati

    def ricevi(self, scadenza):
        """Restituisce il prossimo ASDU (bytes) o None allo scadere."""
        while time.time() < scadenza:
            if len(self.buf) >= 2 and len(self.buf) >= 2 + self.buf[1]:
                n = 2 + self.buf[1]
                apdu, self.buf = self.buf[:n], self.buf[n:]
                if apdu[2] & 1 == 0:                    # I-frame
                    self.rr = (((apdu[3] << 8) | apdu[2]) >> 1) + 1 & 0x7FFF
                    r = self.rr << 1
                    self.s.sendall(bytes([START, 4, 1, 0, r & 0xFF, r >> 8]))
                    return apdu[6:]
                continue
            self.s.settimeout(max(0.05, scadenza - time.time()))
            try:
                d = self.s.recv(4096)
            except socket.timeout:
                return None
            if not d:
                raise ConnectionError("la RTU ha chiuso la connessione")
            self.buf += d
        return None


def descrivi(a):
    tipo, cot, neg = a[0], a[2] & 0x3F, bool(a[2] & 0x40)
    ioa = a[6] | (a[7] << 8) | (a[8] << 16)
    c = COT.get(cot, str(cot)) + (" NEGATIVA" if neg else "")
    if tipo == 1:
        return f"stato quadro (IOA {ioa}): {'IN TENSIONE' if a[9] & 1 else 'SEZIONATO'} [{c}]"
    if tipo == 36:
        return f"misura tensione (IOA {ioa}): {struct.unpack('<f', a[9:13])[0]:.2f} kV [{c}]"
    if tipo == 45:
        return f"comando {'CHIUDI' if a[9] & 1 else 'APRI'}{' (selezione)' if a[9] & 0x80 else ''} [{c}]"
    if tipo == 100:
        return f"interrogazione generale [{c}]"
    return f"tipo {tipo} IOA {ioa} [{c}]"


def main():
    ap = argparse.ArgumentParser(description="Comando IEC 104 al quadro simulato della RTU")
    ap.add_argument("rtu", help="indirizzo della RTU")
    ap.add_argument("azione", choices=["stato", "apri", "chiudi"])
    ap.add_argument("--porta", type=int, default=2404)
    ap.add_argument("--ca", type=int, default=1, help="indirizzo comune ASDU")
    ap.add_argument("--sbo", action="store_true", help="select-before-operate")
    a = ap.parse_args()

    c = Cliente(a.rtu, a.porta, a.ca)
    c.s.sendall(u(0x07))                                   # STARTDT act
    fine = time.time() + 3
    while time.time() < fine and not c.buf[:3] == bytes([START, 4, 0x0B]):
        c.buf += c.s.recv(4096)
    c.buf = c.buf[6:]

    if a.azione == "stato":
        c.invia(c.asdu(100, 6, 0, b"\x14"))
    else:
        sco = 1 if a.azione == "chiudi" else 0
        if a.sbo:
            c.invia(c.asdu(45, 6, 2001, bytes([sco | 0x80])))
            fine = time.time() + 3
            while (r := c.ricevi(fine)) is not None:
                if r[0] == 45:
                    print("  " + descrivi(r))
                    if r[2] & 0x40:
                        sys.exit(1)
                    break
        c.invia(c.asdu(45, 6, 2001, bytes([sco])))

    esito, fine = 1, time.time() + 4
    while (r := c.ricevi(fine)) is not None:
        if r[0] == 36 and a.azione != "stato":
            continue                                       # misure periodiche: non interessano
        print("  " + descrivi(r))
        if r[2] & 0x40:
            break
        if r[0] in (45, 100) and r[2] & 0x3F == 10:        # terminato
            esito = 0
            break
    c.s.sendall(u(0x13))                                   # STOPDT
    c.s.close()
    sys.exit(esito)


if __name__ == "__main__":
    main()

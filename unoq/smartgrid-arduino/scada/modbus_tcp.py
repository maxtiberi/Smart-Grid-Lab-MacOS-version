"""Modbus TCP minimale, solo libreria standard.

- `elabora(frame, modello)`: lato server, stessa logica di ModbusTcpSlave.h
- `ClientModbus`: lato client (lo SCADA), con le sei funzioni usate nel progetto
"""

from __future__ import annotations   # «X | None» anche con Python 3.9 (macOS)

import socket
import struct

from mappa import OK, ECC_FUNZIONE, ECC_INDIRIZZO, ECC_VALORE, NOMI_ECCEZIONE

MAX_ADU = 260


# ---------------------------------------------------------------------------
# Lato server
# ---------------------------------------------------------------------------
def lunghezza_frame(buf: bytes) -> int:
    """Lunghezza totale del frame, 0 se servono ancora byte."""
    if len(buf) < 6:
        return 0
    return 6 + struct.unpack(">H", buf[4:6])[0]


def elabora(frame: bytes, m) -> bytes | None:
    """Elabora un frame completo e ritorna la risposta (None = scarta).

    `m` espone: leggi_coil, leggi_ingresso_discreto, leggi_holding,
    leggi_ingresso, scrivi_coil, scrivi_holding. Ogni metodo ritorna
    (codice, valore) per le letture e codice per le scritture.
    """
    if len(frame) < 8 or len(frame) > MAX_ADU:
        return None
    tid, proto, _lung, unit, fc = struct.unpack(">HHHBB", frame[:8])
    if proto != 0 or lunghezza_frame(frame) != len(frame):
        return None
    d = frame[8:]

    def risposta(pdu: bytes) -> bytes:
        return struct.pack(">HHHB", tid, 0, len(pdu) + 1, unit) + pdu

    def eccezione(codice: int) -> bytes:
        return risposta(bytes([fc | 0x80, codice]))

    if fc in (0x01, 0x02):
        if len(d) != 4:
            return eccezione(ECC_VALORE)
        ini, qta = struct.unpack(">HH", d)
        if not 1 <= qta <= 2000:
            return eccezione(ECC_VALORE)
        if ini + qta > 65536:
            return eccezione(ECC_INDIRIZZO)
        dati = bytearray((qta + 7) // 8)
        leggi = m.leggi_coil if fc == 0x01 else m.leggi_ingresso_discreto
        for i in range(qta):
            codice, v = leggi(ini + i)
            if codice != OK:
                return eccezione(codice)
            if v:
                dati[i // 8] |= 1 << (i % 8)
        return risposta(bytes([fc, len(dati)]) + bytes(dati))

    if fc in (0x03, 0x04):
        if len(d) != 4:
            return eccezione(ECC_VALORE)
        ini, qta = struct.unpack(">HH", d)
        if not 1 <= qta <= 125:
            return eccezione(ECC_VALORE)
        if ini + qta > 65536:
            return eccezione(ECC_INDIRIZZO)
        leggi = m.leggi_holding if fc == 0x03 else m.leggi_ingresso
        valori = []
        for i in range(qta):
            codice, v = leggi(ini + i)
            if codice != OK:
                return eccezione(codice)
            valori.append(v & 0xFFFF)
        return risposta(bytes([fc, 2 * qta]) + struct.pack(f">{qta}H", *valori))

    if fc == 0x05:
        if len(d) != 4:
            return eccezione(ECC_VALORE)
        ind, val = struct.unpack(">HH", d)
        if val not in (0xFF00, 0x0000):
            return eccezione(ECC_VALORE)
        codice = m.scrivi_coil(ind, val == 0xFF00)
        return eccezione(codice) if codice != OK else risposta(bytes([fc]) + d)

    if fc == 0x06:
        if len(d) != 4:
            return eccezione(ECC_VALORE)
        ind, val = struct.unpack(">HH", d)
        codice = m.scrivi_holding(ind, val)
        return eccezione(codice) if codice != OK else risposta(bytes([fc]) + d)

    if fc == 0x0F:
        if len(d) < 5:
            return eccezione(ECC_VALORE)
        ini, qta, nbyte = struct.unpack(">HHB", d[:5])
        if not 1 <= qta <= 1968 or nbyte != (qta + 7) // 8 or len(d) != 5 + nbyte:
            return eccezione(ECC_VALORE)
        if ini + qta > 65536:
            return eccezione(ECC_INDIRIZZO)
        for i in range(qta):
            codice = m.scrivi_coil(ini + i, bool((d[5 + i // 8] >> (i % 8)) & 1))
            if codice != OK:
                return eccezione(codice)
        return risposta(bytes([fc]) + d[:4])

    if fc == 0x10:
        if len(d) < 5:
            return eccezione(ECC_VALORE)
        ini, qta, nbyte = struct.unpack(">HHB", d[:5])
        if not 1 <= qta <= 123 or nbyte != 2 * qta or len(d) != 5 + nbyte:
            return eccezione(ECC_VALORE)
        if ini + qta > 65536:
            return eccezione(ECC_INDIRIZZO)
        for i in range(qta):
            (v,) = struct.unpack(">H", d[5 + 2 * i: 7 + 2 * i])
            codice = m.scrivi_holding(ini + i, v)
            if codice != OK:
                return eccezione(codice)
        return risposta(bytes([fc]) + d[:4])

    return eccezione(ECC_FUNZIONE)


# ---------------------------------------------------------------------------
# Lato client
# ---------------------------------------------------------------------------
class EccezioneModbus(Exception):
    def __init__(self, fc: int, codice: int):
        self.fc, self.codice = fc, codice
        super().__init__(f"funzione {fc}: eccezione {codice} ({NOMI_ECCEZIONE.get(codice, '?')})")


class ClientModbus:
    def __init__(self, host: str, porta: int = 502, unit: int = 1, timeout: float = 2.0):
        self.host, self.porta, self.unit, self.timeout = host, porta, unit, timeout
        self.sock = None
        self.tid = 0

    def connetti(self):
        self.chiudi()
        self.sock = socket.create_connection((self.host, self.porta), timeout=self.timeout)
        self.sock.settimeout(self.timeout)

    def chiudi(self):
        if self.sock:
            try:
                self.sock.close()
            finally:
                self.sock = None

    def _ricevi(self, n: int) -> bytes:
        buf = b""
        while len(buf) < n:
            parte = self.sock.recv(n - len(buf))
            if not parte:
                raise ConnectionError("connessione chiusa dalla RTU")
            buf += parte
        return buf

    def _richiesta(self, pdu: bytes) -> bytes:
        if self.sock is None:
            self.connetti()
        self.tid = (self.tid + 1) & 0xFFFF
        self.sock.sendall(struct.pack(">HHHB", self.tid, 0, len(pdu) + 1, self.unit) + pdu)
        intest = self._ricevi(7)
        tid, proto, lung, _unit = struct.unpack(">HHHB", intest)
        corpo = self._ricevi(lung - 1)
        if tid != self.tid or proto != 0:
            raise ConnectionError("risposta incoerente")
        if corpo[0] & 0x80:
            raise EccezioneModbus(corpo[0] & 0x7F, corpo[1])
        return corpo

    def leggi_bit(self, fc: int, ini: int, qta: int) -> list[bool]:
        corpo = self._richiesta(struct.pack(">BHH", fc, ini, qta))
        dati = corpo[2:]
        return [bool((dati[i // 8] >> (i % 8)) & 1) for i in range(qta)]

    def leggi_registri(self, fc: int, ini: int, qta: int) -> list[int]:
        corpo = self._richiesta(struct.pack(">BHH", fc, ini, qta))
        return list(struct.unpack(f">{qta}H", corpo[2:2 + 2 * qta]))

    def leggi_coil(self, ini, qta):              return self.leggi_bit(0x01, ini, qta)
    def leggi_ingressi_discreti(self, ini, qta): return self.leggi_bit(0x02, ini, qta)
    def leggi_holding(self, ini, qta):           return self.leggi_registri(0x03, ini, qta)
    def leggi_ingressi(self, ini, qta):          return self.leggi_registri(0x04, ini, qta)

    def scrivi_coil(self, ind: int, valore: bool):
        self._richiesta(struct.pack(">BHH", 0x05, ind, 0xFF00 if valore else 0x0000))

    def scrivi_holding(self, ind: int, valore: int):
        self._richiesta(struct.pack(">BHH", 0x06, ind, valore))

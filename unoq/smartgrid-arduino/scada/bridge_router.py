"""Client minimo per arduino-router della UNO Q, solo libreria standard.

Sulla UNO Q il lato Linux e il microcontrollore (STM32) si parlano attraverso
arduino-router: lo sketch registra le sue funzioni con Bridge.provide_safe(),
Linux le chiama con MessagePack-RPC sul socket Unix del router.

App Lab offre gia' `from arduino.app_utils import Bridge`; questo modulo serve a
chiamare lo sketch da un normale script python3 avviato da systemd, senza App Lab.
Se arduino.app_utils e' installato, BridgeRouter.crea() usa quello.

Protocollo (MessagePack-RPC):
    richiesta  [0, msgid, metodo, [parametri]]
    risposta   [1, msgid, errore, risultato]
    notifica   [2, metodo, [parametri]]

Limite: un messaggio verso lo sketch non deve superare circa 256 byte, per
questo display_eink.py manda l'immagine a blocchi.
"""

import socket
import struct
import threading

SOCKET_ROUTER = "/var/run/arduino-router.sock"


class ErroreBridge(Exception):
    pass


# --------------------------------------------------------------- MessagePack
def impacchetta(v) -> bytes:
    if v is None:
        return b"\xc0"
    if v is True:
        return b"\xc3"
    if v is False:
        return b"\xc2"
    if isinstance(v, int):
        if 0 <= v < 0x80:
            return bytes([v])
        if -32 <= v < 0:
            return struct.pack("b", v)
        if 0 <= v <= 0xFF:
            return b"\xcc" + struct.pack(">B", v)
        if 0 <= v <= 0xFFFF:
            return b"\xcd" + struct.pack(">H", v)
        if 0 <= v <= 0xFFFFFFFF:
            return b"\xce" + struct.pack(">I", v)
        if -0x80000000 <= v < 0:
            return b"\xd2" + struct.pack(">i", v)
        raise ValueError("intero fuori intervallo")
    if isinstance(v, float):
        return b"\xcb" + struct.pack(">d", v)
    if isinstance(v, str):
        b = v.encode()
        if len(b) < 32:
            return bytes([0xA0 | len(b)]) + b
        if len(b) <= 0xFF:
            return b"\xd9" + bytes([len(b)]) + b
        return b"\xda" + struct.pack(">H", len(b)) + b
    if isinstance(v, (bytes, bytearray)):
        if len(v) <= 0xFF:
            return b"\xc4" + bytes([len(v)]) + bytes(v)
        return b"\xc5" + struct.pack(">H", len(v)) + bytes(v)
    if isinstance(v, (list, tuple)):
        testa = bytes([0x90 | len(v)]) if len(v) < 16 else b"\xdc" + struct.pack(">H", len(v))
        return testa + b"".join(impacchetta(x) for x in v)
    if isinstance(v, dict):
        testa = bytes([0x80 | len(v)]) if len(v) < 16 else b"\xde" + struct.pack(">H", len(v))
        return testa + b"".join(impacchetta(k) + impacchetta(x) for k, x in v.items())
    raise TypeError(f"tipo non gestito: {type(v)}")


class IncompletoMsgpack(Exception):
    pass


def spacchetta(buf: bytes, i: int = 0):
    """Ritorna (valore, indice successivo). IncompletoMsgpack se mancano byte."""
    def prendi(n):
        nonlocal i
        if i + n > len(buf):
            raise IncompletoMsgpack
        r = buf[i:i + n]
        i += n
        return r

    t = prendi(1)[0]
    if t < 0x80:
        return t, i
    if t >= 0xE0:
        return t - 0x100, i
    if 0x80 <= t <= 0x8F or t in (0xDE, 0xDF):
        n = t & 0x0F if t <= 0x8F else struct.unpack(">H" if t == 0xDE else ">I", prendi(2 if t == 0xDE else 4))[0]
        d = {}
        for _ in range(n):
            k, i = spacchetta(buf, i)
            d[k], i = spacchetta(buf, i)
        return d, i
    if 0x90 <= t <= 0x9F or t in (0xDC, 0xDD):
        n = t & 0x0F if t <= 0x9F else struct.unpack(">H" if t == 0xDC else ">I", prendi(2 if t == 0xDC else 4))[0]
        out = []
        for _ in range(n):
            x, i = spacchetta(buf, i)
            out.append(x)
        return out, i
    if 0xA0 <= t <= 0xBF:
        return prendi(t & 0x1F).decode(errors="replace"), i
    semplici = {0xC0: None, 0xC2: False, 0xC3: True}
    if t in semplici:
        return semplici[t], i
    lung = {0xC4: 1, 0xC5: 2, 0xC6: 4, 0xD9: 1, 0xDA: 2, 0xDB: 4}
    if t in lung:
        n = int.from_bytes(prendi(lung[t]), "big")
        b = prendi(n)
        return (bytes(b) if t <= 0xC6 else b.decode(errors="replace")), i
    numeri = {0xCA: ">f", 0xCB: ">d", 0xCC: ">B", 0xCD: ">H", 0xCE: ">I", 0xCF: ">Q",
              0xD0: ">b", 0xD1: ">h", 0xD2: ">i", 0xD3: ">q"}
    if t in numeri:
        f = numeri[t]
        return struct.unpack(f, prendi(struct.calcsize(f)))[0], i
    raise ErroreBridge(f"tipo MessagePack non gestito: 0x{t:02x}")


# --------------------------------------------------------------- client
class BridgeRouter:
    def __init__(self, percorso: str = SOCKET_ROUTER, timeout_s: float = 15.0):
        self.percorso, self.timeout_s = percorso, timeout_s
        self.sock = None
        self.buf = b""
        self.msgid = 0
        self.lucchetto = threading.Lock()

    @staticmethod
    def crea(percorso: str = SOCKET_ROUTER, timeout_s: float = 15.0):
        """Usa arduino.app_utils se c'e' (App Lab), altrimenti il socket del router."""
        try:
            from arduino.app_utils import Bridge as BridgeAppLab   # type: ignore
        except ImportError:
            return BridgeRouter(percorso, timeout_s)

        class _AppLab:
            def chiama(self, metodo, *parametri):
                return BridgeAppLab.call(metodo, *parametri, timeout=timeout_s)

            def chiudi(self):
                pass
        return _AppLab()

    def _connetti(self):
        if self.sock is None:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(self.timeout_s)
            s.connect(self.percorso)
            self.sock, self.buf = s, b""

    def chiudi(self):
        if self.sock:
            self.sock.close()
        self.sock = None

    def chiama(self, metodo: str, *parametri):
        with self.lucchetto:
            try:
                self._connetti()
                self.msgid = (self.msgid + 1) & 0x7FFFFFFF
                mio = self.msgid
                self.sock.sendall(impacchetta([0, mio, metodo, list(parametri)]))
                while True:
                    msg = self._leggi_messaggio()
                    if isinstance(msg, list) and len(msg) == 4 and msg[0] == 1 and msg[1] == mio:
                        if msg[2] is not None:
                            raise ErroreBridge(f"{metodo}: {msg[2]}")
                        return msg[3]
                    # notifiche o risposte d'altri: ignorate
            except (OSError, socket.timeout) as e:
                self.chiudi()
                raise ErroreBridge(f"{metodo}: {e}") from e

    def _leggi_messaggio(self):
        while True:
            try:
                v, n = spacchetta(self.buf)
                self.buf = self.buf[n:]
                return v
            except IncompletoMsgpack:
                pass
            dati = self.sock.recv(4096)
            if not dati:
                raise OSError("router chiuso")
            self.buf += dati

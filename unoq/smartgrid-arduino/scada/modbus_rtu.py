"""Master Modbus RTU minimale su porta seriale, solo libreria standard (Linux/macOS).

La porta puo' essere un adattatore USB-RS485 (/dev/ttyUSB0) o qualsiasi
dispositivo seriale che porti i byte sul bus RS-485 cosi' come sono.
"""

import os
import select
import struct
import termios
import time

BAUD = {9600: termios.B9600, 19200: termios.B19200, 38400: termios.B38400,
        57600: termios.B57600, 115200: termios.B115200}


def crc16(dati: bytes) -> int:
    crc = 0xFFFF
    for b in dati:
        crc ^= b
        for _ in range(8):
            crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1
    return crc


def con_crc(frame: bytes) -> bytes:
    c = crc16(frame)
    return frame + bytes([c & 0xFF, c >> 8])


def crc_ok(frame: bytes) -> bool:
    return len(frame) >= 4 and crc16(frame[:-2]) == (frame[-2] | frame[-1] << 8)


class ErroreRtu(Exception):
    """Qualsiasi interrogazione non andata a buon fine."""


class TimeoutRtu(ErroreRtu):
    pass


class EccezioneRtu(ErroreRtu):
    def __init__(self, fc: int, codice: int):
        self.fc, self.codice = fc, codice
        super().__init__(f"funzione {fc}: eccezione {codice}")


class TrasportoSeriale:
    def __init__(self, dispositivo: str, baud: int = 19200):
        self.fd = os.open(dispositivo, os.O_RDWR | os.O_NOCTTY)
        a = termios.tcgetattr(self.fd)
        a[0] = 0                                                  # iflag: niente trasformazioni
        a[1] = 0                                                  # oflag
        a[2] = termios.CS8 | termios.CREAD | termios.CLOCAL       # 8N1
        a[3] = 0                                                  # lflag: modo raw
        a[4] = a[5] = BAUD[baud]
        a[6][termios.VMIN] = 0
        a[6][termios.VTIME] = 0
        termios.tcsetattr(self.fd, termios.TCSANOW, a)
        # fine frame = silenzio di 3,5 caratteri (11 bit l'uno), minimo 2 ms
        self.silenzio = max(0.002, 3.5 * 11 / baud)

    def scambia(self, richiesta: bytes, timeout: float) -> bytes:
        termios.tcflush(self.fd, termios.TCIFLUSH)
        os.write(self.fd, richiesta)
        buf = b""
        scadenza = time.monotonic() + timeout
        while True:
            attesa = 2 * self.silenzio if buf else scadenza - time.monotonic()
            if attesa <= 0:
                break
            pronti, _, _ = select.select([self.fd], [], [], attesa)
            if not pronti:
                break                                             # silenzio: frame finito
            buf += os.read(self.fd, 256)
        return buf

    def chiudi(self):
        os.close(self.fd)


class TrasportoRiconnettente:
    """Porta seriale che puo' mancare: senza adattatore la RTU parte lo stesso.

    Se il dispositivo non c'e' (adattatore USB-RS485 non collegato) ogni scambio
    fallisce come un timeout, quindi gli IED risultano PERSA, e ogni `riprova_s`
    si ritenta l'apertura. Se l'adattatore viene staccato a caldo, idem.
    """

    def __init__(self, dispositivo: str, baud: int = 19200, riprova_s: float = 5.0):
        self.dispositivo, self.baud, self.riprova_s = dispositivo, baud, riprova_s
        self.t = None
        self.ultimo_tentativo = -1e9
        self.avvisato = False

    def _apri(self):
        if self.t is not None:
            return True
        if time.monotonic() - self.ultimo_tentativo < self.riprova_s:
            return False
        self.ultimo_tentativo = time.monotonic()
        try:
            self.t = TrasportoSeriale(self.dispositivo, self.baud)
            print(f"seriale {self.dispositivo} aperta", flush=True)
            self.avvisato = False
            return True
        except OSError as e:
            if not self.avvisato:
                print(f"seriale {self.dispositivo} non disponibile ({e.strerror}): "
                      f"IED in stato PERSA, riprovo ogni {self.riprova_s:.0f} s", flush=True)
                self.avvisato = True
            return False

    def scambia(self, richiesta: bytes, timeout: float) -> bytes:
        if not self._apri():
            return b""
        try:
            return self.t.scambia(richiesta, timeout)
        except OSError:
            try:
                self.t.chiudi()
            except OSError:
                pass
            self.t = None
            return b""

    def chiudi(self):
        if self.t:
            self.t.chiudi()


class MasterRtu:
    def __init__(self, trasporto, timeout: float = 0.3):
        self.t, self.timeout = trasporto, timeout

    def _richiesta(self, slave: int, pdu: bytes) -> bytes:
        risposta = self.t.scambia(con_crc(bytes([slave]) + pdu), self.timeout)
        if not risposta:
            raise TimeoutRtu(f"IED {slave}: nessuna risposta")
        if not crc_ok(risposta) or risposta[0] != slave:
            raise ErroreRtu(f"IED {slave}: risposta corrotta")
        corpo = risposta[1:-2]
        if corpo[0] & 0x80:
            raise EccezioneRtu(corpo[0] & 0x7F, corpo[1])
        if corpo[0] != pdu[0]:
            raise ErroreRtu(f"IED {slave}: funzione inattesa")
        return corpo

    def scrivi_registro(self, slave: int, ind: int, valore: int):
        self._richiesta(slave, struct.pack(">BHH", 0x06, ind, valore & 0xFFFF))

    def scrivi_coil(self, slave: int, ind: int, valore: bool):
        self._richiesta(slave, struct.pack(">BHH", 0x05, ind, 0xFF00 if valore else 0))

    def leggi_ingressi(self, slave: int, ind: int, qta: int) -> list[int]:
        corpo = self._richiesta(slave, struct.pack(">BHH", 0x04, ind, qta))
        if len(corpo) != 2 + 2 * qta:
            raise ErroreRtu(f"IED {slave}: lunghezza errata")
        return list(struct.unpack(f">{qta}H", corpo[2:]))

    def leggi_ingressi_discreti(self, slave: int, ind: int, qta: int) -> list[bool]:
        corpo = self._richiesta(slave, struct.pack(">BHH", 0x02, ind, qta))
        if len(corpo) != 2 + (qta + 7) // 8:
            raise ErroreRtu(f"IED {slave}: lunghezza errata")
        return [bool((corpo[2 + k // 8] >> (k % 8)) & 1) for k in range(qta)]

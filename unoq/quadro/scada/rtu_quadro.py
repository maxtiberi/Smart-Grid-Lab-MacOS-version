#!/usr/bin/env python3
"""RTU IEC 60870-5-104 con quadro elettrico simulato (versione a due RTU, senza IED).

Un solo processo sulla UNO Q fa tutto il lato Linux:
  - risponde allo SCADA su TCP 2404 come rtu_responder.py del lab
    (STARTDT/STOPDT/TESTFR, misura spontanea M_ME_TF_1 all'IOA 4001),
  - accetta il comando dello SCADA per il quadro:
        C_SC_NA_1 (tipo 45), IOA 2001
        SCS = 1  -> CHIUDI: quadro IN TENSIONE (LED rossi, pericolo)
        SCS = 0  -> APRI:   quadro SEZIONATO   (LED verdi, si puo' lavorare)
    con select-before-operate se lo SCADA lo usa (bit S/E),
  - restituisce lo stato del quadro come M_SP_NA_1 (tipo 1), IOA 1001,
    spontaneo a ogni cambio e in risposta all'interrogazione generale (tipo 100),
  - la misura 4001 segue il quadro: ~132 kV in tensione, 0 kV sezionato,
  - manda lo stato allo sketch rtu_unoq_quadro (Modulino Pixels + OLED) via Bridge,
  - salva lo stato in /var/lib/rtu/quadro.json, cosi' sopravvive a un riavvio.

Messaggio verso lo sketch (Bridge "stato_quadro", stringa corta):
    "RTU1|192.168.200.20|1|T|3|14:05 CHIUDI 192.168.1.61"
     nome | ip | scada (1/0) | quadro (T tensione, S sezionato) | n comandi | ultimo

Uso:
    sudo python3 rtu_quadro.py --config /opt/rtu/rtu.json
    python3 rtu_quadro.py --config rtu-a.json --senza-bridge --porta 2404   # prova su PC
"""

import argparse
import json
import math
import os
import random
import socket
import struct
import sys
import threading
import time
from datetime import datetime

# ------------------------------------------------------------- IEC 104 ----
START = 0x68
U_STARTDT_ACT, U_STARTDT_CON = 0x07, 0x0B
U_STOPDT_ACT, U_STOPDT_CON = 0x13, 0x23
U_TESTFR_ACT, U_TESTFR_CON = 0x43, 0x83

M_SP_NA_1 = 1      # singolo punto (stato quadro)
M_ME_TF_1 = 36     # misura float con tempo
C_SC_NA_1 = 45     # comando singolo
C_IC_NA_1 = 100    # interrogazione generale

COT_SPONT, COT_ACT, COT_ACTCON, COT_ACTTERM = 3, 6, 7, 10
COT_RETREM, COT_INROGEN = 11, 20
COT_UNK_TYPE, COT_UNK_COT, COT_UNK_CA, COT_UNK_IOA = 44, 45, 46, 47
NEGATIVO = 0x40    # bit P/N nella causa di trasmissione

IOA_STATO, IOA_COMANDO, IOA_MISURA = 1001, 2001, 4001


def cp56(ts=None) -> bytes:
    dt = datetime.fromtimestamp(ts or time.time())
    ms = dt.second * 1000 + dt.microsecond // 1000
    return bytes([ms & 0xFF, ms >> 8, dt.minute, dt.hour,
                  dt.day | (dt.isoweekday() << 5), dt.month, dt.year - 2000])


def u_frame(fn: int) -> bytes:
    return bytes([START, 4, fn, 0, 0, 0])


def s_frame(rr: int) -> bytes:
    r = (rr & 0x7FFF) << 1
    return bytes([START, 4, 1, 0, r & 0xFF, r >> 8])


def i_frame(ss: int, rr: int, asdu: bytes) -> bytes:
    s, r = (ss & 0x7FFF) << 1, (rr & 0x7FFF) << 1
    corpo = bytes([s & 0xFF, s >> 8, r & 0xFF, r >> 8]) + asdu
    return bytes([START, len(corpo)]) + corpo


def asdu(tipo: int, cot: int, ca: int, ioa: int, dati: bytes) -> bytes:
    return (bytes([tipo, 1, cot & 0xFF, 0, ca & 0xFF, ca >> 8,
                   ioa & 0xFF, (ioa >> 8) & 0xFF, ioa >> 16]) + dati)


def leggi_apdu(buf: bytes):
    """(tipo, campi, lunghezza) oppure (None, None, 0) se incompleto."""
    if len(buf) < 2:
        return None, None, 0
    if buf[0] != START:
        raise ValueError(f"byte di inizio errato 0x{buf[0]:02x}")
    n = 2 + buf[1]
    if buf[1] < 4:
        raise ValueError("APDU troppo corto")
    if len(buf) < n:
        return None, None, 0
    c1, c2, c3, c4 = buf[2:6]
    if c1 & 1 == 0:
        return "I", {"ss": ((c2 << 8) | c1) >> 1, "rr": ((c4 << 8) | c3) >> 1,
                     "asdu": bytes(buf[6:n])}, n
    if c1 & 3 == 1:
        return "S", {"rr": ((c4 << 8) | c3) >> 1}, n
    return "U", {"fn": c1}, n


# ------------------------------------------------------- stato del quadro ----
class Quadro:
    """Stato condiviso fra le sessioni SCADA, il ponte verso lo sketch e il disco."""

    def __init__(self, file_stato: str, iniziale: bool):
        self.file = file_stato
        self.lock = threading.Lock()
        self.versione = 0
        self.in_tensione = iniziale
        self.comandi = 0
        self.ultimo = "-"
        self.selezione = {}           # sessione -> (valore, scadenza) per select-before-operate
        try:
            with open(file_stato) as f:
                d = json.load(f)
            self.in_tensione = bool(d.get("in_tensione", iniziale))
            self.comandi = int(d.get("comandi", 0))
            self.ultimo = str(d.get("ultimo", "-"))
        except (OSError, ValueError):
            pass

    def imposta(self, valore: bool, da: str):
        with self.lock:
            self.comandi += 1
            self.ultimo = f"{time.strftime('%H:%M')} {'CHIUDI' if valore else 'APRI'} da {da}"
            cambiato = valore != self.in_tensione
            self.in_tensione = valore
            self.versione += 1
            self._salva()
            return cambiato

    def _salva(self):
        try:
            os.makedirs(os.path.dirname(self.file), exist_ok=True)
            tmp = self.file + ".tmp"
            with open(tmp, "w") as f:
                json.dump({"in_tensione": self.in_tensione, "comandi": self.comandi,
                           "ultimo": self.ultimo, "quando": time.time()}, f)
            os.replace(tmp, self.file)
        except OSError as e:
            log(f"stato non salvato: {e}")


def log(msg: str):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


# ------------------------------------------------------- sessione SCADA ----
class Sessione:
    def __init__(self, sock, peer, quadro: Quadro, ca: int, periodo: float, sessioni):
        self.sock, self.peer, self.q, self.ca, self.periodo = sock, peer, quadro, ca, periodo
        self.sessioni = sessioni
        self.ss = self.rr = 0
        self.da_confermare = 0
        self.avviata = False
        self.versione_vista = quadro.versione
        self.t0 = time.time()

    def invia_i(self, a: bytes):
        self.sock.sendall(i_frame(self.ss, self.rr, a))
        self.ss = (self.ss + 1) & 0x7FFF
        self.da_confermare = 0          # ogni I-frame conferma anche i ricevuti

    def stato_sp(self, cot: int):
        self.invia_i(asdu(M_SP_NA_1, cot, self.ca, IOA_STATO,
                          bytes([1 if self.q.in_tensione else 0])))

    def misura(self, cot: int = COT_SPONT):
        if self.q.in_tensione:
            v = 132.0 + 0.5 * math.sin((time.time() - self.t0) / 5.0) + random.uniform(-0.05, 0.05)
        else:
            v = random.uniform(0.0, 0.02)    # residuo: quadro sezionato
        self.invia_i(asdu(M_ME_TF_1, cot, self.ca, IOA_MISURA,
                          struct.pack("<f", v) + b"\x00" + cp56()))

    def gestisci_i(self, a: bytes):
        if len(a) < 9:
            return
        tipo, cot, ca = a[0], a[2] & 0x3F, a[4] | (a[5] << 8)
        ioa = a[6] | (a[7] << 8) | (a[8] << 16)
        resto = a[9:]

        def rispondi(c, neg=False):
            b = bytearray(a)
            b[2] = (c | (NEGATIVO if neg else 0)) & 0xFF
            self.invia_i(bytes(b))

        if ca not in (self.ca, 0xFFFF):
            return rispondi(COT_UNK_CA, True)
        if tipo == C_IC_NA_1:
            if cot != COT_ACT:
                return rispondi(COT_UNK_COT, True)
            log(f"<- {self.peer} interrogazione generale")
            rispondi(COT_ACTCON)
            self.stato_sp(COT_INROGEN)
            self.misura(COT_INROGEN)
            return rispondi(COT_ACTTERM)
        if tipo == C_SC_NA_1:
            if ioa != IOA_COMANDO:
                return rispondi(COT_UNK_IOA, True)
            if cot != COT_ACT or not resto:
                return rispondi(COT_UNK_COT, True)
            sco = resto[0]
            valore, seleziona = bool(sco & 1), bool(sco & 0x80)
            if seleziona:
                self.q.selezione[id(self)] = (valore, time.time() + 10)
                log(f"<- {self.peer} SELEZIONE {'chiudi' if valore else 'apri'}")
                return rispondi(COT_ACTCON)
            sel = self.q.selezione.pop(id(self), None)
            if sel and (sel[0] != valore or time.time() > sel[1]):
                log(f"<- {self.peer} esecuzione diversa dalla selezione o scaduta: rifiutata")
                return rispondi(COT_ACTCON, True)
            rispondi(COT_ACTCON)
            cambiato = self.q.imposta(valore, self.peer.split(":")[0])
            log(f"<- {self.peer} COMANDO {'CHIUDI -> IN TENSIONE' if valore else 'APRI -> SEZIONATO'}"
                f"{'' if cambiato else ' (gia in quello stato)'}")
            self.versione_vista = self.q.versione
            self.stato_sp(COT_RETREM)
            return rispondi(COT_ACTTERM)
        rispondi(COT_UNK_TYPE, True)

    def esegui(self):
        log(f"SCADA collegato da {self.peer}")
        buf, ultima_misura = b"", 0.0
        self.sock.settimeout(0.25)
        try:
            while True:
                adesso = time.time()
                if self.avviata and self.q.versione != self.versione_vista:
                    self.versione_vista = self.q.versione
                    self.stato_sp(COT_SPONT)          # cambio da un'altra sessione
                if self.avviata and adesso - ultima_misura >= self.periodo:
                    self.misura()
                    ultima_misura = adesso
                try:
                    dati = self.sock.recv(4096)
                    if not dati:
                        return
                    buf += dati
                except socket.timeout:
                    continue
                while True:
                    tipo, c, n = leggi_apdu(buf)
                    if tipo is None:
                        break
                    buf = buf[n:]
                    if tipo == "U":
                        if c["fn"] == U_STARTDT_ACT:
                            self.sock.sendall(u_frame(U_STARTDT_CON))
                            self.avviata, ultima_misura = True, 0.0
                            self.stato_sp(COT_SPONT)
                        elif c["fn"] == U_STOPDT_ACT:
                            self.sock.sendall(u_frame(U_STOPDT_CON))
                            self.avviata = False
                        elif c["fn"] == U_TESTFR_ACT:
                            self.sock.sendall(u_frame(U_TESTFR_CON))
                    elif tipo == "I":
                        self.rr = (c["ss"] + 1) & 0x7FFF
                        self.da_confermare += 1
                        if self.avviata:
                            self.gestisci_i(c["asdu"])
                        if self.da_confermare:
                            self.sock.sendall(s_frame(self.rr))
                            self.da_confermare = 0
        except (OSError, ValueError) as e:
            log(f"sessione {self.peer}: {e}")
        finally:
            self.sock.close()
            with SESSIONI_LOCK:
                self.sessioni.discard(self)
            log(f"SCADA scollegato {self.peer}")


SESSIONI_LOCK = threading.Lock()


# ------------------------------------------------- verso lo sketch ----
def scada_tcp(porta: int, tabella="/proc/net/tcp") -> bool:
    """Connessione TCP stabilita sulla porta locale e senza ritrasmissioni in corso."""
    try:
        with open(tabella) as f:
            righe = f.read().splitlines()[1:]
    except OSError:
        return False
    for r in righe:
        c = r.split()
        if (len(c) > 6 and c[3] == "01" and int(c[1].split(":")[1], 16) == porta
                and int(c[6], 16) == 0):
            return True
    return False


def messaggio(cfg, q: Quadro, porta: int) -> str:
    ip = cfg.get("rete", "").split("·")[-1].strip() or "-"
    ultimo = q.ultimo.replace("|", "/").replace("192.168.", "")[:40]   # l'OLED ha 21 colonne
    return "|".join([cfg.get("nome", "RTU"), ip, "1" if scada_tcp(porta) else "0",
                     "T" if q.in_tensione else "S", str(q.comandi), ultimo])


def ponte_sketch(cfg, q: Quadro, porta: int, presa):
    from bridge_router import BridgeRouter, ErroreBridge, SOCKET_ROUTER
    bridge = BridgeRouter.crea(presa or SOCKET_ROUTER, timeout_s=5.0)
    ultimo, inviato, errore = None, 0.0, None
    while True:
        msg = messaggio(cfg, q, porta)
        adesso = time.monotonic()
        if msg != ultimo or adesso - inviato >= 2.0:     # anche un segno di vita
            try:
                bridge.chiama("stato_quadro", msg)
                if errore:
                    log("sketch di nuovo raggiungibile")
                ultimo, inviato, errore = msg, adesso, None
            except (ErroreBridge, OSError) as e:
                if str(e) != errore:
                    log(f"sketch non raggiungibile: {e}")
                    errore = str(e)
                time.sleep(2)
        time.sleep(0.2)


# --------------------------------------------------------------- main ----
def main():
    ap = argparse.ArgumentParser(description="RTU IEC 104 con quadro simulato")
    ap.add_argument("--config", required=True)
    ap.add_argument("--bind", default=os.environ.get("RTU_BIND", "0.0.0.0"))
    ap.add_argument("--porta", type=int, default=int(os.environ.get("RTU_PORT", "2404")))
    ap.add_argument("--stato", default="/var/lib/rtu/quadro.json")
    ap.add_argument("--senza-bridge", action="store_true", help="nessuno sketch (prova su PC)")
    ap.add_argument("--socket", default=None, help="socket di arduino-router")
    a = ap.parse_args()
    cfg = json.load(open(a.config))
    q = Quadro(a.stato, cfg.get("quadro_iniziale", "sezionato") == "in_tensione")
    ca = int(cfg.get("indirizzo_comune", 1))
    periodo = float(cfg.get("periodo_misura_s", 1.0))

    if not a.senza_bridge:
        threading.Thread(target=ponte_sketch, args=(cfg, q, a.porta, a.socket), daemon=True).start()

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((a.bind, a.porta))
    srv.listen(4)
    log(f"{cfg.get('nome', 'RTU')} in ascolto su {a.bind}:{a.porta} CA={ca} - quadro "
        f"{'IN TENSIONE' if q.in_tensione else 'SEZIONATO'}")
    sessioni = set()
    while True:
        sock, peer = srv.accept()
        s = Sessione(sock, f"{peer[0]}:{peer[1]}", q, ca, periodo, sessioni)
        with SESSIONI_LOCK:
            sessioni.add(s)
        threading.Thread(target=s.esegui, daemon=True).start()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)

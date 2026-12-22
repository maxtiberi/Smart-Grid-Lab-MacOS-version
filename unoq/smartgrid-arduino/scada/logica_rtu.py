"""Logica della RTU, condivisa da rtu.py (bus reale) e rtu_emulator.py (campo simulato).

Stessa semantica di firmware/rtu_esp32/LogicaRtu.h:
  - stato di ogni IED come lo vede la RTU
  - comunicazione ok / degradata / persa
  - comandi dallo SCADA in coda, inoltrati al ciclo di campo successivo
  - interblocchi: sezionatore bloccato con interruttore chiuso o ignoto,
    chiusura bloccata con scatto presente, comandi rifiutati a IED persi
  - mappa Modbus aggregata (vedi mappa.py): l'IED in posizione k occupa k*100..k*100+99

La posizione nella mappa e' l'ordine della lista `ied_ids`, non l'indirizzo
Modbus dell'IED: la RTU A con ied_ids=[1, 3] espone l'IED 1 da 100 e l'IED 3 da 200.
"""

import time

import mappa as M


class StatoIed:
    def __init__(self, id_modbus: int):
        self.id = id_modbus
        self.misura_a = self.misura_b = self.hb_contati = self.tipo = 0
        self.posizione = M.POS_APERTO
        self.chiuso = self.scatto = self.comm_vista_da_ied = False
        self.ultimo_ok = 0.0
        self.mai_visto = True
        self.ultimo_fallito = False
        self.errori = 0
        self.comando_chiudi = False
        self.comando_pendente = False
        self.reset_pendente = False


class LogicaRtu:
    def __init__(self, ied_ids, timeout_s: float = 5.0, orologio=time.monotonic):
        if not 1 <= len(ied_ids) <= 9:
            raise ValueError("da 1 a 9 IED per RTU")
        self.ied = [StatoIed(i) for i in ied_ids]
        self.timeout_s = timeout_s
        self.adesso = orologio
        self.avvio = orologio()
        self.cicli = 0
        self.comandi_rifiutati = 0

    @property
    def n_ied(self) -> int:
        return len(self.ied)

    # ----- esito di un'interrogazione -----
    def aggiorna_da_ied(self, i: int, ir, di):
        s = self.ied[i]
        s.misura_a, s.misura_b, s.hb_contati, s.tipo, s.posizione = (int(v) for v in ir[:5])
        s.chiuso, s.scatto, s.comm_vista_da_ied = (bool(v) for v in di[:3])
        # se l'apparato ha cambiato stato da solo (scatto), il coil si riallinea al campo
        if not s.comando_pendente and s.posizione != M.POS_MOVIMENTO:
            s.comando_chiudi = s.chiuso
        s.ultimo_ok, s.mai_visto, s.ultimo_fallito = self.adesso(), False, False

    def registra_fallimento(self, i: int):
        s = self.ied[i]
        s.ultimo_fallito = True
        s.errori = (s.errori + 1) & 0xFFFF

    def fine_ciclo(self):
        self.cicli = (self.cicli + 1) & 0xFFFF

    def stato_comunicazione(self, i: int) -> int:
        s = self.ied[i]
        if s.mai_visto or self.adesso() - s.ultimo_ok >= self.timeout_s:
            return M.COMM_PERSA
        return M.COMM_DEGRADATA if s.ultimo_fallito else M.COMM_OK

    def sezionatore_manovrabile(self) -> bool:
        for i, s in enumerate(self.ied):
            if s.tipo != M.TIPO_INTERRUTTORE:
                continue
            if self.stato_comunicazione(i) == M.COMM_PERSA or s.chiuso:
                return False
        return True

    # ----- modello dati per modbus_tcp.elabora() -----
    def _scomponi(self, ind: int, n: int):
        pos, off = divmod(ind, M.PASSO)
        if not 1 <= pos <= self.n_ied or off >= n:
            return None
        return pos - 1, off

    def leggi_ingresso(self, ind):
        if ind < M.PASSO:
            valori = {M.RTU_IR_UPTIME: int(self.adesso() - self.avvio) & 0xFFFF,
                      M.RTU_IR_CICLI: self.cicli,
                      M.RTU_IR_N_IED: self.n_ied,
                      M.RTU_IR_CMD_RIFIUTATI: self.comandi_rifiutati & 0xFFFF}
            return (M.OK, valori[ind]) if ind in valori else (M.ECC_INDIRIZZO, 0)
        p = self._scomponi(ind, M.N_IR)
        if p is None:
            return M.ECC_INDIRIZZO, 0
        i, off = p
        s = self.ied[i]
        v = [s.misura_a, s.misura_b, s.hb_contati, s.tipo, s.posizione,
             self.stato_comunicazione(i), s.errori][off]
        return M.OK, v & 0xFFFF

    def leggi_ingresso_discreto(self, ind):
        p = self._scomponi(ind, M.N_DI)
        if p is None:
            return M.ECC_INDIRIZZO, False
        i, off = p
        s = self.ied[i]
        return M.OK, [s.chiuso, s.scatto, self.stato_comunicazione(i) != M.COMM_PERSA][off]

    def leggi_coil(self, ind):
        p = self._scomponi(ind, M.N_CO)
        if p is None:
            return M.ECC_INDIRIZZO, False
        i, off = p
        return M.OK, (self.ied[i].comando_chiudi if off == M.CO_COMANDO else False)

    def scrivi_coil(self, ind, v):
        p = self._scomponi(ind, M.N_CO)
        if p is None:
            return M.ECC_INDIRIZZO
        i, off = p
        s = self.ied[i]
        if off == M.CO_RESET:
            if v:
                s.reset_pendente = True
            return M.OK
        if self.stato_comunicazione(i) == M.COMM_PERSA:
            self.comandi_rifiutati += 1
            return M.ECC_GUASTO_DISPOSITIVO
        if s.tipo == M.TIPO_MISURE:
            return M.ECC_INDIRIZZO
        if s.tipo == M.TIPO_SEZIONATORE and not self.sezionatore_manovrabile():
            self.comandi_rifiutati += 1
            return M.ECC_GUASTO_DISPOSITIVO
        if s.tipo == M.TIPO_INTERRUTTORE and v and s.scatto:
            self.comandi_rifiutati += 1
            return M.ECC_GUASTO_DISPOSITIVO
        s.comando_chiudi = bool(v)
        s.comando_pendente = True
        return M.OK

    def leggi_holding(self, ind):
        return M.ECC_INDIRIZZO, 0

    def scrivi_holding(self, ind, v):
        return M.ECC_INDIRIZZO

    # ----- riepilogo per LED, display e-ink e log -----
    def riepilogo(self) -> dict:
        return {"ied": [{"id": s.id, "posizione": k + 1, "tipo": M.NOMI_TIPO.get(s.tipo, "?"),
                         "comunicazione": M.NOMI_COMM[self.stato_comunicazione(k)],
                         "chiuso": s.chiuso, "scatto": s.scatto,
                         "misura_a": s.misura_a, "misura_b": s.misura_b}
                        for k, s in enumerate(self.ied)],
                "cicli": self.cicli, "comandi_rifiutati": self.comandi_rifiutati}

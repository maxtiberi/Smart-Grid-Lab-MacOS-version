// =====================================================================
// LogicaRtu.h - la "testa" della RTU, separata dall'hardware
//
// C++ puro, nessuna funzione Arduino: il tempo arriva da fuori (adessoMs)
// cosi' la stessa logica si prova anche sul PC.
//
// Contiene:
//   - lo stato di ogni IED come lo vede la RTU (misure, posizione, scatto)
//   - lo stato della comunicazione RTU <-> IED (ok / degradata / persa)
//   - i comandi arrivati dallo SCADA e non ancora inoltrati
//   - l'interblocco: il sezionatore non si manovra con un interruttore chiuso
//   - la mappa aggregata esposta via Modbus TCP (implementa ModelloDati)
// =====================================================================
#pragma once
#include <stdint.h>
#include "MappaRtu.h"
#include "ModbusTcpSlave.h"

struct StatoIed {
  uint8_t  idModbus = 0;            // indirizzo dell'IED sul bus RS-485
  // ultimi dati letti dall'IED
  uint16_t misuraA = 0, misuraB = 0, hbContati = 0, tipo = 0;
  uint16_t posizione = mappa::POS_APERTO;
  bool     chiuso = false, scatto = false, commVistaDaIed = false;
  // comunicazione
  uint32_t ultimoOkMs = 0;
  bool     maiVisto = true;
  bool     ultimoFallito = false;
  uint16_t errori = 0;
  // comandi dallo SCADA in attesa di essere inoltrati all'IED
  bool     comandoChiudi = false;   // ultimo valore comandato (letto dal coil)
  bool     comandoPendente = false;
  bool     resetPendente = false;
};

class LogicaRtu : public modbus_tcp::ModelloDati {
public:
  static const uint32_t TIMEOUT_MS = 5000;

  StatoIed ied[mappa::N_IED];
  uint16_t cicli = 0;
  uint16_t comandiRifiutati = 0;
  uint32_t adessoMs = 0;            // aggiornato dal chiamante prima di ogni uso

  void configura(const uint8_t ids[mappa::N_IED]) {
    for (uint8_t i = 0; i < mappa::N_IED; i++) ied[i].idModbus = ids[i];
  }

  // ----- Esito di un'interrogazione (chiamato dal task di campo) -----
  // ir: i 5 input register dell'IED; di: i 3 discrete input dell'IED
  void aggiornaDaIed(uint8_t i, const uint16_t ir[mappa::IED_N_IR],
                     const bool di[mappa::IED_N_DI], uint32_t ora) {
    StatoIed& s = ied[i];
    s.misuraA        = ir[mappa::IED_IR_MISURA_A];
    s.misuraB        = ir[mappa::IED_IR_MISURA_B];
    s.hbContati      = ir[mappa::IED_IR_HB_CONTATI];
    s.tipo           = ir[mappa::IED_IR_TIPO];
    s.posizione      = ir[mappa::IED_IR_POSIZIONE];
    s.chiuso         = di[mappa::IED_DI_CHIUSO];
    s.scatto         = di[mappa::IED_DI_SCATTO];
    s.commVistaDaIed = di[mappa::IED_DI_COMM_OK];
    // Se l'apparato ha cambiato stato da solo (es. scatto della protezione)
    // il coil di comando si riallinea alla realta' del campo.
    if (!s.comandoPendente && s.posizione != mappa::POS_MOVIMENTO) s.comandoChiudi = s.chiuso;
    registraSuccesso(i, ora);
  }

  void registraSuccesso(uint8_t i, uint32_t ora) {
    ied[i].ultimoOkMs = ora;
    ied[i].maiVisto = false;
    ied[i].ultimoFallito = false;
  }
  void registraFallimento(uint8_t i) {
    ied[i].ultimoFallito = true;
    ied[i].errori++;
  }

  uint16_t statoComunicazione(uint8_t i) const {
    const StatoIed& s = ied[i];
    if (s.maiVisto) return mappa::COMM_PERSA;
    // Differenza con segno: regge il ritorno a zero di millis() dopo 49 giorni
    // e una risposta registrata un istante dopo l'ultimo aggiornamento di adessoMs.
    int32_t trascorso = (int32_t)(adessoMs - s.ultimoOkMs);
    if (trascorso < 0) trascorso = 0;
    if ((uint32_t)trascorso >= TIMEOUT_MS) return mappa::COMM_PERSA;
    return s.ultimoFallito ? mappa::COMM_DEGRADATA : mappa::COMM_OK;
  }

  // ----- Interblocco -----
  // Un sezionatore non deve mai essere manovrato sotto carico: se un
  // interruttore risulta chiuso (o non sappiamo com'e'), il comando e' rifiutato.
  bool sezionatoreManovrabile() const {
    for (uint8_t i = 0; i < mappa::N_IED; i++) {
      if (ied[i].tipo != mappa::TIPO_INTERRUTTORE) continue;
      if (statoComunicazione(i) == mappa::COMM_PERSA) return false;  // stato ignoto
      if (ied[i].chiuso) return false;
    }
    return true;
  }

  // ----- ModelloDati: la mappa aggregata vista dallo SCADA -----
  uint8_t leggiIngresso(uint16_t ind, uint16_t& v) override {
    if (ind < mappa::PASSO) {
      switch (ind) {
        case mappa::RTU_IR_UPTIME:        v = (uint16_t)(adessoMs / 1000); return modbus_tcp::OK;
        case mappa::RTU_IR_CICLI:         v = cicli; return modbus_tcp::OK;
        case mappa::RTU_IR_N_IED:         v = mappa::N_IED; return modbus_tcp::OK;
        case mappa::RTU_IR_CMD_RIFIUTATI: v = comandiRifiutati; return modbus_tcp::OK;
        default: return modbus_tcp::ECC_INDIRIZZO;
      }
    }
    uint8_t i; uint16_t off;
    if (!scomponi(ind, mappa::N_IR, i, off)) return modbus_tcp::ECC_INDIRIZZO;
    const StatoIed& s = ied[i];
    switch (off) {
      case mappa::IR_MISURA_A:   v = s.misuraA; break;
      case mappa::IR_MISURA_B:   v = s.misuraB; break;
      case mappa::IR_HB_CONTATI: v = s.hbContati; break;
      case mappa::IR_TIPO:       v = s.tipo; break;
      case mappa::IR_POSIZIONE:  v = s.posizione; break;
      case mappa::IR_STATO_COMM: v = statoComunicazione(i); break;
      case mappa::IR_ERRORI:     v = s.errori; break;
    }
    return modbus_tcp::OK;
  }

  uint8_t leggiIngressoDiscreto(uint16_t ind, bool& v) override {
    uint8_t i; uint16_t off;
    if (!scomponi(ind, mappa::N_DI, i, off)) return modbus_tcp::ECC_INDIRIZZO;
    switch (off) {
      case mappa::DI_CHIUSO:  v = ied[i].chiuso; break;
      case mappa::DI_SCATTO:  v = ied[i].scatto; break;
      case mappa::DI_COMM_OK: v = statoComunicazione(i) != mappa::COMM_PERSA; break;
    }
    return modbus_tcp::OK;
  }

  uint8_t leggiCoil(uint16_t ind, bool& v) override {
    uint8_t i; uint16_t off;
    if (!scomponi(ind, mappa::N_CO, i, off)) return modbus_tcp::ECC_INDIRIZZO;
    v = (off == mappa::CO_COMANDO) ? ied[i].comandoChiudi : false;
    return modbus_tcp::OK;
  }

  uint8_t scriviCoil(uint16_t ind, bool v) override {
    uint8_t i; uint16_t off;
    if (!scomponi(ind, mappa::N_CO, i, off)) return modbus_tcp::ECC_INDIRIZZO;
    StatoIed& s = ied[i];
    if (off == mappa::CO_RESET) {
      if (v) s.resetPendente = true;
      return modbus_tcp::OK;
    }
    // Comando di manovra: controlli prima di accettarlo
    if (statoComunicazione(i) == mappa::COMM_PERSA) {
      comandiRifiutati++;
      return modbus_tcp::ECC_GUASTO_DISPOSITIVO;    // IED irraggiungibile
    }
    if (s.tipo == mappa::TIPO_MISURE) return modbus_tcp::ECC_INDIRIZZO;  // niente da manovrare
    if (s.tipo == mappa::TIPO_SEZIONATORE && !sezionatoreManovrabile()) {
      comandiRifiutati++;
      return modbus_tcp::ECC_GUASTO_DISPOSITIVO;    // interblocco
    }
    if (s.tipo == mappa::TIPO_INTERRUTTORE && v && s.scatto) {
      comandiRifiutati++;
      return modbus_tcp::ECC_GUASTO_DISPOSITIVO;    // chiusura bloccata finche' c'e' lo scatto
    }
    s.comandoChiudi = v;
    s.comandoPendente = true;
    return modbus_tcp::OK;
  }

  uint8_t leggiHolding(uint16_t, uint16_t&) override { return modbus_tcp::ECC_INDIRIZZO; }
  uint8_t scriviHolding(uint16_t, uint16_t) override { return modbus_tcp::ECC_INDIRIZZO; }

private:
  // Da indirizzo aggregato a (indice IED, offset nel blocco)
  bool scomponi(uint16_t ind, uint16_t n, uint8_t& i, uint16_t& off) const {
    uint16_t pos = ind / mappa::PASSO;
    off = ind % mappa::PASSO;
    if (pos < 1 || pos > mappa::N_IED || off >= n) return false;
    i = (uint8_t)(pos - 1);
    return true;
  }
};

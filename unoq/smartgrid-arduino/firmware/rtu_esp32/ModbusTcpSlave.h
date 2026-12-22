// =====================================================================
// ModbusTcpSlave.h - gestore Modbus TCP (lato server) senza dipendenze
//
// C++ puro: nessuna funzione Arduino, cosi' si compila e si prova anche
// sul PC (vedi test/test_modbus_tcp.cpp). Riceve un frame completo
// (intestazione MBAP + PDU) e scrive la risposta in un buffer.
//
// Funzioni supportate:
//   01 Read Coils             02 Read Discrete Inputs
//   03 Read Holding Registers 04 Read Input Registers
//   05 Write Single Coil      06 Write Single Register
//   15 Write Multiple Coils   16 Write Multiple Registers
//
// Struttura di un frame Modbus TCP:
//   byte 0-1  transaction id (il client lo sceglie, il server lo ricopia)
//   byte 2-3  protocol id (sempre 0)
//   byte 4-5  lunghezza dei byte che seguono (unit id + PDU)
//   byte 6    unit id
//   byte 7    function code
//   byte 8... dati della funzione
// =====================================================================
#pragma once
#include <stdint.h>
#include <stddef.h>

namespace modbus_tcp {

// Codici di eccezione Modbus
const uint8_t OK                    = 0x00;
const uint8_t ECC_FUNZIONE          = 0x01;  // funzione non supportata
const uint8_t ECC_INDIRIZZO         = 0x02;  // indirizzo inesistente
const uint8_t ECC_VALORE            = 0x03;  // valore o quantita' non valida
const uint8_t ECC_GUASTO_DISPOSITIVO = 0x04; // comando rifiutato dal dispositivo

const size_t MAX_ADU = 260;   // dimensione massima di un frame Modbus TCP

// Il modello dati che il server espone. Ogni metodo ritorna OK oppure
// un codice di eccezione (per esempio ECC_INDIRIZZO).
class ModelloDati {
public:
  virtual ~ModelloDati() {}
  virtual uint8_t leggiCoil(uint16_t ind, bool& v)              = 0;
  virtual uint8_t leggiIngressoDiscreto(uint16_t ind, bool& v)  = 0;
  virtual uint8_t leggiHolding(uint16_t ind, uint16_t& v)       = 0;
  virtual uint8_t leggiIngresso(uint16_t ind, uint16_t& v)      = 0;
  virtual uint8_t scriviCoil(uint16_t ind, bool v)              = 0;
  virtual uint8_t scriviHolding(uint16_t ind, uint16_t v)       = 0;
};

inline uint16_t leggi16(const uint8_t* p) { return (uint16_t)((p[0] << 8) | p[1]); }
inline void     scrivi16(uint8_t* p, uint16_t v) { p[0] = v >> 8; p[1] = v & 0xFF; }

// Data l'intestazione ricevuta finora, ritorna la lunghezza totale del frame
// (0 se servono ancora byte per saperlo).
inline size_t lunghezzaFrame(const uint8_t* in, size_t len) {
  if (len < 6) return 0;
  return 6 + leggi16(in + 4);
}

// Prepara una risposta di eccezione
inline size_t eccezione(uint8_t* out, uint8_t fc, uint8_t codice) {
  out[7] = fc | 0x80;
  out[8] = codice;
  scrivi16(out + 4, 3);       // unit id + fc + codice
  return 9;
}

// Elabora un frame completo. Ritorna la lunghezza della risposta in `out`
// (buffer di almeno MAX_ADU byte), oppure 0 se il frame va scartato.
inline size_t elabora(const uint8_t* in, size_t len, uint8_t* out, ModelloDati& m) {
  if (len < 8 || len > MAX_ADU) return 0;
  if (leggi16(in + 2) != 0) return 0;              // non e' Modbus
  if (lunghezzaFrame(in, len) != len) return 0;    // lunghezza incoerente

  // Intestazione della risposta: stesso transaction id e unit id
  out[0] = in[0]; out[1] = in[1];
  out[2] = 0;     out[3] = 0;
  out[6] = in[6];
  const uint8_t fc = in[7];
  out[7] = fc;
  const uint8_t* d = in + 8;          // dati della richiesta
  const size_t   nd = len - 8;        // quanti byte di dati

  switch (fc) {
    case 0x01:
    case 0x02: {                       // lettura di bit
      if (nd != 4) return eccezione(out, fc, ECC_VALORE);
      uint16_t ini = leggi16(d), qta = leggi16(d + 2);
      if (qta < 1 || qta > 2000) return eccezione(out, fc, ECC_VALORE);
      if ((uint32_t)ini + qta > 65536UL) return eccezione(out, fc, ECC_INDIRIZZO);
      uint8_t nbyte = (qta + 7) / 8;
      out[8] = nbyte;
      for (uint8_t i = 0; i < nbyte; i++) out[9 + i] = 0;
      for (uint16_t i = 0; i < qta; i++) {
        bool v = false;
        uint8_t r = (fc == 0x01) ? m.leggiCoil(ini + i, v) : m.leggiIngressoDiscreto(ini + i, v);
        if (r != OK) return eccezione(out, fc, r);
        if (v) out[9 + i / 8] |= (1 << (i % 8));
      }
      scrivi16(out + 4, 3 + nbyte);
      return 9 + nbyte;
    }
    case 0x03:
    case 0x04: {                       // lettura di registri
      if (nd != 4) return eccezione(out, fc, ECC_VALORE);
      uint16_t ini = leggi16(d), qta = leggi16(d + 2);
      if (qta < 1 || qta > 125) return eccezione(out, fc, ECC_VALORE);
      if ((uint32_t)ini + qta > 65536UL) return eccezione(out, fc, ECC_INDIRIZZO);
      out[8] = qta * 2;
      for (uint16_t i = 0; i < qta; i++) {
        uint16_t v = 0;
        uint8_t r = (fc == 0x03) ? m.leggiHolding(ini + i, v) : m.leggiIngresso(ini + i, v);
        if (r != OK) return eccezione(out, fc, r);
        scrivi16(out + 9 + 2 * i, v);
      }
      scrivi16(out + 4, 3 + qta * 2);
      return 9 + qta * 2;
    }
    case 0x05: {                       // scrittura di un coil
      if (nd != 4) return eccezione(out, fc, ECC_VALORE);
      uint16_t ind = leggi16(d), val = leggi16(d + 2);
      if (val != 0xFF00 && val != 0x0000) return eccezione(out, fc, ECC_VALORE);
      uint8_t r = m.scriviCoil(ind, val == 0xFF00);
      if (r != OK) return eccezione(out, fc, r);
      for (int i = 0; i < 4; i++) out[8 + i] = d[i];   // eco della richiesta
      scrivi16(out + 4, 6);
      return 12;
    }
    case 0x06: {                       // scrittura di un registro
      if (nd != 4) return eccezione(out, fc, ECC_VALORE);
      uint8_t r = m.scriviHolding(leggi16(d), leggi16(d + 2));
      if (r != OK) return eccezione(out, fc, r);
      for (int i = 0; i < 4; i++) out[8 + i] = d[i];
      scrivi16(out + 4, 6);
      return 12;
    }
    case 0x0F: {                       // scrittura di piu' coil
      if (nd < 5) return eccezione(out, fc, ECC_VALORE);
      uint16_t ini = leggi16(d), qta = leggi16(d + 2);
      uint8_t nbyte = d[4];
      if (qta < 1 || qta > 1968 || nbyte != (qta + 7) / 8 || nd != 5u + nbyte)
        return eccezione(out, fc, ECC_VALORE);
      if ((uint32_t)ini + qta > 65536UL) return eccezione(out, fc, ECC_INDIRIZZO);
      for (uint16_t i = 0; i < qta; i++) {
        bool v = (d[5 + i / 8] >> (i % 8)) & 1;
        uint8_t r = m.scriviCoil(ini + i, v);
        if (r != OK) return eccezione(out, fc, r);
      }
      for (int i = 0; i < 4; i++) out[8 + i] = d[i];
      scrivi16(out + 4, 6);
      return 12;
    }
    case 0x10: {                       // scrittura di piu' registri
      if (nd < 5) return eccezione(out, fc, ECC_VALORE);
      uint16_t ini = leggi16(d), qta = leggi16(d + 2);
      uint8_t nbyte = d[4];
      if (qta < 1 || qta > 123 || nbyte != qta * 2 || nd != 5u + nbyte)
        return eccezione(out, fc, ECC_VALORE);
      if ((uint32_t)ini + qta > 65536UL) return eccezione(out, fc, ECC_INDIRIZZO);
      for (uint16_t i = 0; i < qta; i++) {
        uint8_t r = m.scriviHolding(ini + i, leggi16(d + 5 + 2 * i));
        if (r != OK) return eccezione(out, fc, r);
      }
      for (int i = 0; i < 4; i++) out[8 + i] = d[i];
      scrivi16(out + 4, 6);
      return 12;
    }
    default:
      return eccezione(out, fc, ECC_FUNZIONE);
  }
}

}  // namespace modbus_tcp

// =====================================================================
// MappaRtu.h - mappa dei dati Modbus del progetto (unica fonte di verita')
//
// Due mappe:
//   1. Mappa LOCALE di ogni IED (Modbus RTU sul bus RS-485)
//   2. Mappa AGGREGATA della RTU (Modbus TCP verso lo SCADA)
//
// Nella mappa aggregata ogni IED occupa un blocco di 100 indirizzi:
//   IED in posizione 1 -> 100..199, posizione 2 -> 200..299, posizione 3 -> 300..399
// Gli indirizzi 0..99 descrivono la RTU stessa.
// La stessa mappa e' replicata in scada/mappa.py: se cambi qui, cambia anche li'.
// =====================================================================
#pragma once
#include <stdint.h>

namespace mappa {

// ---------- Tipi di IED ----------
const uint16_t TIPO_INTERRUTTORE = 1;
const uint16_t TIPO_MISURE       = 2;
const uint16_t TIPO_SEZIONATORE  = 3;

// ---------- Posizione dell'apparato ----------
const uint16_t POS_APERTO    = 0;
const uint16_t POS_MOVIMENTO = 1;
const uint16_t POS_CHIUSO    = 2;

// ---------- Stato della comunicazione ----------
const uint16_t COMM_PERSA     = 0;
const uint16_t COMM_DEGRADATA = 1;
const uint16_t COMM_OK        = 2;

// ---------- 1. Mappa locale di ogni IED ----------
const uint16_t IED_HR_HEARTBEAT = 0;   // holding: scritto dalla RTU
const uint16_t IED_IR_MISURA_A  = 0;   // input: A0 (0-1023), "corrente"
const uint16_t IED_IR_MISURA_B  = 1;   // input: A1 (0-1023), "tensione"
const uint16_t IED_IR_HB_CONTATI = 2;  // input: heartbeat ricevuti
const uint16_t IED_IR_TIPO      = 3;   // input: tipo di IED
const uint16_t IED_IR_POSIZIONE = 4;   // input: aperto / in movimento / chiuso
const uint16_t IED_N_IR         = 5;
const uint16_t IED_DI_CHIUSO    = 0;   // discrete: apparato chiuso
const uint16_t IED_DI_SCATTO    = 1;   // discrete: protezione intervenuta (memorizzata)
const uint16_t IED_DI_COMM_OK   = 2;   // discrete: l'IED riceve heartbeat
const uint16_t IED_N_DI         = 3;
const uint16_t IED_CO_COMANDO   = 0;   // coil: 1 = chiudi, 0 = apri
const uint16_t IED_CO_RESET     = 1;   // coil: 1 = reset dello scatto
const uint16_t IED_N_CO         = 2;

// ---------- 2. Mappa aggregata della RTU ----------
const uint8_t  N_IED  = 3;
const uint16_t PASSO  = 100;
inline uint16_t base(uint8_t posizione) { return posizione * PASSO; }  // posizione 1..N_IED

// Indirizzi della RTU stessa (input register)
const uint16_t RTU_IR_UPTIME        = 0;  // secondi dall'avvio (modulo 65536)
const uint16_t RTU_IR_CICLI         = 1;  // cicli di interrogazione completati
const uint16_t RTU_IR_N_IED         = 2;  // IED configurati
const uint16_t RTU_IR_CMD_RIFIUTATI = 3;  // comandi rifiutati dagli interblocchi
const uint16_t RTU_N_IR             = 4;

// Offset dentro il blocco di ogni IED
const uint16_t IR_MISURA_A   = 0;
const uint16_t IR_MISURA_B   = 1;
const uint16_t IR_HB_CONTATI = 2;
const uint16_t IR_TIPO       = 3;
const uint16_t IR_POSIZIONE  = 4;
const uint16_t IR_STATO_COMM = 5;   // COMM_PERSA / COMM_DEGRADATA / COMM_OK
const uint16_t IR_ERRORI     = 6;   // interrogazioni fallite dall'avvio
const uint16_t N_IR          = 7;

const uint16_t DI_CHIUSO  = 0;
const uint16_t DI_SCATTO  = 1;
const uint16_t DI_COMM_OK = 2;      // vista RTU: IED raggiungibile
const uint16_t N_DI       = 3;

const uint16_t CO_COMANDO = 0;      // 1 = chiudi, 0 = apri
const uint16_t CO_RESET   = 1;      // scrivere 1 per resettare lo scatto
const uint16_t N_CO       = 2;

}  // namespace mappa

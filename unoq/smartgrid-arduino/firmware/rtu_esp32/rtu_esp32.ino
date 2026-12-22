// =====================================================================
// RTU di sottostazione su ESP32 (scheda di riferimento: WT32-ETH01)
//
//   Lato campo : master Modbus RTU su RS-485 verso 3 IED Arduino
//   Lato SCADA : server Modbus TCP sulla porta 502 (Ethernet cablata)
//   Pannello   : striscia WS2812, un LED per IED + un LED per lo SCADA
//
// Architettura software (come in una RTU vera, in piccolo):
//   - task "campo" sul core 0: interroga gli IED ogni 500 ms, inoltra i comandi
//   - loop() sul core 1: serve lo SCADA e aggiorna i LED
//   - LogicaRtu: stato condiviso, protetto da un mutex
//
// LED IED : verde = ok (lampo a ogni risposta), giallo = degradata, rosso = persa
// LED SCADA: verde = lo SCADA interroga, rosso = SCADA silente da 5 s,
//            rosso lampeggiante = cavo Ethernet scollegato
//
// Richiede: core Arduino-ESP32 3.x, librerie ModbusMaster (Doc Walker)
// e Adafruit NeoPixel. I file MappaRtu.h, ModbusTcpSlave.h e LogicaRtu.h
// devono stare nella stessa cartella dello sketch.
// =====================================================================

#include <ETH.h>
#include <Network.h>
#include <ModbusMaster.h>
#include <Adafruit_NeoPixel.h>
#include "MappaRtu.h"
#include "ModbusTcpSlave.h"
#include "LogicaRtu.h"

// ---------------- Rete (adatta al tuo piano di indirizzamento) ----------------
const IPAddress IP_RTU (10, 50, 1, 10);
const IPAddress GATEWAY(10, 50, 1, 1);
const IPAddress SUBNET (255, 255, 255, 0);
const uint16_t  PORTA_MODBUS = 502;

// ---------------- Ethernet della WT32-ETH01 (chip LAN8720) ----------------
#define ETH_TIPO   ETH_PHY_LAN8720
#define ETH_CLOCK  ETH_CLOCK_GPIO0_IN
const int ETH_INDIRIZZO_PHY = 1;
const int ETH_PIN_MDC       = 23;
const int ETH_PIN_MDIO      = 18;
const int ETH_PIN_POWER     = 16;

// ---------------- Pin liberi della WT32-ETH01 ----------------
const int  PIN_RX2 = 5;     // RO del modulo RS-485
const int  PIN_TX2 = 17;    // DI del modulo RS-485
const int  PIN_DE  = 4;     // DE + RE uniti
const int  PIN_LED = 14;    // DIN della striscia WS2812
const long BAUD    = 19200;

// ---------------- Campo ----------------
const uint8_t  ID_IED[mappa::N_IED] = {1, 2, 3};   // posizioni 1, 2, 3 nella mappa aggregata
const char*    NOME_IED[mappa::N_IED] = {"IED 1", "IED 2", "IED 3"};
const uint32_t PERIODO_POLL_MS  = 500;
const uint32_t LAMPO_MS         = 40;
const uint32_t TIMEOUT_SCADA_MS = 5000;
const uint8_t  LED_SCADA        = mappa::N_IED;

// ---------------- Oggetti globali ----------------
LogicaRtu         logica;
SemaphoreHandle_t lucchetto;
ModbusMaster      nodo[mappa::N_IED];
Adafruit_NeoPixel led(mappa::N_IED + 1, PIN_LED, NEO_GRB + NEO_KHZ800);
NetworkServer     server(PORTA_MODBUS);
NetworkClient     scada;

uint8_t  bufIn[modbus_tcp::MAX_ADU];
uint8_t  bufOut[modbus_tcp::MAX_ADU];
size_t   nIn = 0;
uint32_t ultimoScadaMs = 0;
bool     scadaMaiVisto = true;
volatile bool linkEthernet = false;

void blocca()  { xSemaphoreTake(lucchetto, portMAX_DELAY); }
void sblocca() { xSemaphoreGive(lucchetto); }
void preTx()   { digitalWrite(PIN_DE, HIGH); }
void postTx()  { digitalWrite(PIN_DE, LOW); }

// =====================================================================
// Rete
// =====================================================================
void suEventoRete(arduino_event_id_t evento) {
  switch (evento) {
    case ARDUINO_EVENT_ETH_CONNECTED:
      linkEthernet = true;
      Serial.println("Ethernet: link attivo");
      break;
    case ARDUINO_EVENT_ETH_GOT_IP:
      Serial.print("Ethernet: indirizzo ");
      Serial.println(ETH.localIP());
      break;
    case ARDUINO_EVENT_ETH_DISCONNECTED:
    case ARDUINO_EVENT_ETH_STOP:
      linkEthernet = false;
      Serial.println("Ethernet: link perso");
      break;
    default:
      break;
  }
}

// =====================================================================
// Task di campo: interroga gli IED (core 0)
// =====================================================================
void interrogaIed(uint8_t i, uint16_t heartbeat) {
  ModbusMaster& n = nodo[i];

  // Copia dei comandi pendenti, sotto lucchetto
  blocca();
  bool inviaReset   = logica.ied[i].resetPendente;
  bool inviaComando = logica.ied[i].comandoPendente;
  bool valore       = logica.ied[i].comandoChiudi;
  sblocca();

  bool ok = true;

  // 1. Reset dello scatto
  if (inviaReset) {
    ok = n.writeSingleCoil(mappa::IED_CO_RESET, 1) == n.ku8MBSuccess;
    if (ok) { blocca(); logica.ied[i].resetPendente = false; sblocca(); }
  }

  // 2. Comando di manovra
  if (ok && inviaComando) {
    ok = n.writeSingleCoil(mappa::IED_CO_COMANDO, valore ? 1 : 0) == n.ku8MBSuccess;
    if (ok) {
      blocca();
      if (logica.ied[i].comandoChiudi == valore) logica.ied[i].comandoPendente = false;
      sblocca();
    }
  }

  // 3. Heartbeat: dice all'IED che la RTU e' viva
  if (ok) ok = n.writeSingleRegister(mappa::IED_HR_HEARTBEAT, heartbeat) == n.ku8MBSuccess;

  // 4. Letture
  uint16_t ir[mappa::IED_N_IR] = {0};
  bool     di[mappa::IED_N_DI] = {false};
  if (ok) {
    ok = n.readInputRegisters(0, mappa::IED_N_IR) == n.ku8MBSuccess;
    if (ok) for (uint8_t k = 0; k < mappa::IED_N_IR; k++) ir[k] = n.getResponseBuffer(k);
  }
  if (ok) {
    ok = n.readDiscreteInputs(0, mappa::IED_N_DI) == n.ku8MBSuccess;
    if (ok) {
      uint16_t bit = n.getResponseBuffer(0);
      for (uint8_t k = 0; k < mappa::IED_N_DI; k++) di[k] = (bit >> k) & 1;
    }
  }

  blocca();
  if (ok) logica.aggiornaDaIed(i, ir, di, millis());
  else    logica.registraFallimento(i);
  sblocca();
}

void taskCampo(void*) {
  uint16_t heartbeat = 0;
  for (;;) {
    uint32_t inizio = millis();
    heartbeat++;
    for (uint8_t i = 0; i < mappa::N_IED; i++) interrogaIed(i, heartbeat);
    blocca(); logica.cicli++; sblocca();

    uint32_t durata = millis() - inizio;
    vTaskDelay(pdMS_TO_TICKS(durata < PERIODO_POLL_MS ? PERIODO_POLL_MS - durata : 1));
  }
}

// =====================================================================
// Lato SCADA: server Modbus TCP (core 1)
// =====================================================================
void gestisciScada() {
  // Una sola sessione alla volta: una nuova connessione sostituisce la vecchia
  NetworkClient nuovo = server.accept();
  if (nuovo) {
    if (scada) scada.stop();
    scada = nuovo;
    nIn = 0;
    Serial.print("SCADA collegato da ");
    Serial.println(scada.remoteIP());
  }
  if (!scada || !scada.connected()) return;

  while (scada.available() && nIn < modbus_tcp::MAX_ADU) {
    bufIn[nIn++] = scada.read();
    size_t attesi = modbus_tcp::lunghezzaFrame(bufIn, nIn);
    if (attesi && (attesi < 8 || attesi > modbus_tcp::MAX_ADU)) {   // frame impossibile
      scada.stop();
      nIn = 0;
      return;
    }
    if (attesi && nIn == attesi) {
      blocca();
      logica.adessoMs = millis();
      size_t nOut = modbus_tcp::elabora(bufIn, nIn, bufOut, logica);
      sblocca();
      if (nOut) {
        scada.write(bufOut, nOut);
        ultimoScadaMs = millis();
        scadaMaiVisto = false;
      }
      nIn = 0;
    }
  }
}

// =====================================================================
// Pannello LED
// =====================================================================
uint16_t statoPrec[mappa::N_IED + 1];

void aggiornaLed() {
  uint32_t ora = millis();
  const uint32_t VERDE = led.Color(0, 160, 0), GIALLO = led.Color(160, 110, 0), ROSSO = led.Color(160, 0, 0);

  blocca();
  logica.adessoMs = ora;
  for (uint8_t i = 0; i < mappa::N_IED; i++) {
    uint16_t s = logica.statoComunicazione(i);
    uint32_t colore = (s == mappa::COMM_OK) ? VERDE : (s == mappa::COMM_DEGRADATA) ? GIALLO : ROSSO;
    if (s == mappa::COMM_OK && ora - logica.ied[i].ultimoOkMs < LAMPO_MS) colore = 0;   // lampo
    led.setPixelColor(i, colore);
    if (s != statoPrec[i]) {
      const char* t = (s == mappa::COMM_OK) ? "OK" : (s == mappa::COMM_DEGRADATA) ? "DEGRADATA" : "PERSA";
      Serial.printf("[%lu ms] %s: comunicazione %s\n", (unsigned long)ora, NOME_IED[i], t);
      statoPrec[i] = s;
    }
  }
  sblocca();

  // LED dello SCADA
  uint32_t coloreScada;
  if (!linkEthernet)                                            coloreScada = ((ora / 250) % 2) ? ROSSO : 0;
  else if (!scadaMaiVisto && ora - ultimoScadaMs < TIMEOUT_SCADA_MS) coloreScada = VERDE;
  else                                                          coloreScada = ROSSO;
  led.setPixelColor(LED_SCADA, coloreScada);
  led.show();
}

// =====================================================================
void setup() {
  Serial.begin(115200);
  lucchetto = xSemaphoreCreateMutex();
  logica.configura(ID_IED);

  // Prova lampade: tutto bianco per mezzo secondo
  led.begin();
  led.setBrightness(40);
  for (uint8_t i = 0; i <= mappa::N_IED; i++) led.setPixelColor(i, led.Color(120, 120, 120));
  led.show();
  delay(500);

  // Bus RS-485
  pinMode(PIN_DE, OUTPUT);
  postTx();
  Serial2.begin(BAUD, SERIAL_8N1, PIN_RX2, PIN_TX2);
  for (uint8_t i = 0; i < mappa::N_IED; i++) {
    nodo[i].begin(ID_IED[i], Serial2);
    nodo[i].preTransmission(preTx);
    nodo[i].postTransmission(postTx);
  }

  // Ethernet con indirizzo statico
  Network.onEvent(suEventoRete);
  ETH.begin(ETH_TIPO, ETH_INDIRIZZO_PHY, ETH_PIN_MDC, ETH_PIN_MDIO, ETH_PIN_POWER, ETH_CLOCK);
  ETH.config(IP_RTU, GATEWAY, SUBNET);
  server.begin();

  // Task di campo sul core 0
  xTaskCreatePinnedToCore(taskCampo, "campo", 4096, nullptr, 1, nullptr, 0);
  Serial.println("RTU avviata");
}

void loop() {
  gestisciScada();
  aggiornaLed();
  delay(2);
}

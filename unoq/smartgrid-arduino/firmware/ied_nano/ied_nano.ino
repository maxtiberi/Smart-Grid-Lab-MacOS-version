// =====================================================================
// IED su Arduino Nano - slave Modbus RTU (uno sketch per tutti e tre gli IED)
//
// Prima di caricare imposta ID_SLAVE e TIPO:
//   IED 1 -> ID_SLAVE 1, TIPO_INTERRUTTORE
//   IED 2 -> ID_SLAVE 2, TIPO_MISURE
//   IED 3 -> ID_SLAVE 3, TIPO_SEZIONATORE
//
// Cosa fa:
//   - espone misure e stati alla RTU (mappa sotto, uguale a MappaRtu.h)
//   - esegue i comandi della RTU (relè dell'interruttore, servo del sezionatore)
//   - protezione locale: sovracorrente su A0 oltre soglia o pulsante "guasto"
//     -> scatto memorizzato; l'interruttore si apre da solo e resta bloccato
//        finche' la RTU non manda il reset (e la causa e' sparita)
//   - LED comunicazione: verde = heartbeat dalla RTU (lampo a ogni scambio),
//     rosso = nessun heartbeat da 5 s; LED ambra = scatto presente
//
// Libreria: ModbusRTUSlave di C. M. Bulliner (Library Manager), 2.x o 3.x
//
// Mappa Modbus locale:
//   Coil 0      comando: 1 = chiudi, 0 = apri
//   Coil 1      reset scatto (scrivere 1)
//   Discrete 0  apparato chiuso
//   Discrete 1  scatto protezione (memorizzato)
//   Discrete 2  comunicazione ok (heartbeat recente)
//   Holding 0   heartbeat scritto dalla RTU
//   Input 0     misura A (A0, 0-1023) "corrente"
//   Input 1     misura B (A1, 0-1023) "tensione"
//   Input 2     heartbeat ricevuti
//   Input 3     tipo IED (1 interruttore, 2 misure, 3 sezionatore)
//   Input 4     posizione (0 aperto, 1 in movimento, 2 chiuso)
//
// Pin:
//   D0/D1  RX/TX verso MAX485 (RO/DI)   D2  DE+RE del MAX485
//   D3     pulsante "guasto" verso GND  D4  contatto ausiliario relè (feedback) verso GND
//   D5     LED ambra scatto             D6  LED verde      D7  LED rosso
//   D8     ingresso del modulo relè     D9  segnale del servo (sezionatore)
//   A0     potenziometro "corrente"     A1  potenziometro "tensione"
//
// NB: Modbus usa la seriale hardware (D0/D1), la stessa dell'USB.
//     Scollega il modulo MAX485 mentre carichi lo sketch.
// =====================================================================

#include <ModbusRTUSlave.h>
#include <Servo.h>

// ---------------- Configurazione di questo IED ----------------
const uint16_t TIPO_INTERRUTTORE = 1, TIPO_MISURE = 2, TIPO_SEZIONATORE = 3;

const uint8_t  ID_SLAVE = 1;
const uint16_t TIPO     = TIPO_INTERRUTTORE;

const bool     FEEDBACK_DA_CONTATTO = true;   // interruttore: stato letto dal contatto su D4
const bool     RELE_ATTIVO_BASSO    = true;   // quasi tutti i moduli relè per Arduino lo sono
const uint16_t SOGLIA_SOVRACORRENTE = 900;    // su 1023
const unsigned long TEMPO_CORSA_MS  = 1500;   // sezionatore: tempo di manovra simulato
const unsigned long TIMEOUT_MS      = 5000;
const unsigned long LAMPO_MS        = 40;
const long     BAUD                 = 19200;

// ---------------- Pin ----------------
const uint8_t PIN_DE = 2, PIN_GUASTO = 3, PIN_FEEDBACK = 4;
const uint8_t PIN_LED_SCATTO = 5, PIN_VERDE = 6, PIN_ROSSO = 7;
const uint8_t PIN_RELE = 8, PIN_SERVO = 9;
const uint8_t PIN_MISURA_A = A0, PIN_MISURA_B = A1;

// ---------------- Mappa Modbus ----------------
const uint16_t POS_APERTO = 0, POS_MOVIMENTO = 1, POS_CHIUSO = 2;
bool     coil[2];       // [0] comando, [1] reset
bool     discreti[3];   // [0] chiuso, [1] scatto, [2] comunicazione ok
uint16_t holding[1];    // [0] heartbeat
uint16_t ingresso[5];   // [0] misura A, [1] misura B, [2] heartbeat contati, [3] tipo, [4] posizione

ModbusRTUSlave modbus(Serial, PIN_DE);
Servo servo;

// ---------------- Stato interno ----------------
uint16_t      ultimoHeartbeat = 0;
unsigned long ultimoScambio   = 0;
bool          maiVisto        = true;
bool          scatto          = false;
uint16_t      posizione       = POS_APERTO;
bool          obiettivoChiuso = false;   // sezionatore: dove sta andando
unsigned long inizioCorsa     = 0;

void scriviRele(bool eccitato) {
  bool livello = RELE_ATTIVO_BASSO ? !eccitato : eccitato;
  digitalWrite(PIN_RELE, livello ? HIGH : LOW);
}

void setup() {
  // Relè diseccitato prima di configurare il pin come uscita: niente scatti all'avvio
  scriviRele(false);
  pinMode(PIN_RELE, OUTPUT);

  pinMode(PIN_VERDE, OUTPUT);
  pinMode(PIN_ROSSO, OUTPUT);
  pinMode(PIN_LED_SCATTO, OUTPUT);
  pinMode(PIN_GUASTO, INPUT_PULLUP);
  pinMode(PIN_FEEDBACK, INPUT_PULLUP);

  if (TIPO == TIPO_SEZIONATORE) {
    servo.attach(PIN_SERVO);
    servo.write(0);                 // sezionatore aperto all'avvio
  }

  // Prova lampade
  digitalWrite(PIN_VERDE, HIGH);
  digitalWrite(PIN_ROSSO, HIGH);
  digitalWrite(PIN_LED_SCATTO, HIGH);
  delay(500);
  digitalWrite(PIN_LED_SCATTO, LOW);

  ingresso[3] = TIPO;

  modbus.configureCoils(coil, 2);
  modbus.configureDiscreteInputs(discreti, 3);
  modbus.configureHoldingRegisters(holding, 1);
  modbus.configureInputRegisters(ingresso, 5);
  Serial.begin(BAUD);
  modbus.begin(ID_SLAVE, BAUD);
}

void loop() {
  // 1. Serve le richieste della RTU (aggiorna coil e holding se la RTU scrive)
  modbus.poll();

  // 2. Heartbeat: la RTU e' viva?
  if (holding[0] != ultimoHeartbeat) {
    ultimoHeartbeat = holding[0];
    ultimoScambio   = millis();
    maiVisto        = false;
    ingresso[2]++;
  }
  bool commOk = !maiVisto && (millis() - ultimoScambio < TIMEOUT_MS);

  // 3. Misure
  ingresso[0] = analogRead(PIN_MISURA_A);
  ingresso[1] = analogRead(PIN_MISURA_B);

  // 4. Reset dello scatto richiesto dalla RTU
  if (coil[1]) {
    scatto  = false;
    coil[1] = false;
  }

  // 5. Protezione locale
  bool sovracorrente = ingresso[0] > SOGLIA_SOVRACORRENTE;
  bool pulsante      = digitalRead(PIN_GUASTO) == LOW;
  if (TIPO == TIPO_INTERRUTTORE) {
    // la corrente scorre solo se l'interruttore e' chiuso
    if ((sovracorrente && posizione == POS_CHIUSO) || pulsante) scatto = true;
    if (scatto) coil[0] = false;    // apertura immediata e blocco della richiusura
  } else if (TIPO == TIPO_MISURE) {
    if (sovracorrente || pulsante) scatto = true;   // solo allarme
  }

  // 6. Attuazione
  if (TIPO == TIPO_INTERRUTTORE) {
    scriviRele(coil[0]);
    bool chiuso = FEEDBACK_DA_CONTATTO ? (digitalRead(PIN_FEEDBACK) == LOW) : coil[0];
    posizione = chiuso ? POS_CHIUSO : POS_APERTO;
  } else if (TIPO == TIPO_SEZIONATORE) {
    if (coil[0] != obiettivoChiuso || (posizione != POS_MOVIMENTO &&
        (posizione == POS_CHIUSO) != coil[0])) {
      obiettivoChiuso = coil[0];
      servo.write(obiettivoChiuso ? 90 : 0);
      posizione   = POS_MOVIMENTO;
      inizioCorsa = millis();
    }
    if (posizione == POS_MOVIMENTO && millis() - inizioCorsa >= TEMPO_CORSA_MS) {
      posizione = obiettivoChiuso ? POS_CHIUSO : POS_APERTO;
    }
  } else {
    posizione = POS_APERTO;          // l'IED di misura non manovra nulla
  }

  // 7. Dati esposti
  ingresso[4] = posizione;
  discreti[0] = (posizione == POS_CHIUSO);
  discreti[1] = scatto;
  discreti[2] = commOk;

  // 8. LED
  if (commOk) {
    digitalWrite(PIN_ROSSO, LOW);
    digitalWrite(PIN_VERDE, (millis() - ultimoScambio < LAMPO_MS) ? LOW : HIGH);
  } else {
    digitalWrite(PIN_VERDE, LOW);
    digitalWrite(PIN_ROSSO, HIGH);
  }
  digitalWrite(PIN_LED_SCATTO, scatto ? HIGH : LOW);
}

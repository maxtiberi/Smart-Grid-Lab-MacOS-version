// =====================================================================
// RTU su Arduino UNO Q - sketch del microcontrollore (STM32U585)
// Display e-ink Waveshare 4,2" e-Paper Module V2 (SSD1683, 400 x 300, B/N)
//
// Divisione dei compiti:
//   Linux (display_eink.py) disegna la pagina e la manda qui a blocchi
//   attraverso arduino-router; questo sketch tiene il frame in RAM e lo
//   scrive sul display con GxEPD2. Lo sketch non sa nulla di Modbus.
//
// Funzioni offerte a Linux (Bridge):
//   epd_blocco(offset, byte[])  copia fino a 128 byte nel frame, ritorna true
//   epd_mostra(completo)        aggiorna il display: completo = refresh pieno
//                               (lampeggia, toglie le ombre), altrimenti parziale
//   epd_info()                  "larghezza x altezza, aggiornamenti"
//
// Formato del frame: 400 x 300 pixel, 1 bit per pixel, riga per riga,
// bit piu' significativo a sinistra, 1 = nero (come drawBitmap di Adafruit GFX).
//
// Librerie (Library Manager / App Lab): Arduino_RouterBridge, GxEPD2
// (porta con se' Adafruit GFX). La compilazione di GxEPD2 sul core Zephyr
// della UNO Q e' da verificare al primo caricamento.
//
// Collegamenti (cavo a 8 o 9 fili del modulo Waveshare):
//   VCC  -> 3V3          GND -> GND
//   DIN  -> D11 (MOSI)   CLK -> D13 (SCK)
//   CS   -> D9           DC  -> D6
//   RST  -> D5           BUSY-> D4
//   PWR  -> 3V3 (solo sulle revisioni del modulo che hanno questo pin)
// D11 e D13 sono condivisi con il controller 10BASE-T1S dello SPE Shield, che
// in questo progetto non usiamo: il suo CS (D10) resta alto, cosi' non risponde.
// D0/D1 (UART) e D7/D8 (direzione RS-485) restano liberi per lo shield.
// =====================================================================

#include <Arduino_RouterBridge.h>
#include <GxEPD2_BW.h>

const int PIN_EPD_CS = 9;
const int PIN_EPD_DC = 6;
const int PIN_EPD_RST = 5;
const int PIN_EPD_BUSY = 4;
const int PIN_CS_T1S = 10;          // CS del LAN8651 sullo SPE Shield: tenuto alto

const uint16_t LARGHEZZA = 400;
const uint16_t ALTEZZA = 300;
const size_t BYTE_FRAME = (size_t)LARGHEZZA * ALTEZZA / 8;   // 15000 byte
const size_t BLOCCO_MAX = 128;

GxEPD2_BW<GxEPD2_420_GDEY042T81, GxEPD2_420_GDEY042T81::HEIGHT>
    display(GxEPD2_420_GDEY042T81(PIN_EPD_CS, PIN_EPD_DC, PIN_EPD_RST, PIN_EPD_BUSY));

uint8_t frame[BYTE_FRAME];
uint32_t aggiornamenti = 0;

bool epd_blocco(uint32_t offset, std::vector<uint8_t> dati) {
  if (dati.size() > BLOCCO_MAX || offset + dati.size() > BYTE_FRAME) return false;
  memcpy(frame + offset, dati.data(), dati.size());
  return true;
}

bool epd_mostra(bool completo) {
  if (completo) {
    display.setFullWindow();
  } else {
    display.setPartialWindow(0, 0, LARGHEZZA, ALTEZZA);
  }
  display.firstPage();
  do {
    display.fillScreen(GxEPD_WHITE);
    display.drawBitmap(0, 0, frame, LARGHEZZA, ALTEZZA, GxEPD_BLACK);
  } while (display.nextPage());
  display.hibernate();               // a riposo il pannello non consuma e non si stressa
  aggiornamenti++;
  return true;
}

String epd_info() {
  return String(LARGHEZZA) + "x" + String(ALTEZZA) + ", aggiornamenti " + String(aggiornamenti);
}

void schermata_avvio() {
  display.setFullWindow();
  display.firstPage();
  do {
    display.fillScreen(GxEPD_WHITE);
    display.setTextColor(GxEPD_BLACK);
    display.setTextSize(2);
    display.setCursor(20, 130);
    display.print("RTU: avvio in corso");
    display.setTextSize(1);
    display.setCursor(20, 160);
    display.print("in attesa di display_eink.py sul lato Linux");
  } while (display.nextPage());
  display.hibernate();
}

void setup() {
  pinMode(PIN_CS_T1S, OUTPUT);
  digitalWrite(PIN_CS_T1S, HIGH);

  display.init(0, true, 2, false);   // niente seriale di debug, reset con impulso da 2 ms
  memset(frame, 0, sizeof(frame));
  schermata_avvio();

  Bridge.begin();                    // ritorna quando arduino-router e' pronto
  // provide_safe: le funzioni girano tra un giro e l'altro di loop(), non in un
  // thread a parte, quindi SPI e GxEPD2 non vengono mai usati da due punti insieme
  Bridge.provide_safe("epd_blocco", epd_blocco);
  Bridge.provide_safe("epd_mostra", epd_mostra);
  Bridge.provide_safe("epd_info", epd_info);
}

void loop() {
  delay(5);
}

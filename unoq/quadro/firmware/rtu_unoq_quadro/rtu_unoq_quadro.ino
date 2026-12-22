// =====================================================================
// RTU sulla UNO Q - quadro elettrico simulato (versione a due RTU, senza IED)
//
// Riceve lo stato da scada/rtu_quadro.py (lato Linux) via Bridge:
//   "stato_quadro"  "RTU1|192.168.200.20|1|T|3|14:05 CHIUDI 192.168.1.61"
//   nome | ip | scada (1/0) | quadro (T in tensione, S sezionato) | comandi | ultimo
//
// Modulino Pixels (le sole luci si vedono dalla finestra del coperchio):
//   LED 0..5  quadro: ROSSO fisso = IN TENSIONE (pericolo)
//                     VERDE fisso = SEZIONATO (l'operatore puo' lavorare)
//             giallo lampeggiante per 1,5 s a ogni manovra
//   LED 6     spento (separa il quadro dalla comunicazione)
//   LED 7     SCADA: verde = collegato, rosso lampeggiante = comunicazione persa
//   tutti spenti e LED 0 blu lampeggiante = rtu_quadro.py non manda piu' dati
//
// OLED 0.96" SSD1306 (HW-239): nome e IP, stato del quadro in grande,
// SCADA, ultimo comando ricevuto.
//
// Note verificate sul banco (19/12/2026): Qwiic = Wire1, Modulino.begin(Wire1),
// Pixels 0x36 e OLED 0x3C su Wire1, driver OLED minimo qui sotto (le librerie
// Adafruit SSD1306 non scrivono sullo schermo della UNO Q), prima l'OLED poi il Modulino.
//
// Librerie: Arduino_Modulino, Arduino_RouterBridge, Adafruit GFX Library
// =====================================================================
#include <Arduino_RouterBridge.h>
#include <Arduino_Modulino.h>
#include <Wire.h>
#include <Adafruit_GFX.h>

class OledSSD1306 : public Adafruit_GFX {
public:
  OledSSD1306(TwoWire* bus, uint8_t indirizzo)
    : Adafruit_GFX(128, 64), bus(bus), indirizzo(indirizzo) {}
  int errori = 0;

  void begin() {
    const uint8_t init[] = {
      0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40,
      0x8D, 0x14,                 // pompa di carica accesa
      0x20, 0x00, 0xA1, 0xC8, 0xDA, 0x12, 0x81, 0xCF,
      0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0x2E, 0xAF
    };
    for (uint8_t c : init) comando(c);
    pulisci();
    mostra();
  }
  void drawPixel(int16_t x, int16_t y, uint16_t c) override {
    if (x < 0 || x >= 128 || y < 0 || y >= 64) return;
    uint8_t& b = buffer[x + (y / 8) * 128];
    if (c) b |= (1 << (y & 7)); else b &= ~(1 << (y & 7));
  }
  void pulisci() { memset(buffer, 0, sizeof(buffer)); }
  void mostra() {
    comando(0x21); comando(0); comando(127);
    comando(0x22); comando(0); comando(7);
    for (int i = 0; i < 1024; i += 16) {
      bus->beginTransmission(indirizzo);
      bus->write(0x40);
      bus->write(&buffer[i], 16);
      if (bus->endTransmission() != 0) errori++;
    }
  }
private:
  void comando(uint8_t c) {
    bus->beginTransmission(indirizzo);
    bus->write(0x00);
    bus->write(c);
    if (bus->endTransmission() != 0) errori++;
  }
  TwoWire* bus;
  uint8_t indirizzo;
  uint8_t buffer[1024];
};

const uint16_t BIANCO = 1, NERO = 0;

ModulinoPixels pixels;
OledSSD1306 oled(&Wire1, 0x3C);

const int LUCE = 25;                       // 0..100: le luci dietro al coperchio
ModulinoColor SPENTO(0, 0, 0);
ModulinoColor VERDE(0, 255, 0);
ModulinoColor ROSSO(255, 0, 0);
ModulinoColor GIALLO(255, 140, 0);
ModulinoColor BLU(0, 60, 255);
const int PRIMO_QUADRO = 0, ULTIMO_QUADRO = 5, LED_SCADA = 7;
const unsigned long DATI_FERMI_MS = 6000, MANOVRA_MS = 1500;

String nome = "RTU", ip = "-", ultimo = "-", comandi = "0";
bool scada = false;
char quadro = '?';                         // T in tensione, S sezionato
unsigned long ultimoMessaggio = 0, manovraFino = 0;
int messaggi = 0;
bool cambiato = true;

String campo(const String& s, int n, char sep) {
  int inizio = 0;
  for (int k = 0; k < n; k++) {
    inizio = s.indexOf(sep, inizio);
    if (inizio < 0) return "";
    inizio++;
  }
  int fine = s.indexOf(sep, inizio);
  return fine < 0 ? s.substring(inizio) : s.substring(inizio, fine);
}

// chiamata da Linux: true se il messaggio e' valido
bool stato_quadro(String m) {
  String q = campo(m, 3, '|');
  if (q.length() == 0) return false;
  char nuovo = q.charAt(0);
  if (messaggi > 0 && nuovo != quadro) {
    manovraFino = millis() + MANOVRA_MS;
    Monitor.println(nuovo == 'T' ? "manovra: CHIUSO, quadro IN TENSIONE"
                                 : "manovra: APERTO, quadro SEZIONATO");
  }
  quadro = nuovo;
  nome = campo(m, 0, '|');
  ip = campo(m, 1, '|');
  scada = campo(m, 2, '|') == "1";
  comandi = campo(m, 4, '|');
  ultimo = campo(m, 5, '|');
  ultimoMessaggio = millis();
  messaggi++;
  cambiato = true;
  return true;
}

bool datiFermi() {
  return messaggi == 0 || millis() - ultimoMessaggio > DATI_FERMI_MS;
}

// ---------- LED ----------
void aggiornaLed() {
  unsigned long t = millis();
  bool lampo = (t / 250) % 2;
  for (int i = 0; i < 8; i++) pixels.set(i, SPENTO, 0);
  if (datiFermi()) {
    if ((t / 500) % 2) pixels.set(0, BLU, LUCE);
  } else {
    ModulinoColor c = quadro == 'T' ? ROSSO : (quadro == 'S' ? VERDE : GIALLO);
    bool acceso = true;
    if (t < manovraFino) { c = GIALLO; acceso = lampo; }
    for (int i = PRIMO_QUADRO; i <= ULTIMO_QUADRO; i++)
      if (acceso) pixels.set(i, c, LUCE);
    if (scada)      pixels.set(LED_SCADA, VERDE, LUCE);
    else if (lampo) pixels.set(LED_SCADA, ROSSO, LUCE);
  }
  pixels.show();
}

// ---------- OLED ----------
void centrato(int y, const String& s, int dim) {
  oled.setTextSize(dim);
  oled.setCursor((128 - (int)s.length() * 6 * dim) / 2, y);
  oled.print(s);
  oled.setTextSize(1);
}

void disegnaOled() {
  oled.pulisci();
  oled.setTextColor(NERO);
  oled.fillRect(0, 0, 128, 11, BIANCO);
  oled.setCursor(2, 2);
  oled.print(nome);
  oled.setCursor(128 - ip.length() * 6 - 2, 2);
  oled.print(ip);

  if (messaggi == 0) {
    oled.setTextColor(BIANCO);
    centrato(24, "in attesa di", 1);
    centrato(36, "rtu_quadro.py", 1);
    oled.mostra();
    return;
  }

  // stato del quadro in grande: in tensione in negativo (pericolo)
  bool tensione = quadro == 'T';
  if (tensione) {
    oled.fillRect(0, 14, 128, 26, BIANCO);
    oled.setTextColor(NERO);
  } else {
    oled.drawRect(0, 14, 128, 26, BIANCO);
    oled.setTextColor(BIANCO);
  }
  centrato(16, tensione ? "TENSIONE" : (quadro == 'S' ? "SEZIONATO" : "IGNOTO"), 2);
  centrato(31, tensione ? "PERICOLO: NON OPERARE" : "LAVORI CONSENTITI", 1);

  oled.setTextColor(BIANCO);
  oled.setCursor(0, 43);
  oled.print("SCADA ");
  oled.print(datiFermi() ? "?" : (scada ? "OK" : "PERSO"));
  String n = "cmd " + comandi;
  oled.setCursor(128 - n.length() * 6, 43);
  oled.print(n);

  oled.drawLine(0, 52, 127, 52, BIANCO);
  oled.setCursor(0, 55);
  if (datiFermi()) {
    oled.fillRect(0, 54, 128, 10, BIANCO);
    oled.setTextColor(NERO);
    oled.setCursor(2, 55);
    oled.print("DATI FERMI");
  } else {
    oled.print(ultimo.substring(0, 21));
  }
  oled.mostra();
}

void setup() {
  Bridge.begin();
  Monitor.begin();
  Wire1.begin();
  delay(500);
  oled.begin();                     // prima l'OLED...
  Modulino.begin(Wire1);            // ...poi il Modulino
  pixels.begin();
  disegnaOled();
  Bridge.provide_safe("stato_quadro", stato_quadro);
}

void loop() {
  static unsigned long ultimoOled = 0;
  static bool fermoPrec = false;
  aggiornaLed();
  bool fermo = datiFermi();
  if (cambiato || fermo != fermoPrec || millis() - ultimoOled >= 1000) {
    disegnaOled();
    ultimoOled = millis();
    cambiato = false;
    if (fermo != fermoPrec) {
      Monitor.println(fermo ? "dati fermi" : "dati aggiornati da rtu_quadro.py");
      fermoPrec = fermo;
    }
  }
  delay(20);
}

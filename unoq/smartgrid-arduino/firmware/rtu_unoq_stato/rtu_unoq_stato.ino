// =====================================================================
// RTU sulla UNO Q - sketch del microcontrollore: LED di stato e OLED
//
// Riceve lo stato vero da rtu.py (lato Linux) attraverso scada/ponte_led.py:
//   Bridge "stato_rtu"  "RTU A|10.50.1.10|1|1234|1,I,2,C|3,S,0,?"
//   nome | ip | scada | cicli | per ogni IED: id,tipo,comunicazione,apparato
//
// LED (Modulino Pixels): LED 0 e 1 = IED nell'ordine di rtu.json, LED 7 = SCADA
//   verde con un lampo a ogni ciclo nuovo = OK, giallo = degradata, rosso = persa
//   LED 6 blu lampeggiante = dati fermi (rtu.py o il ponte non aggiornano)
//
// Note verificate sul banco (19/12/2026):
//  - il connettore Qwiic della UNO Q e' Wire1: Modulino.begin(Wire1)
//  - Pixels a 0x36, OLED HW-239 (SSD1306) a 0x3C, entrambi su Wire1
//  - le librerie Adafruit SSD1306 / SH110X non scrivono sullo schermo:
//    serve il driver minimo qui sotto, che non cambia la velocita' del bus
//  - l'OLED si avvia prima del Modulino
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

const int N_LED = 8;
const int LUCE = 20;
ModulinoColor SPENTO(0, 0, 0);
ModulinoColor VERDE(0, 255, 0);
ModulinoColor GIALLO(255, 140, 0);
ModulinoColor ROSSO(255, 0, 0);
ModulinoColor BLU(0, 60, 255);
const int LED_SCADA = 7, LED_FERMO = 6;
const unsigned long DATI_FERMI_MS = 6000;

// ---------- stato ricevuto da Linux ----------
struct Ied {
  int id = 0;
  char tipo = '?';        // I interruttore, S sezionatore, M misure
  int comm = 0;           // 2 OK, 1 degradata, 0 persa
  char app = '?';         // C chiuso, A aperto, T scattato, ? ignoto
};
const int MAX_IED = 6;
Ied ied[MAX_IED];
int nIed = 0;
String nome = "RTU";
String ip = "-";
bool scada = false;
String cicli = "";
unsigned long ultimoMessaggio = 0;     // millis dell'ultima chiamata dal ponte
unsigned long ultimoCiclo = 0;         // millis dell'ultimo cambio di "cicli"
unsigned long lampoFino = 0;           // lampo di attivita' sui LED verdi
int messaggi = 0;
bool cambiato = true;                  // ridisegnare l'OLED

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

// chiamata da Linux: ritorna true se il messaggio e' valido
bool stato_rtu(String m) {
  if (campo(m, 3, '|').length() == 0) return false;
  nome = campo(m, 0, '|');
  ip = campo(m, 1, '|');
  scada = campo(m, 2, '|') == "1";
  String c = campo(m, 3, '|');
  if (c != cicli) {
    cicli = c;
    ultimoCiclo = millis();
    lampoFino = millis() + 60;
  }
  nIed = 0;
  for (int k = 4; nIed < MAX_IED; k++) {
    String b = campo(m, k, '|');
    if (b.length() == 0) break;
    Ied& x = ied[nIed++];
    x.id = campo(b, 0, ',').toInt();
    x.tipo = campo(b, 1, ',').charAt(0);
    x.comm = campo(b, 2, ',').toInt();
    x.app = campo(b, 3, ',').charAt(0);
  }
  ultimoMessaggio = millis();
  messaggi++;
  cambiato = true;
  return true;
}

bool datiFermi() {
  unsigned long t = millis();
  return messaggi == 0 || t - ultimoMessaggio > DATI_FERMI_MS || t - ultimoCiclo > DATI_FERMI_MS;
}

// ---------- LED ----------
void ledComm(int led, int comm, bool lampo) {
  if (comm == 2)      pixels.set(led, lampo ? SPENTO : VERDE, LUCE);
  else if (comm == 1) pixels.set(led, GIALLO, LUCE);
  else                pixels.set(led, ROSSO, LUCE);
}

void aggiornaLed() {
  unsigned long t = millis();
  bool fermo = datiFermi();
  bool lampo = t < lampoFino;
  for (int i = 0; i < N_LED; i++) pixels.set(i, SPENTO, 0);
  if (fermo) {
    if ((t / 500) % 2) pixels.set(LED_FERMO, BLU, LUCE);   // blu lampeggiante
  } else {
    for (int k = 0; k < nIed && k < LED_FERMO; k++) ledComm(k, ied[k].comm, lampo);
    ledComm(LED_SCADA, scada ? 2 : 0, lampo);
  }
  pixels.show();
}

// ---------- OLED ----------
const char* nomeTipo(char t) {
  return t == 'I' ? "int" : (t == 'S' ? "sez" : (t == 'M' ? "mis" : "?"));
}
const char* nomeApp(const Ied& x) {
  if (x.tipo == 'M') return x.comm ? "MISURA" : "?";
  switch (x.app) {
    case 'C': return "CHIUSO";
    case 'A': return "APERTO";
    case 'T': return "SCATTO";
    default:  return "?";
  }
}
const char* nomeComm(int c) { return c == 2 ? "OK" : (c == 1 ? "DEGR" : "PERSA"); }

void testoDestra(int y, const char* testo, bool negativo) {
  int x = 128 - strlen(testo) * 6;
  if (negativo) {
    oled.fillRect(x - 2, y - 1, strlen(testo) * 6 + 2, 9, BIANCO);
    oled.setTextColor(NERO);
    oled.setCursor(x - 1, y);
  } else {
    oled.setTextColor(BIANCO);
    oled.setCursor(x, y);
  }
  oled.print(testo);
}

void disegnaOled() {
  oled.pulisci();
  oled.fillRect(0, 0, 128, 11, BIANCO);
  oled.setTextColor(NERO);
  oled.setCursor(2, 2);
  oled.print(nome);
  oled.print("  ");
  oled.print(ip);

  if (messaggi == 0) {
    oled.setTextColor(BIANCO);
    oled.setCursor(0, 24);
    oled.println("in attesa di");
    oled.println("ponte_led.py...");
  } else {
    int y = 16;
    for (int k = 0; k < nIed && k < 3; k++, y += 11) {
      const Ied& x = ied[k];
      oled.setTextColor(BIANCO);
      oled.setCursor(0, y);
      oled.print("IED");
      oled.print(x.id);
      oled.print(" ");
      oled.print(nomeTipo(x.tipo));
      oled.print(" ");
      oled.print(nomeApp(x));
      testoDestra(y, nomeComm(x.comm), x.comm != 2);
    }
    oled.setTextColor(BIANCO);
    oled.setCursor(0, y);
    oled.print("SCADA");
    testoDestra(y, scada ? "OK" : "SILENTE", !scada);
  }

  oled.drawLine(0, 51, 127, 51, BIANCO);
  if (datiFermi() && messaggi > 0) {
    oled.fillRect(0, 53, 128, 11, BIANCO);
    oled.setTextColor(NERO);
    oled.setCursor(2, 55);
    oled.print("DATI FERMI");
  } else {
    oled.setTextColor(BIANCO);
    oled.setCursor(0, 55);
    oled.print("cicli ");
    oled.print(cicli);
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
  Bridge.provide_safe("stato_rtu", stato_rtu);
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
      Monitor.println(fermo ? "dati fermi" : "dati aggiornati da rtu.py");
      fermoPrec = fermo;
    }
  }
  delay(20);
}

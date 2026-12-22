# Display e-ink sulla RTU

Ogni RTU può avere sul coperchio un display e-ink che mostra lo stato degli IED,
lo schema unifilare della sottostazione e un'immagine a scelta.

![Le pagine del display](display-eink-pagine.png)

## Il display scelto

**Waveshare 4,2" e-Paper Module (V2)**: 400 × 300 pixel, bianco e nero, controller
SSD1683, interfaccia SPI, alimentazione a 3,3 V. Nella libreria GxEPD2 è la classe
`GxEPD2_420_GDEY042T81`.

Perché questo:
- **Aggiornamento parziale.** Si aggiorna in meno di un secondo, senza lampeggiare,
  quando cambia una misura o uno stato. Il refresh completo (circa 2-3 s, lampeggia)
  si fa solo al cambio pagina e ogni 30 aggiornamenti parziali, per togliere le ombre.
  I modelli a tre colori (con il rosso) non hanno l'aggiornamento parziale e impiegano
  circa 15 s: troppo lenti per vedere scattare un interruttore.
- **Dimensioni.** Il modulo misura circa 103 × 78 mm e sta sul coperchio della scatola
  RTU (160 × 104 mm) accanto alla finestra del Modulino Pixels.
- **Modulo con scheda di pilotaggio.** Ha già il connettore a 8/9 fili e funziona a
  3,3 V, la tensione dei pin della UNO Q: niente adattatori di livello.
- **RAM.** Il frame intero occupa 15 000 byte. Sulla UNO Q lo tiene il microcontrollore
  STM32U585, che ha 786 KB di RAM: il limite di memoria della UNO R3 qui non c'è.

Un e-ink conserva l'immagine anche senza corrente. Per questo il display mostra l'ora
dell'ultimo aggiornamento e, se `rtu.py` smette di aggiornare lo stato per più di 10 s,
una fascia nera **DATI FERMI**.

## Come funziona

```
rtu.py ──► /run/rtu/stato.json ──► display_eink.py ──► arduino-router ──► sketch STM32 ──► display
           (stato e misure)        disegna la pagina     socket Unix       rtu_unoq_display   SPI
                                   (Pillow, 400×300)     MessagePack-RPC   GxEPD2
```

- `rtu.py` scrive il file di stato quando cambia qualcosa e comunque ogni 2 s.
- `display_eink.py` (servizio `rtu-display`) disegna la pagina sul lato Linux. Le
  pagine si cambiano in Python, senza ricaricare lo sketch.
- Il Bridge della UNO Q accetta messaggi fino a circa 256 byte, quindi l'immagine
  viaggia in blocchi da 128 byte e passano solo i blocchi cambiati: per un cambio di
  misura sono 5-10 blocchi, per una pagina nuova 118.
- Lo sketch tiene il frame in RAM e lo scrive sul display.

## Pagine

| Pagina | Cosa mostra |
|---|---|
| `stato` | Ogni IED con simbolo, stato in grande (in negativo se SCATTATO o IGNOTO), comunicazione e misura |
| `schema` | Schema unifilare: linea, sezionatore, interruttore, carico alimentato o no; riquadro misure per l'IED 2 |
| `immagine` | Un PNG o JPG a scelta, ridotto e retinato in bianco e nero, con didascalia |

Le pagine ruotano ogni `periodo_pagina_s`. Con un allarme (scatto o IED non OK) il
display torna sulla pagina `stato` e ci resta finché l'allarme dura.

Configurazione, nella sezione `display` di `rtu-a.json` / `rtu-b.json`:

```json
"display": {
  "pagine": ["stato", "schema", "immagine"],
  "periodo_pagina_s": 60,
  "immagine": "/opt/rtu/immagini/banco.png",
  "didascalia": "Lab Smart Grid su IP/MPLS",
  "intervallo_minimo_s": 3,
  "parziali_prima_del_completo": 30,
  "ruota_180": false
}
```

`ruota_180` serve se il cavo del display esce dal lato opposto quando lo monti.

## Cablaggio

Il display si collega ai pin dell'header della UNO Q, che lo SPE Shield riporta sopra.

| Display | UNO Q | Note |
|---|---|---|
| VCC | 3V3 | non 5 V |
| GND | GND | |
| DIN | D11 (MOSI) | condiviso con lo SPE Shield |
| CLK | D13 (SCK) | condiviso con lo SPE Shield |
| CS | D9 | |
| DC | D6 | |
| RST | D5 | |
| BUSY | D4 | |
| PWR | 3V3 | solo sulle revisioni del modulo che hanno questo pin |

Pin che lo SPE Shield usa e che il display lascia liberi: D0/D1 (UART verso RS-485),
D7/D8 (direzione RS-485), D10 (chip select del controller 10BASE-T1S), A0-A5.
Lo sketch tiene D10 alto, così il controller 10BASE-T1S, che non usiamo, non risponde
sul bus SPI.

**Da verificare sul banco** (ricavato dallo schema elettrico dello shield, non da una
tabella dei pin ufficiale): che D10 sia davvero il chip select del LAN8651 e che D2-D6
e D9 siano liberi. Se lo shield disturba lo SPI, la soluzione è spostare il display su
pin liberi con SPI software.

## Installazione sulla UNO Q

1. **Sketch.** Con App Lab carica `firmware/rtu_unoq_display` sul microcontrollore.
   Librerie: Arduino_RouterBridge e GxEPD2. All'accensione il display mostra
   "RTU: avvio in corso".
2. **Lato Linux.**
   ```bash
   sudo apt install python3-pil fonts-dejavu-core
   sudo cp scada/*.py /opt/rtu/
   sudo mkdir -p /opt/rtu/immagini && sudo cp deploy/immagini/*.png /opt/rtu/immagini/
   sudo cp deploy/rtu-a.json /opt/rtu/rtu.json      # contiene la sezione "display"
   sudo cp deploy/rtu-display.service /etc/systemd/system/
   sudo systemctl enable --now rtu-display
   journalctl -u rtu-display -f
   ```
   Nel log vedi ogni aggiornamento: pagina, parziale o completo, blocchi inviati.

## Prova senza hardware

```bash
cd scada
python3 rtu_emulator.py --porta 5020 --ied 1,3 --console --file-stato /tmp/stato.json
# in un altro terminale (ogni volta che vuoi vedere la pagina):
python3 display_eink.py --config ../deploy/rtu-a.json --stato /tmp/stato.json --pagina schema --anteprima prova.png
```

Nel terminale dell'emulatore `corrente 1 950` fa scattare l'interruttore: rigenera
l'anteprima e vedi SCATTATO e il carico non alimentato. `test/test_display.py` prova
tutta la catena con un finto arduino-router.

## Cosa non è ancora provato

- La compilazione di GxEPD2 sul core Arduino della UNO Q (basato su Zephyr).
- Il passaggio di `bytes` Python → `std::vector<uint8_t>` attraverso il Bridge
  con il client `bridge_router.py` invece di App Lab. Il protocollo l'ho preso dalla
  documentazione del router; se non va, `display_eink.py` usa da solo
  `arduino.app_utils.Bridge` quando è installato.
- I tempi reali: il Bridge passa sulla seriale interna a 115200 baud, quindi una
  pagina intera dovrebbe arrivare in circa 1,5-2 s, più il refresh del pannello.

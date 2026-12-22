# Smart Grid Lab: due RTU con quadro simulato

Versione semplificata del banco, senza IED: niente UNO R4, niente SPE Shield,
niente RS‑485. Ci sono solo le due RTU (Arduino UNO Q) che parlano IEC 60870‑5‑104
con lo SCADA del lab. A valle di ogni RTU c'è un **quadro elettrico simulato**
comandato dallo SCADA e mostrato sul coperchio del contenitore.

```
SCADA ──IEC 104 (TCP 2404)──► RTU (UNO Q, Linux: rtu_quadro.py)
                                 │ Bridge
                                 ▼
                         MCU STM32 (sketch rtu_unoq_quadro)
                                 │ Qwiic / Wire1
                     ┌───────────┴───────────┐
              Modulino Pixels           OLED 0.96" SSD1306
           rosso = IN TENSIONE        nome, IP, stato quadro,
           verde = SEZIONATO          SCADA, ultimo comando
```

## Segnali IEC 104

| Cosa | Tipo | IOA | Valori |
|---|---|---|---|
| Comando quadro (SCADA → RTU) | C_SC_NA_1 (45) | 2001 | 1 = CHIUDI, quadro in tensione · 0 = APRI, quadro sezionato. Select‑before‑operate supportato |
| Stato quadro (RTU → SCADA) | M_SP_NA_1 (1) | 1001 | 1 = in tensione · 0 = sezionato. Spontaneo a ogni cambio, anche in interrogazione generale |
| Tensione (RTU → SCADA) | M_ME_TF_1 (36) | 4001 | ~132 kV in tensione, ~0 kV sezionato. Ogni secondo, come rtu_responder.py |
| Interrogazione generale | C_IC_NA_1 (100) | 0 | risponde con stato e misura |

La misura 4001 è la stessa di `rtu_responder.py`, quindi `scada_server.py` del lab
continua a funzionare senza modifiche. I tipi nuovi li vede come "unhandled ASDU type"
nel log, senza errori.

Lo stato del quadro resta salvato in `/var/lib/rtu/quadro.json` e sopravvive a un riavvio.

## Comandare il quadro

Da qualunque macchina che raggiunge la RTU (il Mac sul Wi‑Fi di casa, il container SCADA, la UNO Q stessa):

```sh
python3 scada/comando_quadro.py 192.168.1.86 stato
python3 scada/comando_quadro.py 192.168.1.86 apri      # sezionato: LED verdi
python3 scada/comando_quadro.py 192.168.1.86 chiudi    # in tensione: LED rossi
python3 scada/comando_quadro.py 192.168.200.20 apri --sbo   # dal lab, con select-before-operate
```

## Luci sul coperchio (Modulino Pixels)

| LED | Significato |
|---|---|
| 0–5 rosso fisso | quadro IN TENSIONE: pericolo, non operare |
| 0–5 verde fisso | quadro SEZIONATO: l'operatore può lavorare |
| 0–5 giallo lampeggiante | manovra in corso (1,5 s dopo ogni comando) |
| 7 verde / rosso lampeggiante | SCADA collegato / comunicazione persa |
| solo LED 0 blu lampeggiante | rtu_quadro.py non manda più dati allo sketch |

L'OLED mostra lo stato in grande (TENSIONE in negativo), SCADA OK/PERSO, il numero di
comandi e l'ultimo comando con ora e mittente. Anteprima in `immagini/oled-quadro.png`.

## Installazione sulla UNO Q

1. Con App Lab carica lo sketch `firmware/rtu_unoq_quadro` (librerie: Arduino_Modulino,
   Arduino_RouterBridge, Adafruit GFX Library).
2. Copia questa cartella sulla UNO Q e lancia:
   ```sh
   sudo sh deploy/installa-quadro.sh rtu1      # sulla seconda scheda: rtu2
   ```
   Lo script ferma i servizi della versione con gli IED (`rtu`, `rtu-led`, `rtu-iec104`,
   `rtu-display`), che userebbero la stessa porta 2404 e il Bridge, e avvia `rtu-quadro`.
   Il tunnel verso il lab (`rtu-tunnel`) resta com'è.
3. Log: `journalctl -u rtu-quadro -f`

## Contenitore stampato (Bambu Lab A1)

File in `stl/`, sorgente parametrico in `contenitore/contenitore_rtu.scad` (OpenSCAD).

| Pezzo | File | Note di stampa |
|---|---|---|
| Base | `base.stl` | in piedi come esce, nessun supporto. PLA, 0,2 mm, 3 perimetri, 15 % |
| Coperchio RTU1 / RTU2 | `coperchio_rtu1.stl`, `coperchio_rtu2.stl` | già capovolto: le scritte vanno sul piatto. Nessun supporto |
| Staffa OLED | `staffa.stl` | una per scatola |

Ingombro esterno 84,8 × 64,8 × 32,4 mm. Spazio interno 80 × 60 × 28 mm.

- **Base**: 4 colonnine da 5 mm sui fori standard UNO per la UNO Q, feritoie sui lati e
  sul fondo, apertura sul lato corto per la USB‑C (alimentazione ed eventuale hub Ethernet).
- **Coperchio**: finestra a feritoia sopra la riga degli 8 LED del Pixels (si vedono solo
  le luci) e finestra sopra il vetro dell'OLED, entrambe svasate. Sotto: 4 perni per il
  Pixels, due colonnine e due sponde per l'OLED, labbro che centra il coperchio sulla base.
  Inciso sopra: nome della RTU, "QUADRO", legenda rosso/verde.
- **Viti**: tutte M3 autofilettanti. 4 × M3×6 per la UNO Q, 4 × M3×10 a testa svasata per
  il coperchio, 2 × M3×8 per la staffa OLED. Il Pixels si incastra sui perni: una goccia di
  colla a caldo o la punta del saldatore sul perno lo blocca.
- **Cavi**: UNO Q → Pixels con un cavo Qwiic da 10 cm, Pixels → OLED con un cavo Qwiic
  verso 4 femmine Dupont (l'HW‑239 ha i pin, non il Qwiic). Lasciali lunghi abbastanza da
  aprire il coperchio.

### Misure da controllare prima di stampare

I datasheet Arduino danno il contorno delle schede ma non tutte le quote. Con un calibro:

1. **USB‑C della UNO Q**: distanza del centro del connettore dal bordo lungo dei pin
   analogici → parametro `usbc_y` (ora 30 mm, con una finestra larga 32 mm per tollerare
   l'errore). Con la misura giusta la finestra si stringe a 14 mm.
2. **LED del Pixels**: se la riga non è centrata sulla scheda → `pixels_led_dy`.
3. **OLED**: misura della scheda (`oled`) e di quanto il centro dell'area accesa è spostato
   verso i pin (`oled_finestra_dy`, ora 1 mm).

Consiglio: stampa prima il coperchio (circa 50 minuti), prova moduli e finestre, poi la base.

Per rigenerare gli STL: `openscad -o stl/base.stl -D 'parte="base"' contenitore/contenitore_rtu.scad`
(per il coperchio aggiungi `-D 'etichetta="RTU2"'`).

## Cosa è stato provato e cosa no

- Provato su PC: `rtu_quadro.py` con `comando_quadro.py` (stato, apri, chiudi,
  select‑before‑operate, spontaneo verso un secondo SCADA collegato, salvataggio dello stato).
- Provato su PC: lo sketch compila contro le librerie Arduino e Adafruit GFX e la
  pagina dell'OLED è stata disegnata dal codice vero (`immagini/oled-quadro.png`).
- Da provare sulla UNO Q: lo sketch con App Lab e il servizio `rtu-quadro`.
- Gli STL sono chiusi e stampabili senza supporti, ma non ancora stampati.

## Lista della spesa per due RTU

| Pezzo | Quantità | Note |
|---|---|---|
| Arduino UNO Q 2 GB | 2 | una ce l'hai già |
| Modulino Pixels | 2 | uno ce l'hai già |
| OLED 0.96" SSD1306 I²C (HW‑239) | 2 | uno ce l'hai già |
| Cavo Qwiic 10 cm | 2 | UNO Q → Pixels |
| Cavo Qwiic → 4 femmine Dupont | 2 | Pixels → OLED |
| Alimentatore USB‑C 5 V 3 A | 2 | oppure l'hub USB‑C con Ethernet, se lo usi |
| Viti M3 autofilettanti (6, 8, 10 mm, 10 a testa svasata) | kit | 4 + 4 + 2 per scatola |
| Filamento PLA | ~80 g | circa 40 g per scatola |

Facoltativi: Modulino Buttons (pulsante locale di emergenza visto dallo SCADA) e
Modulino Latch Relay (per accendere un piccolo carico vero). Non servono a questa versione.

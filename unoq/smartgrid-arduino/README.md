# Lab Smart Grid portatile: sottostazioni Arduino

Due sottostazioni in miniatura collegate al lab IP/MPLS Containerlab:

- **RTU A** (su pe1, 10.50.1.10) con IED 1 interruttore e IED 3 sezionatore
- **RTU B** (su pe2, 10.51.1.10) con IED 4 interruttore e IED 2 misure
- **SCADA** (su pe3, 10.60.1.10) con la riconfigurazione automatica: se l'interruttore A
  scatta, `automazione.py` chiude l'interruttore B e il carico condiviso torna alimentato

Le RTU fisiche sono Arduino UNO Q 2 GB su cui gira `rtu.py` come servizio di
sistema; gli IED sono Arduino UNO R4 WiFi con UNO SPE Shield (RS-485) e Modulino.
Senza hardware, la stessa logica gira come container con `rtu_emulator.py`.
Ogni RTU ha sul coperchio un display e-ink Waveshare 4,2" con stato, schema unifilare
e immagini: vedi [docs/display-eink.md](docs/display-eink.md).

## Contenuto

```
scada/
  rtu.py               RTU per il bus reale: master Modbus RTU + server Modbus TCP
  rtu_emulator.py      RTU con campo simulato (container nel lab, Codespaces)
  logica_rtu.py        logica comune: stati, interblocchi, comandi, mappa
  modbus_rtu.py        master Modbus RTU su seriale, solo libreria standard
  modbus_tcp.py        Modbus TCP minimale (server e client)
  mappa.py             mappa Modbus del progetto
  scada_client.py      SCADA a riga di comando: quadro, eventi, comandi
  automazione.py       riconfigurazione automatica A -> B, con i tempi di ogni passaggio
  display_eink.py      display e-ink della RTU: disegna le pagine e le manda allo sketch
  bridge_router.py     client MessagePack-RPC per arduino-router (senza App Lab)
  ponte_led.py         stato di rtu.py verso LED e OLED (sketch rtu_unoq_stato)
  prova_ied_usb.py     collaudo degli IED dal PC con adattatore USB-RS485
deploy/
  rtu.service          unità systemd per la UNO Q
  rtu-display.service  unità systemd del display e-ink
  rtu-led.service      unità systemd del ponte verso LED e OLED
  tunnel-rtu.sh, rtu-tunnel.service   tunnel VXLAN verso il lab sul Mac (OrbStack)
  rtu-a.json, rtu-b.json   configurazione delle due RTU (con la sezione "display")
  immagini/banco.png   immagine di esempio per la pagina "immagine"
containerlab/
  smartgrid-rtu.clab.yml   RTU A, RTU B e SCADA da unire al lab
  smartgrid-rtu-mac.clab.yml   ponti VXLAN per le UNO Q fisiche col lab su OrbStack
firmware/
  rtu_unoq_stato/      sketch della UNO Q: LED di stato (Pixels) e OLED, stato da rtu.py via Bridge
  rtu_unoq_display/    sketch del microcontrollore della UNO Q: display e-ink via Bridge
  (il resto)           versione di riferimento con ESP32 e Arduino Nano
  rtu_esp32/LogicaRtu.h, ModbusTcpSlave.h   stessa logica di logica_rtu.py, in C++
  ied_nano/ied_nano.ino                     IED con LED, pulsante e relè sui pin
test/
  test_rtu_seriale.py  rtu.py su un bus seriale simulato (pseudo-terminale)
  test_automazione.py  riconfigurazione automatica con due RTU emulate
  test_display.py      display e-ink con un finto arduino-router
docs/
  display-eink.md      scelta del display, cablaggio, pagine, installazione
  test_interop.py      pymodbus contro firmware C++ ed emulatore + scenari
  test_rtu_host.cpp    test della logica C++ della RTU
```

## Prova subito, senza hardware

```bash
cd scada
python3 rtu_emulator.py --porta 5020 --ied 1,3 --console   # RTU A emulata
python3 scada_client.py --porta 5020 monitor
python3 scada_client.py --porta 5020 chiudi 1
```

Nel terminale dell'emulatore: `corrente 1 950`, `scollega 3`, `ricollega 3`, `guasto 1`, `stato`.

Riconfigurazione automatica con due sottostazioni emulate:

```bash
python3 rtu_emulator.py --porta 5020 --ied 1,3 --console   # RTU A
python3 rtu_emulator.py --porta 5021 --ied 4,2             # RTU B
python3 scada_client.py --porta 5020 chiudi 1              # stato normale: A chiuso
python3 automazione.py --rtu-a 127.0.0.1 --porta-a 5020 --rtu-b 127.0.0.1 --porta-b 5021
```

Poi, nel terminale della RTU A, `corrente 1 950`: l'interruttore A scatta e
l'automazione chiude l'interruttore B, stampando i tempi.

## RTU sulla UNO Q

```bash
sudo mkdir -p /opt/rtu && sudo cp scada/*.py /opt/rtu/
sudo cp deploy/rtu-a.json /opt/rtu/rtu.json      # rtu-b.json sulla RTU B
sudo cp deploy/rtu.service /etc/systemd/system/
sudo systemctl enable --now rtu
journalctl -u rtu -f
```

Display e-ink (dopo aver caricato `firmware/rtu_unoq_display` con App Lab):

```bash
sudo apt install python3-pil fonts-dejavu-core
sudo mkdir -p /opt/rtu/immagini && sudo cp deploy/immagini/*.png /opt/rtu/immagini/
sudo cp deploy/rtu-display.service /etc/systemd/system/
sudo systemctl enable --now rtu-display
```

`rtu.py` parla con il bus attraverso un dispositivo seriale (`"seriale"` nel file
di configurazione). Oggi funziona con un adattatore USB-RS485 su una porta del
hub. Per usare lo shield RS-485 impilato sulla UNO Q serve ancora lo sketch del
microcontrollore che faccia da ponte verso Linux: vedi "Da sviluppare".

## LED e OLED con lo stato vero (UNO Q, anche senza adattatore RS-485)

`rtu.py` parte anche se l'adattatore USB-RS485 non c'è: gli IED risultano PERSA
e riprova ad aprire la seriale ogni 5 s. `ponte_led.py` passa lo stato allo sketch
`firmware/rtu_unoq_stato` (caricato con App Lab), che accende i LED e scrive sull'OLED.

```bash
sudo mkdir -p /opt/rtu && sudo cp scada/*.py /opt/rtu/
sudo cp deploy/rtu-a.json /opt/rtu/rtu.json
sudo cp deploy/rtu.service deploy/rtu-led.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rtu rtu-led
journalctl -u rtu -u rtu-led -f
```

Dal Mac, con la UNO Q in Wi-Fi: `python3 scada/scada_client.py --host <nomescheda>.local monitor`
fa diventare verde il LED SCADA.

## RTU fisica con il lab sul Mac (OrbStack)

OrbStack non porta una porta fisica del Mac dentro la VM, quindi niente macvlan:
la UNO Q raggiunge pe1 con un tunnel VXLAN che passa da una porta UDP pubblicata.

```
UNO Q vx-lab 10.50.1.10 --UDP 14789--> Mac 192.168.77.1 --> ponte-a --> pe1 1/1/c3/1
```

1. Mac: adattatore USB-C Ethernet, IP manuale 192.168.77.1, maschera 255.255.255.0.
   Cavo Cat6 dall'RJ45 dell'hub della RTU all'adattatore.
2. Lab: al posto dei nodi `rtu-a`/`rtu-b` emulati usa `ponte-a`/`ponte-b` di
   `containerlab/smartgrid-rtu-mac.clab.yml`.
3. UNO Q:
   ```bash
   sudo cp deploy/tunnel-rtu.sh /opt/rtu/
   sudo cp deploy/rtu-tunnel.service /etc/systemd/system/
   sudo systemctl enable --now rtu-tunnel     # RTU B: prima /etc/default/rtu-tunnel
   ping 10.50.1.1                             # risponde pe1: cavo, Mac, OrbStack e ponte vanno
   ```
4. Dal container scada: `scada_client.py --host 10.50.1.10 monitor`.

Se il ping non passa: controlla che il firewall di macOS lasci entrare UDP 14789 per
OrbStack e che `docker.expose_ports_to_lan` sia attivo (lo è di default).

## UNO Q come RTU1 nel lab SMART-GRID-LAB (persistente)

La UNO Q prende il posto del container RTU1 sul canale SCADA (ACCESS1-1 1/1/c4/1,
VPRN 200, 192.168.200.20/29, IEC 104 su TCP 2404). Il GOOSE resta al container.

```
UNO Q vx-lab --UDP 14789 (Wi-Fi)--> Mac ponte_udp.py --> devcontainer ponte_udp.py
   --> RTU1 vx-uno + bridge con eth2 --> ACCESS1-1 1/1/c4/1 --> MPLS --> SCADA (dc2)
```

Le risposte tornano dagli stessi ponti (OrbStack non spedisce UDP verso la rete di casa).

1. UNO Q, una volta sola: `sudo sh deploy/installa-unoq.sh ~/scada-simulator`
   (servizi rtu, rtu-led, rtu-tunnel, rtu-iec104; config in /etc/default/rtu-tunnel).
2. Mac, una volta sola: `sh lab/installa-mac.sh <IP del devcontainer>` (launchd).
3. Devcontainer, dopo ogni avvio del lab: `./unoq.sh` (`./unoq.sh stato`, `./unoq.sh giu`).

## Test

Servono Python 3.10 o successivo e `g++` (sul Mac: `xcode-select --install`).

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
cd test
python3 test_rtu_seriale.py
python3 test_automazione.py
python3 test_interop.py
python3 test_display.py
```

## Da sviluppare

- Sketch del microcontrollore della UNO Q: ponte tra lo shield RS-485 e `rtu.py`,
  LED di stato dalla matrice letti da `file_stato`. Il display e-ink c'è già
  (`firmware/rtu_unoq_display`): il ponte RS-485 andrà aggiunto allo stesso sketch.
- Prima prova del display e-ink sulla UNO Q: compilazione di GxEPD2 sul core Zephyr
  e pin dello SPE Shield (vedi docs/display-eink.md).
- Firmware degli IED per UNO R4 WiFi + Modulino (Pixels, Buttons, Knob, Thermo,
  Latch Relay), con la stessa mappa Modbus di `ied_nano.ino`.
- Verifica della compatibilità dell'UNO SPE Shield con la UNO Q.

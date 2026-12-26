# RTU fisica: Arduino UNO Q nel lab Smart-Grid

Questo documento spiega come la **Arduino UNO Q** prende il posto di **RTU1** nel lab containerlab, e cosa fare per configurare la parte Arduino da zero.

In breve: lo SCADA del lab (192.168.200.1, IEC 60870-5-104) parla con una scheda vera sul tavolo invece che con il container RTU1. La scheda mostra lo stato su LED e OLED. Se un collegamento della rete MPLS cade, la scheda lo segnala; se TI-LFA protegge il traffico, resta verde.

La scelta tra RTU fisica e virtuale si fa da `lab.sh` (vedi [Uso quotidiano](#uso-quotidiano)). Senza Arduino il lab funziona come sempre, con il container.

---

## 1. Come funziona

### Cosa fa la UNO Q e cosa resta al container

RTU1 nel lab ha due collegamenti verso ACCESS1-1:

| Interfaccia RTU1 | Porta ACCESS1-1 | Servizio | Chi lo fa con RTU1 fisica |
|---|---|---|---|
| eth1 | 1/1/c3/1 | VPLS 100 TELEPROTECTION (GOOSE con RTU2) | resta il **container** RTU1 |
| eth2 | 1/1/c4/1 | VPRN 200 RTU-SCADA (IEC 104, 192.168.200.20/29) | la **UNO Q** |

Quindi solo il **canale SCADA** passa alla scheda. Il GOOSE di teleprotezione continua a girare nel container.

### Il percorso dei pacchetti

```
 UNO Q (Wi-Fi, 192.168.1.86)
   vx-lab  192.168.200.20/29   ── VXLAN VNI 50, UDP 14789 ──┐
                                                            ▼
 Mac (Wi-Fi, 192.168.1.61)
   ponte_udp.py  :14789  ──────────────────────────────────┐   (finestra Terminale al login)
                                                            ▼
 Devcontainer OrbStack (192.168.215.2)
   ponte_udp.py  :14789 → 192.168.30.6:14790 ──────────────┐   (avviato da unoq/unoq.sh)
                                                            ▼
 Container RTU1
   vx-uno ──┐
            ├─ bridge br-uno ── eth2 ── ACCESS1-1 1/1/c4/1 ── rete MPLS ── dc2 ── SCADA
   eth2 ────┘
```

- **Il tunnel VXLAN** trasporta i frame Ethernet della UNO Q fino a eth2 di RTU1. Per ACCESS1-1 è come se la scheda fosse collegata con un cavo alla porta 1/1/c4/1. La UNO Q usa lo stesso MAC che aveva RTU1 (`00:c1:ab:00:11:03`), così il router non nota differenze.
- **I due ponti UDP** servono perché OrbStack non riesce a mandare pacchetti dal lab direttamente verso la rete di casa. Le risposte tornano quindi per la stessa strada dell'andata. Per questo motivo le porte UDP sono fisse ai due capi (14789 sulla UNO Q, 14790 in RTU1).
- **Dentro RTU1**, `unoq.sh` toglie l'indirizzo IP da eth2, ne cambia il MAC, ferma il suo `rtu_responder.py` e unisce eth2 e il tunnel in un bridge.

### I programmi sulla UNO Q

La UNO Q ha due "cervelli": un lato **Linux** e un microcontrollore **STM32** (dove gira lo sketch). Comunicano tramite il **Bridge** (`arduino-router`).

| Programma | Dove | Servizio | Cosa fa |
|---|---|---|---|
| `tunnel-rtu.sh` | Linux | `rtu-tunnel` | crea `vx-lab` (tunnel, IP 192.168.200.20, rotta verso lo SCADA) |
| `rtu_responder.py` | Linux | `rtu-iec104` | è la RTU IEC 104 su TCP 2404: risponde allo SCADA del lab |
| `rtu.py` | Linux | `rtu` | legge gli IED in Modbus RS-485 (adattatore USB, non ancora collegato) |
| `ponte_led.py` | Linux | `rtu-led` | raccoglie lo stato (IED e SCADA) e lo passa allo sketch |
| `rtu_unoq_stato.ino` | STM32 | App Lab | accende LED e OLED |

Tutti i servizi Linux partono da soli all'accensione della scheda. Lo sketch resta caricato nel microcontrollore.

### Cosa mostrano LED e OLED

Modulino Pixels (8 LED):

| LED | Significato |
|---|---|
| 0 | IED 1 (interruttore) |
| 1 | IED 3 (sezionatore) |
| 6 | lampeggia **blu** se da 6 secondi non arrivano dati da `ponte_led.py` |
| 7 | **SCADA**: verde = lo SCADA del lab è collegato, rosso = silente |

Gli IED restano rossi ("PERSA") finché non sono collegati l'adattatore RS-485 e gli IED veri.

L'OLED mostra in alto "RTU1 ACCESS1-1 · 192.168.200.20", poi IED 1, IED 3 e SCADA con il loro stato (OK, SILENTE, PERSA).

Lo SCADA è "collegato" quando sulla UNO Q c'è una connessione TCP 2404 attiva **e senza ritrasmissioni**. Così, se la rete si interrompe, il LED diventa rosso in pochi secondi invece di aspettare il timeout TCP.

---

## 2. Materiale

- Arduino UNO Q, alimentata da USB-C.
- Modulino Pixels e OLED 0,96" SSD1306 (modulo HW-239, indirizzo 0x3C), collegati in catena al connettore **Qwiic**.
- Mac con OrbStack, devcontainer del progetto e App Lab installati.
- UNO Q e Mac sulla stessa rete Wi-Fi.

Note emerse durante le prove:
- Sulla UNO Q il connettore Qwiic è il bus **Wire1**: il codice usa `Modulino.begin(Wire1)`.
- Le librerie Adafruit SSD1306 e SH110X dicono "begin OK" ma lasciano lo schermo nero su questa scheda. Lo sketch usa quindi un piccolo driver SSD1306 scritto a mano.
- L'OLED va avviato prima del Modulino.

---

## 3. Configurazione iniziale (una volta sola)

I file stanno in `unoq/` dentro questa cartella. La copia completa del pacchetto Arduino è `unoq/smartgrid-arduino/`.

### 3.1 Scheda: Wi-Fi e indirizzo

1. Configura la UNO Q con **App Lab** (rete Wi-Fi, nome della scheda, password dell'utente `arduino`).
2. Trova il suo indirizzo IP: nel terminale della scheda in App Lab scrivi `hostname -I`. Oggi è **192.168.1.86**.
3. Conviene riservare quell'indirizzo nel router di casa (DHCP statico), così non cambia.

Il Mac non risolve i nomi `.local` della scheda: usa sempre l'IP.

### 3.2 Sketch su App Lab

1. Apri l'app della scheda in App Lab.
2. Installa le librerie **Arduino_Modulino**, **Arduino_RouterBridge** e **Adafruit GFX Library**.
3. Sostituisci `sketch.ino` con il contenuto di `unoq/smartgrid-arduino/firmware/rtu_unoq_stato/rtu_unoq_stato.ino`.
4. Premi **Run**. L'OLED scrive "in attesa di ponte_led.py...".

### 3.3 Servizi Linux sulla UNO Q

Dal Terminale del Mac:

```bash
cd ~/Documents/SMART-GRID-LAB
scp -r unoq/smartgrid-arduino arduino@192.168.1.86:~
scp -r SMART-GRID-DEMO/scada-simulator arduino@192.168.1.86:~
ssh arduino@192.168.1.86 'cd ~/smartgrid-arduino && sudo sh deploy/installa-unoq.sh ~/scada-simulator'
```

Lo script `installa-unoq.sh`:
- copia i programmi in `/opt/rtu/`;
- crea `/opt/rtu/rtu.json` e `/etc/default/rtu-tunnel`, ma solo se non esistono già;
- installa e avvia i quattro servizi `rtu-tunnel`, `rtu-iec104`, `rtu` e `rtu-led`.

Alla fine stampa lo stato dei quattro servizi: devono essere tutti `active`.

**Se l'IP del Mac cambia**, va corretto `IP_MAC` in `/etc/default/rtu-tunnel` sulla scheda. Poi:

```bash
sudo systemctl restart rtu-tunnel rtu-iec104
```

Le altre voci di quel file (VNI, porte, IP e MAC) non vanno toccate: corrispondono alla topologia del lab.

### 3.4 Ponte UDP sul Mac

Nel Terminale del Mac:

```bash
sh ~/Documents/SMART-GRID-LAB/unoq/installa-mac.sh 192.168.215.2
```

Il ponte gira in una finestra del **Terminale** chiamata "Ponte RTU fisica", che si apre da sola a ogni login: lo script la aggiunge agli Elementi login (`~/.smartgrid/ponte-rtu.command`). La prima volta macOS chiede il permesso di controllare "Eventi di Sistema": consenti. Lascia la finestra aperta; se il ponte si chiude, riparte da solo.

Perché il Terminale e non un servizio launchd: macOS dà il permesso **Rete locale** al Terminale ma non ai servizi launchd. Avviato da launchd, il ponte restava acceso ma riceveva zero pacchetti dalla UNO Q (nel log "andata 0, ritorno 0").

`192.168.215.2` è l'IP del devcontainer, salvato in `~/.smartgrid/devcontainer`. Se cambia dopo aver ricreato il devcontainer, `./unoq/unoq.sh` stampa quello nuovo: rilancia `installa-mac.sh` con quell'indirizzo.

Per togliere l'avvio automatico: Impostazioni di Sistema → Generali → Elementi login, rimuovi `ponte-rtu.command`.

**Non usare `socat`** al posto del ponte. Nelle prove si chiudeva al primo errore di rete e su macOS non riusciva a riaprire la porta.

### 3.5 Permesso "Rete locale" di macOS

In Impostazioni di Sistema → Privacy e sicurezza → **Rete locale**, attiva **Terminale** (per `ssh` e `scp` verso la scheda) e **OrbStack**.

---

## 4. Uso quotidiano

Tutto si fa dal devcontainer, con `lab.sh`.

```bash
./lab.sh rtu fisica      # la UNO Q diventa la RTU1 dello SCADA
./lab.sh rtu virtuale    # torna il container (demo senza Arduino)
./lab.sh rtu stato       # modalità attuale e, se fisica, stato del tunnel
```

Lo stesso cambio si fa dal menu, con la voce **8) RTU1: physical/virtual**.

- La scelta è salvata in `.env` come `RTU1_MODE=fisica` o `RTU1_MODE=virtuale`. Se manca, vale `virtuale`.
- A ogni avvio del lab (Standard, PCE, PCE + servizi L2) e con **Repair RTU/SCADA**, `lab.sh` applica la modalità salvata: in fisica lancia `unoq/unoq.sh su`, in virtuale rimette RTU1 com'era.
- In modalità fisica, "Repair" controlla nel container RTU1 solo il GOOSE (`tpt-daemon`), non più `rtu_responder`.
- **Lab status** mostra la modalità e, se fisica, lo stato del tunnel.

Per usare la RTU fisica basta che la UNO Q sia accesa e in Wi-Fi, e che il Mac sia acceso: i servizi della scheda e del Mac partono da soli.

`unoq.sh` si può anche lanciare a mano dal devcontainer:

```bash
./unoq/unoq.sh          # su: tunnel in RTU1 + ponte del devcontainer
./unoq/unoq.sh giu      # rimette RTU1 com'era
./unoq/unoq.sh stato    # tunnel, ponte, MAC del router, ultime righe del log SCADA
```

---

## 5. Prove da fare in demo

| Prova | Cosa succede sulla scheda |
|---|---|
| Su ACCESS1-1 spegni la porta `1/1/c4/1` (`admin-state disable`) | in pochi secondi LED 7 rosso, OLED "SCADA SILENTE". Riaccesa la porta, torna verde quando lo SCADA si ricollega |
| Isola ACCESS1-1 spegnendo `1/1/c1/1` e `1/1/c2/1` | cadono SCADA e GOOSE: LED 7 rosso |
| Spegni **un solo** collegamento del ring | TI-LFA sposta il traffico in pochi millisecondi: **LED 7 resta verde** |
| Ferma il servizio `rtu-iec104` sulla scheda | lo SCADA perde la RTU, nel log e nella dashboard |

Isolare RTU1 da RTU2 **non** fa cambiare la scheda: il GOOSE resta nel container.

Per vedere lo SCADA dal devcontainer:

```bash
docker exec SCADA tail -f /tmp/scada.log
```

Oppure apri la dashboard su http://127.0.0.1:3000/sinottico.html.

---

## 6. Se qualcosa non va

Controlla prima di tutto con `./lab.sh rtu stato` nel devcontainer.

**Sulla UNO Q** (`ssh arduino@192.168.1.86`):

```bash
systemctl status rtu-tunnel rtu-iec104 rtu rtu-led --no-pager | grep -E '●|Active:'
journalctl -u rtu-tunnel -u rtu-iec104 -u rtu-led -n 30 --no-pager
ip -br addr show vx-lab
ping -c 3 192.168.200.21        # ACCESS1-1
ping -c 3 192.168.200.1         # SCADA
```

| Sintomo | Causa probabile | Cosa fare |
|---|---|---|
| `ping` dà **Destination Host Unreachable** | l'ARP verso il router non riceve risposta (`ip neigh show dev vx-lab` dice INCOMPLETE o FAILED) | controlla che i due ponti siano accesi (sotto). Se lo sono, metti il MAC del router in `MAC_GATEWAY` in `/etc/default/rtu-tunnel`: `./unoq/unoq.sh stato` lo mostra. Cambia a ogni nuovo deploy del lab |
| Nessun pacchetto torna alla scheda | uno dei ponti è fermo | Mac: guarda la finestra "Ponte RTU fisica" (i contatori "andata" devono crescere); se manca, `open ~/.smartgrid/ponte-rtu.command`. Devcontainer: `pgrep -af ponte_udp`, o rilancia `./unoq/unoq.sh` |
| "Address already in use" sul Mac | un vecchio `socat` o ponte occupa la 14789 | `lsof -nP -iUDP:14789`, chiudi quel processo (anche ⌘Q sul Terminale), poi rilancia `installa-mac.sh` |
| `vx-lab` usa una porta sorgente casuale | tunnel creato senza `srcport` | `ip -d link show vx-lab \| grep -o 'srcport [0-9]* [0-9]*'` deve dire `srcport 14789 14790`. Se no: `sudo systemctl restart rtu-tunnel` |
| In RTU1 manca `eth2` | il lab non è avviato del tutto, oppure stai guardando i vecchi container sul Docker del Mac | i comandi `docker` vanno lanciati **nel devcontainer**, non nel Terminale del Mac |
| LED 6 lampeggia blu | `ponte_led.py` non manda dati allo sketch | `journalctl -u rtu-led -n 20`. Se dice "sketch non raggiungibile", premi Run in App Lab |
| OLED nero | sketch non caricato, o cablaggio Qwiic | ricarica lo sketch. Nella console di App Lab, "errori OLED" deve restare 0 |
| LED 7 rosso ma ping OK | `rtu-iec104` fermo, o lo SCADA non si è ancora ricollegato | `systemctl restart rtu-iec104`, poi attendi qualche secondo |

**Tornare alla configurazione originale del lab:** `./lab.sh rtu virtuale`. Sulla scheda i servizi possono restare attivi: senza il lato del lab il tunnel semplicemente non porta traffico.

---

## 7. File coinvolti

| File | Dove gira |
|---|---|
| `lab.sh` (modalità RTU1, `.env` → `RTU1_MODE`) | devcontainer |
| `unoq/unoq.sh` | devcontainer |
| `unoq/ponte_udp.py` | Mac e devcontainer |
| `unoq/installa-mac.sh`, `unoq/ponte-rtu.command` | Mac |
| `unoq/smartgrid-arduino/deploy/installa-unoq.sh` e i file `*.service` | UNO Q |
| `unoq/smartgrid-arduino/deploy/tunnel-rtu.sh`, `rtu-tunnel.default` | UNO Q (`/opt/rtu`, `/etc/default/rtu-tunnel`) |
| `unoq/smartgrid-arduino/deploy/rtu-a.json` | UNO Q (`/opt/rtu/rtu.json`) |
| `unoq/smartgrid-arduino/scada/ponte_led.py`, `rtu.py` | UNO Q |
| `unoq/smartgrid-arduino/firmware/rtu_unoq_stato/rtu_unoq_stato.ino` | UNO Q, microcontrollore (App Lab) |
| `SMART-GRID-DEMO/scada-simulator/rtu_responder.py`, `iec104.py` | UNO Q (`/opt/rtu/iec104`) |

## Ancora da fare

- Adattatore USB-RS485 (serve l'hub USB-C) e firmware degli IED su UNO R4 WiFi: finché mancano, IED 1 e IED 3 restano "PERSA".
- Collegamento via cavo Ethernet al posto del Wi-Fi, per misure di latenza più stabili: basta cambiare `PORTA_FISICA` in `/etc/default/rtu-tunnel`.
- Eventuale passaggio alla scheda anche del GOOSE (porta 1/1/c3/1), con un secondo tunnel e un LED dedicato.

# RETROGEN

Generatore di traffico **TCP/UDP su VLAN e indirizzi IP definiti dall'utente**
(livello 2 e 3), con interfaccia testuale a colori in stile anni '80.
È un unico file Python che usa solo la libreria standard: non serve nessuna dipendenza esterna.

```
 ____  _____ _____ ____   ___   ____ _____ _   _
|  _ \| ____|_   _|  _ \ / _ \ / ___| ____| \ | |
| |_) |  _|   | | | |_) | | | | |  _|  _| |  \| |
|  _ <| |___  | | |  _ <| |_| | |_| | |___| |\  |
|_| \_\_____| |_| |_| \_\\___/ \____|_____|_| \_|
```

## Installazione su Alpine

```sh
apk add python3 iproute2          # iproute2 serve solo per creare le VLAN dal menu
modprobe 8021q                    # solo se usi sub-interfacce VLAN (modalita' L3)
./install.sh                      # copia in /usr/local/bin/retrogen
retrogen
```

Va eseguito come **root**: la modalità L2 usa socket `AF_PACKET`, che richiedono `CAP_NET_RAW`.

## Modalità

| Modalità | Cosa fa | Uso tipico |
|---|---|---|
| **L2-raw** | Costruisce il frame Ethernet byte per byte: MAC, tag 802.1Q (C-VLAN), QinQ 802.1ad (S-VLAN), PCP, IPv4 (TTL, DSCP), UDP/TCP con checksum e flag TCP arbitrari | test di switch, trunk VLAN, ACL, QoS, firewall |
| **L3-socket** | Usa lo stack del kernel: datagrammi UDP o TCP reale (handshake + stream) | throughput verso un host reale. Per una VLAN si usa una sub-interfaccia `eth0.100` |

## Menu

```
[1] CONFIGURA FLUSSO CORRENTE     [6] SALVA PROFILO
[2] GESTIONE FLUSSI               [7] CARICA PROFILO
[3] >>> AVVIA TRAFFICO <<<        [8] TEMA COLORI
[4] INTERFACCE DI RETE / VLAN     [9] AIUTO
[5] RICEVITORE (CONTATORE)        [0] ESCI
```

Tasti: frecce o `j`/`k` per muoverti, `INVIO` per selezionare, `ESC` o `q` per tornare indietro, numeri e lettere come scorciatoie.
Nei campi a scelta si cambia valore con `SPAZIO` o con `←` `→`.

Temi disponibili: fosfori verdi, monitor ambra, home computer blu, CGA.

## Sintassi dei campi (liste e intervalli)

| Campo | Esempi |
|---|---|
| VLAN / S-VLAN | `100` · `100,200` · `100-110` · `0` = senza tag |
| IP | `10.0.0.1` · `10.0.0.1-50` · `10.0.0.1-10.0.1.20` · `10.0.0.0/24` · `auto` (solo sorgente) |
| Porte | `5001` · `5000-5100` · `53,123,5001` |
| MAC | `aa:bb:cc:dd:ee:ff` · `auto` (sorgente = MAC dell'interfaccia, destinazione = ARP o broadcast) |
| Flag TCP (L2) | `S` · `SA` · `PA` · `F` · `R` |

Se un campo ha più valori, il generatore invia a turno tutte le combinazioni
(VLAN × S-VLAN × IP sorgente × IP destinazione × porta sorgente × porta destinazione).

## Riga di comando

```sh
retrogen --profile lab.json              # carica un profilo all'avvio
retrogen --run lab.json --duration 60    # senza interfaccia (script, cron)
retrogen --list-ifaces
retrogen --theme 1 --no-intro --ascii    # ambra, niente intro, solo ASCII
```

I profili vengono salvati in `~/.retrogen/*.json`. Un esempio è `esempio-profilo.json`.

## Note

* Contatori: in L2 sono i byte del frame (senza FCS), in L3 i byte del payload.
* Velocità 0 = il massimo possibile. Con Python si arriva a circa 100k–1M pps per flusso in L2, a seconda della CPU e della NIC.
  Per saturare link da 10G serve un generatore in C/DPDK.
* In L2 i frame più grandi dell'MTU dell'interfaccia vengono rifiutati dal kernel e conteggiati come errore.
* Solo IPv4 per ora.

## Uso nel laboratorio Smart-Grid (`lab_traffic.py`)

`lab_traffic.py` rende RETROGEN consapevole del lab: legge dai router (gNMI) quali interfacce, porte e MAC
appartengono a ciascuno, sa chi è il vicino collegato a ogni porta e lancia retrogen (`--run`) nel container giusto.
Va eseguito **sull'host** del lab (servono `gnmic` e `docker`); non richiede root.

```sh
./lab_traffic.py discover                         # rilegge i 7 router e salva il modello (~/.retrogen/lab-model.json)
./lab_traffic.py list                             # router -> interfacce, porta, veth, MAC, vicino
./lab_traffic.py list ACCESS1-1 --paths           # + da dove si raggiunge ogni interfaccia
./lab_traffic.py send ACCESS1-2:TO-ACCESS1-1      # 100 pkt/s UDP per 10 s verso quell'interfaccia
./lab_traffic.py send dc1 --rate 50 --duration 30 # tutte le interfacce IP di dc1
./lab_traffic.py send dc1:system --via SR1-ACC1 --dry-run --show-profile
./lab_traffic.py                                  # menu interattivo
```

`TARGET` = `ROUTER[:INTERFACCIA]` (maiuscole indifferenti). Opzioni di `send`: `--rate` (pkt/s), `--duration`, `--size`,
`--proto udp|tcp`, `--sport`, `--dport`, `--dscp`, `--ttl`, `--via` (vicino o host da cui inviare), `--dry-run`, `--yes`, `--force`.

### Come arriva il traffico

| Interfaccia | Da dove parte | Come |
|---|---|---|
| `mgmt` | host | L3 sulla rete di management 192.168.30.0/24 |
| link (`TO-…`) | il **router vicino** | retrogen gira nel container del vicino e inietta frame L2 (AF_PACKET) sulla sua veth `e1-1-cX-1` verso il router: MAC di destinazione = MAC della porta bersaglio, IP sorgente = IP del vicino sul link |
| `system` | un router vicino | come i link, con destinazione l'indirizzo di sistema (indirizzo locale del router); `--via` sceglie il vicino |
| servizio (VPRN, es. `to-RTU`, `to-SCADA`) | un host con scheda sulla VPRN (RTU1…) | L3 sulla scheda dell'host; se l'host collegato non ha python (SCADA) si usa un altro host del servizio |

Le interfacce di base (link, system) non sono raggiungibili da nessun host del lab, per questo si parte dal router vicino.
La SAP della VPLS 100 non ha IP e non è un bersaglio (nell'elenco compare come `vpls-sap`).

### Verifica e sicurezza
- A fine invio legge dal router bersaglio il contatore `in-packets` della porta e mostra l'incremento (comprende il traffico normale della porta).
- Le porte del lab portano GOOSE, SCADA e IS-IS, e SR-SIM inoltra ~1000 pkt/s per porta d'ingresso: default **100 pkt/s per 10 s**,
  oltre 500 pkt/s serve `--force`, massimo assoluto 900 pkt/s per porta (somma di tutti i flussi sulla stessa porta).
- Ogni invio ha una durata; Ctrl-C ferma i processi anche nei container. I file temporanei in `/tmp` dei container vengono rimossi.
- I modelli si basano su `agentic-ip-lab/config.json` (link e host) e su gNMI (IP, porte, MAC): se cambia il lab, `discover`.
- `retrogen.py` funziona senza interfaccia (`--run`) anche dove manca `curses`, come nei container dei router.

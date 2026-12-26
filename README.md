# Laboratorio Smart-Grid IP/MPLS

**Italiano** · [English](README.en.md)

Rete IP/MPLS Nokia SR-OS (7 router SR-SIM in containerlab) che trasporta una **teleprotezione IEC 61850 GOOSE** e un canale **SCADA IEC 60870-5-104**, con telemetria gNMI, una dashboard web e un agente AI che gestisce i guasti.

_Aggiornato al 10 dicembre 2026._

**Per partire:** `./lab.sh` (menu per scegliere e avviare il lab standard, con PCE o con PCE + servizi L2; vedi [§10](#10-avvio-arresto-ripristino)).

## Scopo del laboratorio

Il laboratorio serve a **capire come funziona una Smart Grid**: quali sono i suoi elementi, come dialogano tra loro e perché una **rete IP/MPLS** è il mezzo che trasporta i loro **flussi di segnalazione e di controllo**. Non è una rete elettrica vera: la parte elettrica è simulata nella dashboard. La parte di telecomunicazione invece è reale: router Nokia SR OS, protocolli di rete e protocolli industriali sono quelli che si usano sul campo.

### La Smart Grid in breve

Una rete elettrica tradizionale porta l'energia in un solo verso, dalle centrali agli utenti, e viene sorvegliata con poche misure. Una **Smart Grid** aggiunge alla rete elettrica una **rete di comunicazione**: gli apparati misurano, si scambiano informazioni e ricevono comandi, così la rete elettrica può essere osservata e comandata in tempo reale. Può anche proteggersi da sola in caso di guasto.

| Elemento della Smart Grid | Cosa fa | Nel laboratorio |
|---|---|---|
| **Generazione** (centrali, impianti rinnovabili) | produce l'energia | simulata nella dashboard (4 centrali, turbine) |
| **Trasmissione e distribuzione** (linee, sottostazioni, alimentatori) | trasporta l'energia fino ai carichi | simulate nella dashboard (sottostazioni, linee, città) |
| **Apparati di protezione e controllo in campo** (relè di protezione, IED, RTU) | misurano, aprono gli interruttori in caso di guasto, eseguono i comandi remoti | container `RTU1` e `RTU2`, uno per ciascuna estremità di una linea |
| **Centro di controllo** (SCADA) | supervisiona la rete, raccoglie misure e stati, invia comandi | container `SCADA`, collegato ai router di core (data center) |
| **Rete di telecomunicazione** | collega apparati di campo, sottostazioni e centro di controllo | 7 router Nokia SR-SIM: accesso, aggregazione, core |

### I flussi che la rete deve trasportare

Gli elementi della Smart Grid generano traffici con esigenze molto diverse. Ogni flusso ha nel lab il proprio servizio di rete:

| Flusso | Tra chi | Protocollo | Esigenza | Servizio IP/MPLS nel lab |
|---|---|---|---|---|
| **Teleprotezione** | RTU1 ↔ RTU2 (le due estremità della linea protetta) | IEC 61850 GOOSE | ritardo di pochi millisecondi, costante e prevedibile; nessuna perdita; ripristino immediato dopo un guasto di rete | VPLS 100 (L2) su LSP SR-TE a ritardo minimo, Flex-Algo 128 sul ritardo, TI-LFA |
| **Telecontrollo** | centro SCADA ↔ RTU1 | IEC 60870-5-104 | affidabilità e continuità più che velocità; percorso di riserva verso il centro di controllo | VPRN 200 (L3VPN) con due gateway (dc1, dc2) e failover |
| **Servizi L2 dedicati** | RTU1 ↔ RTU2 su VLAN 802.1Q | traffico taggato (es. VLAN 200) | percorso scelto e garantito da un controllore centrale | EVPN su LSP calcolate dal PCE (§14) |
| **Telemetria e gestione** | router → piattaforma di monitoraggio | gNMI | visibilità continua sullo stato della rete | gnmic → Prometheus → Grafana, dashboard |

### Che cosa aggiunge la rete IP/MPLS

```
  CENTRO DI CONTROLLO          RETE IP/MPLS (SR OS)                        CAMPO (sottostazioni)
  ┌────────┐   VPRN 200   ┌─────────┬────────────┬──────────────┐   VPLS 100 / EVPN   ┌──────┐
  │ SCADA  │══ IEC 104 ══►│  core   │ aggregaz.  │   accesso    │◄══ GOOSE ══════════►│ RTU1 │
  └────────┘              │ dc1 dc2 │ SR1-ACC1/2 │ ACCESS1-1/2/3│                     │ RTU2 │
                          └─────────┴────────────┴──────────────┘                     └──────┘
                IS-IS + Segment Routing · TI-LFA · Flex-Algo · SR-TE · PCE · gNMI
```

- **Separazione:** ogni flusso viaggia in un proprio servizio (VPLS, VPRN, EVPN). La protezione e il telecontrollo non si mescolano e non si disturbano.
- **Determinismo:** con Segment Routing, Flex-Algo sul ritardo e LSP SR-TE la teleprotezione segue il percorso a ritardo minimo e non quello «più corto». Il PCE (§14) può imporre percorsi con vincoli, per esempio disgiunti o simmetrici.
- **Resilienza:** TI-LFA sposta il traffico sul percorso di riserva in decine di millisecondi; per lo SCADA ci sono due gateway e il failover.
- **Osservabilità:** la telemetria gNMI e la dashboard mostrano in tempo reale come un evento della rete (un link guasto, un ritardo che cresce) si riflette sulla rete elettrica e sulla protezione.

### Che cosa si può fare nel laboratorio

- Osservare la teleprotezione in esercizio: battito GOOSE, comando di **trip** su un RTU che viene ripetuto sull'altro (intertripping).
- Guastare un link o isolare un nodo e vedere il ripristino della rete (TI-LFA, LSP di riserva) e l'effetto sulla protezione e sullo SCADA.
- Aumentare il ritardo di un link e vedere la teleprotezione spostarsi sul percorso più veloce; lasciare che l'**Agentic IP Lab** diagnostichi e corregga il guasto (§9).
- Con la variante PCE: creare percorsi a bassa latenza, disgiunti o simmetrici ed eseguire gli scenari guidati (§14).
- Creare dalla dashboard nuovi servizi L2 (VPLS o EVPN, VLAN dedicate) tra le sottostazioni (§14).

## Indice
- [Scopo del laboratorio](#scopo-del-laboratorio)
1. [Cosa c'è](#1-cosa-cè)
2. [Indirizzi e accessi](#2-indirizzi-e-accessi)
3. [Topologia](#3-topologia)
4. [Rete: piano di controllo e servizi](#4-rete-piano-di-controllo-e-servizi)
5. [Host applicativi: RTU e SCADA](#5-host-applicativi-rtu-e-scada)
6. [Telemetria](#6-telemetria)
7. [Dashboard Smart Grid](#7-dashboard-smart-grid)
8. [Traffico di fondo RTU1 ↔ RTU2](#8-traffico-di-fondo-rtu1--rtu2)
9. [Agentic IP Lab](#9-agentic-ip-lab)
10. [Avvio, arresto, ripristino](#10-avvio-arresto-ripristino)
11. [Limiti e anomalie note](#11-limiti-e-anomalie-note)
12. [Problemi frequenti](#12-problemi-frequenti)
13. [Struttura delle cartelle](#13-struttura-delle-cartelle)
14. [PCE (variante con Pola)](#14-pce-variante-con-pola)

---

## 1. Cosa c'è

| Livello | Componente | Dove |
|---|---|---|
| Rete | 7 router Nokia SR-SIM `25.10.R1` (tipo 7750 SR-1) | container `dc1`, `dc2`, `SR1-ACC1`, `SR1-ACC2`, `ACCESS1-1/2/3` |
| Apparati | `RTU1`, `RTU2` (teleprotezione) e `SCADA` | container Linux (`network-multitool`) |
| Telemetria | `gnmic` → `prometheus` → `grafana`, più `gnmi-relay` | container |
| Applicazione | **Dashboard Smart Grid** (simulazione rete elettrica + stato live del lab) | `SmartGrid-Nokia-Dashboard/` |
| Applicazione | **Agentic IP Lab** (agente AI, digital twin, guasti iniettati sul lab) | `agentic-ip-lab/` |

Definizione del lab: [`SMART-GRID-DEMO/network.yaml`](SMART-GRID-DEMO/network.yaml) (nome `Smart-Grid`, `prefix: ""`, quindi i container hanno il nome nudo del nodo).

## 2. Indirizzi e accessi

| Cosa | Indirizzo | Note |
|---|---|---|
| Dashboard Smart Grid | http://<IP-SERVER>:3000/smart-grid.html | `node ping-service.js` (cartella `SmartGrid-Nokia-Dashboard`) |
| Home del progetto · Agentic IP Lab | http://<IP-SERVER>:3100 (Home) · http://<IP-SERVER>:3100/lab (Agentic IP Lab) | `node server.js` in `agentic-ip-lab/`; `PORT=3110` per usare un'altra porta |
| Grafana | http://<IP-SERVER>:3001 | utente `admin` / `NokiaSros1!`; accesso anonimo in sola lettura; home: *SmartGrid Nokia SR-OS — MPLS Telemetry* |
| Prometheus | http://<IP-SERVER>:9090 | retention 7 giorni |
| gnmic (metriche) | http://<IP-SERVER>:9804/metrics | esportatore Prometheus |
| gNMI sul router `dc1` | `<IP-SERVER>:57400` | tramite `gnmi-relay` (socat → `192.168.30.2:57400`) |
| Router (SSH / gNMI) | `192.168.30.x` | utente `admin` / `NokiaSros1!`; gNMI sulla 57400 **senza TLS** (`--insecure`) |

Rete di management: `smart_grid_lab_mgmt` `192.168.30.0/24`.

| Nodo | Mgmt | | Nodo | Mgmt |
|---|---|---|---|---|
| dc1 | 192.168.30.2 | | RTU1 | 192.168.30.6 |
| dc2 | 192.168.30.3 | | RTU2 | 192.168.30.7 |
| SR1-ACC1 | 192.168.30.4 | | gnmic | 192.168.30.10 |
| SR1-ACC2 | 192.168.30.5 | | gnmi-relay | 192.168.30.20 |
| ACCESS1-1 | 192.168.30.11 | | prometheus | 192.168.30.30 |
| ACCESS1-2 | 192.168.30.12 | | grafana | 192.168.30.31 |
| ACCESS1-3 | 192.168.30.13 | | SCADA | 192.168.30.50 |

Gli IP sono **fissi** (`mgmt-ipv4` in `network.yaml`): non cambiano ai restart.

Esempi:
```bash
ssh admin@192.168.30.11                                   # CLI MD-CLI di ACCESS1-1
gnmic -a 192.168.30.2:57400 -u admin -p 'NokiaSros1!' --insecure -e json_ietf \
      get --path '/state/system/oper-name'
```
Dall'host le porte 8850 degli RTU non sono raggiungibili: si usa `docker exec <RTU> wget -qO- http://localhost:8850/...` (come fa la dashboard).

## 3. Topologia

```
                          SCADA  (eth2 primario → dc2, eth1 backup → dc1)
                         ┌──────┴──────┐
              dc1 ──────────── L8 ──────────── dc2          CORE        10.0.0.1 / 10.0.0.2
               │                                │
               L1                               L2
               │                                │
          SR1-ACC1 ──────────── L7 ──────── SR1-ACC2        AGGREGAZIONE  100.0.0.1 / 100.0.0.2
               │                                │
               L5                               L6
               │                                │
          ACCESS1-1 ──L3── ACCESS1-2 ──L4── ACCESS1-3       ACCESSO       100.10.0.1 / .2 / .3
             │  │                               │  │
           RTU1 (eth1 TP, eth2 SCADA)         RTU2 (eth1 TP, eth2 SCADA)
```

### Router

| Router | System IP | Node-SID | Ruolo |
|---|---|---|---|
| dc1 | 10.0.0.1 | 20001 | core / data center; gateway VPRN SCADA |
| dc2 | 10.0.0.2 | 20002 | core / data center; gateway VPRN SCADA |
| SR1-ACC1 | 100.0.0.1 | 20003 | aggregazione |
| SR1-ACC2 | 100.0.0.2 | 20004 (aggiunto il 1 dicembre 2026) | aggregazione |
| ACCESS1-1 | 100.10.0.1 | 20010 | accesso: RTU1, VPLS 100, VPRN 200 |
| ACCESS1-2 | 100.10.0.2 | 20011 | accesso (transito) |
| ACCESS1-3 | 100.10.0.3 | 20013 | accesso: RTU2, VPLS 100 |

### Link tra router (tutti con metrica IS-IS 10)

| Link | Estremi (porta) | Subnet |
|---|---|---|
| L1 | dc1 `1/1/c1/1` ↔ SR1-ACC1 `1/1/c1/1` | 192.168.10.0/29 |
| L2 | dc2 `1/1/c1/1` ↔ SR1-ACC2 `1/1/c1/1` | 192.168.20.0/29 |
| L3 | ACCESS1-1 `1/1/c1/1` ↔ ACCESS1-2 `1/1/c1/1` | 192.168.70.0/29 |
| L4 | ACCESS1-2 `1/1/c2/1` ↔ ACCESS1-3 `1/1/c1/1` | 192.168.80.0/29 |
| L5 | SR1-ACC1 `1/1/c2/1` ↔ ACCESS1-1 `1/1/c2/1` | 192.168.50.0/29 |
| L6 | SR1-ACC2 `1/1/c2/1` ↔ ACCESS1-3 `1/1/c2/1` | 192.168.60.0/29 |
| L7 | SR1-ACC1 `1/1/c3/1` ↔ SR1-ACC2 `1/1/c3/1` | 192.168.10.24/29 |
| L8 | dc1 `1/1/c2/1` ↔ dc2 `1/1/c2/1` | 172.10.0.0/29 |

(Le porte `1/1/cX/1` sono breakout da 100G dichiarati dal config; i nomi `L1`…`L8` sono quelli usati da Agentic IP Lab.)

### Collegamenti degli apparati

| Apparato | Interfaccia | Indirizzo | Collegato a | Uso |
|---|---|---|---|---|
| RTU1 | eth1 | 192.168.100.3/24 | ACCESS1-1 `1/1/c3/1` | teleprotezione (VPLS 100) |
| RTU1 | eth2 | 192.168.200.20/29 | ACCESS1-1 `1/1/c4/1` | SCADA (VPRN 200) |
| RTU2 | eth1 | 192.168.100.4/24 | ACCESS1-3 `1/1/c3/1` | teleprotezione (VPLS 100) |
| RTU2 | eth2 | 192.168.200.10/29 | ACCESS1-3 `1/1/c4/1` | **non servita** (nessuna VPRN su ACCESS1-3) |
| SCADA | eth2 | 192.168.200.1/29 | dc2 `1/1/c3/1` | primario |
| SCADA | eth1 | — | dc1 `1/1/c3/1` | backup (failover) |

## 4. Rete: piano di controllo e servizi

- **IGP:** IS-IS **istanza 1**, livello 2 (l'istanza 0 sui dc è vuota), metrica 10 su ogni link.
- **Segment Routing MPLS** (SRGB 20000–40000, verificato su dc1) con **TI-LFA** su tutti i nodi: dopo un guasto il traffico passa al percorso di backup in ~35 ms.
- **BGP:** AS 65000, iBGP VPN-IPv4 tra ACCESS1-1 e i due dc (gruppo `SCADA`, 2 sessioni Established).
- **Servizi:**

| Servizio | Tipo | Dove | Cosa trasporta |
|---|---|---|---|
| 100 `TELEPROTECTION` | VPLS (spoke-sdp 100:100, **SDP 100 legato all'LSP SR-TE**, `sr-isis false`) | ACCESS1-1 ↔ ACCESS1-3, SAP `1/1/c3/1` | GOOSE RTU1 ↔ RTU2, rete 192.168.100.0/24 |
| 200 `SCADA` / `RTU-SCADA` | VPRN (RD/RT 65000:200) | dc1, dc2 (gateway 192.168.200.2) e ACCESS1-1 (gateway 192.168.200.21) | IEC 104 SCADA ↔ RTU1, rete 192.168.200.0/29 |

- **Flex-Algo 128 e LSP SR-TE** (configurazione generata da `agentic-ip-lab/bin/lab-config.js`, vedi §9): la teleprotezione è sensibile a **delay e jitter**. Flex-Algo 128 con metrica `delay` è attivo su tutti i router (SID Flex-Algo 21001–21013, ritardo statico per interfaccia, admin-group `high-jitter` escluso dalla definizione). L'SDP 100 usa gli LSP SR-TE `to-ACCESS1-3` (ACCESS1-1) e `TO-ACCESS1-1` (ACCESS1-3): percorso primario **dinamico** `delay-dynamic` (CSPF con `metric-type delay`, senza hop) e standby `to-ACCESS1-3-backup` / `to-ACCESS1-1-backup` (hop `loose` via SR1-ACC1 / SR1-ACC2). Stato verificato il 6 novembre 2026: LSP, standby e SDP `up`, `check` allineato. Si vedono con `show router mpls sr-te-lsp path` (non con `show router mpls lsp`).
- **Cosa serve perché l'LSP segua il ritardo** (scoperto sul lab): interfacce IS-IS dei link `point-to-point` (con `broadcast` i pseudonodi lasciano il ritardo incompleto e il CSPF restituisce metrica 16777215); `advertise-delay` e `traffic-engineering` in IS-IS su tutti i router; **ogni interfaccia di link abilitata sia in `mpls` sia in `rsvp`** (il CSPF scarta gli altri link: senza, l'alternativa via SR1-ACC1/SR1-ACC2 non è calcolabile). Un LSP SR-TE **non si riottimizza da solo** quando cambia il ritardo, nemmeno con `delay-metric-limit` o `resignal-on-igp-event`: serve il comando operativo `tools perform router "Base" mpls resignal sr-te-lsp "<lsp>" path "<path>"` (solo MD-CLI/SSH), che l'Agentic IP Lab esegue dopo ogni variazione di ritardo.
- **Percorso normale della teleprotezione:** ACCESS1-1 → ACCESS1-2 → ACCESS1-3 (L3, L4, ritardo 1,2 ms); alternativa a ritardo minimo: L5 → L7 → L6 via SR1-ACC1 e SR1-ACC2 (1,3 ms), scelta dall'LSP quando L3 o L4 peggiorano.

Comandi utili sul router:
```
show router isis 1 adjacency          show router bgp neighbor
show service service-using             show router mpls sr-te-lsp
show system license                    show port
```

## 5. Host applicativi: RTU e SCADA

| Host | Processi | Porte |
|---|---|---|
| RTU1, RTU2 | `tpt-daemon.py` (GOOSE, generatore di carico, API) e `rtu_responder.py` (server IEC 104) | GOOSE UDP **61850**, carico UDP **61851**, API HTTP **8850**, IEC 104 TCP **2404** |
| SCADA | `scada_server.py` (client IEC 104 con failover primario/backup) | — |

- **Teleprotezione (`tpt-daemon.py`):** macchina a stati IEC 61850-8-1 (GOOSE su UDP, codifica BER): battito ogni 1000 ms, raffica di ritrasmissioni a ogni trip/clear. Un trip ricevuto dal peer viene specchiato (intertripping); il clear resta un'azione esplicita dell'operatore. API: `/status /log /start /stop /trip /clear /telemetry /load /load/start /load/stop`.
- **SCADA ↔ RTU1:** IEC 60870-5-104 su TCP/2404; se il collegamento primario cade, `failover.sh` sposta il servizio sul backup (documentazione in `SMART-GRID-DEMO/scada-simulator/README.md`).
- **Servizi L2 con VLAN (traffico taggato):** per ogni servizio L2 l'RTU ha una sotto-interfaccia `eth1.<vlan>` (802.1Q) sul collegamento `eth1`, creata dal registro dei servizi (`services/`); oggi c'è la VLAN 200 (RTU1 172.16.200.1/24, RTU2 172.16.200.2/24). Vedi [`services/README.md`](services/README.md).
- **File montati nei container** (da `network.yaml`): `./scripts/tpt-daemon.py` → `/app/tpt-daemon.py` e `./scada-simulator` → `/opt/scada`, entrambi relativi a **`SMART-GRID-DEMO/`**. Il daemon eseguito è quello di `SMART-GRID-DEMO/scripts/`, non quello di `SmartGrid-Nokia-Dashboard/scripts/`: vedi [rilascio del daemon](#rilasciare-un-nuovo-tpt-daemonpy).

## 6. Telemetria

```
router (gNMI :57400) ──► gnmic (:9804, esportatore) ──► Prometheus (:9090, scrape 15 s) ──► Grafana (:3001)
```
- **gnmic** sottoscrive i 7 router: contatori e stato porte (ogni 10 s), stato interfacce e IS-IS (on-change), statistiche IS-IS, BGP, LSP, tabella di routing (ogni 30 s).
- **Prometheus** applica tre regole di registrazione: `interface_traffic_rate_in_bps`, `interface_traffic_rate_out_bps`, `interface_oper_state`.
- **Grafana** (configurazione in `SMART-GRID-DEMO/configs/grafana/`): dashboard `smart-grid-mpls` (43 pannelli, è la home) e `network-telemetry`, con il plugin *flow panel*.
- Il backend della dashboard (§7) interroga i router direttamente con `gnmic` sull'host, non passa da Prometheus.

## 7. Dashboard Smart Grid

`SmartGrid-Nokia-Dashboard/` — backend Node.js `ping-service.js` (porta **3000**, serve anche le pagine) e pagina principale `smart-grid.html`. Contenuto:
- simulazione animata della rete elettrica (4 centrali, sottostazioni, alimentatori, città) legata allo stato della rete di telecomunicazione;
- topologia MPLS live, con link guasti in rosso lampeggiante, popup di telemetria dei nodi (porte, interfacce, adiacenze IS-IS, Segment Routing);
- pannello teleprotezione GOOSE con comandi Trip/Clear verso entrambi gli RTU;
- **LSP SR-TE sulla mappa «MPLS Network»**: mostra il **percorso reale** degli LSP della teleprotezione (andata e ritorno), letto dai router via gNMI (`GET /api/mpls/srte-lsp`, `actual-route-hop-list`): alone viola, dash animati con frecce, hop numerati, percorso precedente in rosso per 30 s dopo un cambio, barra riassuntiva e legenda, nello stile dell'Agentic IP Lab. La dimensione della topologia si regola con `max-width` in `smart-grid.css` (`.mpls-diagram`). Serve riavviare `ping-service.js` dopo l'aggiornamento dell'API;
- **Fault simulation** (interruttore «ACCESS1-1 Node Isolation»): spegne le porte del nodo via gNMI (`POST /api/sim/port-state`);
- pagine accessorie: `telemetry.html`, `network-topology.html`, `tpt-simulator.html`, `turbine.html`, `diagrams.html`, `index.html`.

Dettagli, API e configurazione: `SmartGrid-Nokia-Dashboard/README.md` e `SmartGrid-Documento-Tecnico.md`. La configurazione è in `config.json` (nodi, IP, RTU, porte dei servizi).

## 8. Traffico di fondo RTU1 ↔ RTU2

Di suo la teleprotezione scambia solo il battito GOOSE (**~1,4 kbit/s** per direzione). Il daemon include un generatore di carico UDP (porta 61851, indipendente dal GOOSE).

```bash
cd SmartGrid-Nokia-Dashboard
./scripts/traffic-load.sh profile high     # 10 Mbit/s per direzione (low = 2, medium = 6)
./scripts/traffic-load.sh start 8 1472     # personalizzato: Mbit/s [byte per pacchetto]
./scripts/traffic-load.sh status           # velocità misurate, perdita, ritardo, salute del GOOSE
./scripts/traffic-load.sh measure 10       # controllo indipendente dai contatori di eth1
./scripts/traffic-load.sh stop
```
Il carico è **attivo ora a 10 Mbit/s** (profilo `high`). Nelle prove la perdita è stata 0% per ore a ritmo costante; il contatore cumulativo dopo oltre un'ora segna 0,01–0,15% (qualche migliaio di pacchetti su milioni, probabilmente durante interventi sul lab). Il carico **non riparte da solo** dopo il riavvio dei container o dei daemon.

**Limite misurato:** SR-SIM 25.10 inoltra al massimo **~1000 pacchetti/s per porta d'ingresso**, qualunque sia la dimensione del pacchetto o il numero di flussi (i pacchetti arrivano al container del router ma il piano dati ne conta 1000/s; le code non perdono nulla). Quindi la banda massima è `1000 × dimensione del pacchetto`: con le porte SAP da 1514 byte circa **12 Mbit/s**. Il limite è per porta, non per nodo (il traffico SCADA, che entra da un'altra porta, non ne risente).

**Protezioni del generatore:** tetto a 900 pacchetti/s (il GOOSE passa dalla stessa porta e deve restare in grado di passare); si mette in pausa se il GOOSE tace per 10 s e riparte da solo dopo 5 s di GOOSE regolare (al massimo 3 volte in 10 minuti); uno stop esplicito è definitivo.

**Per superare i 12 Mbit/s** servono pacchetti più grandi: alzare l'MTU delle porte SAP `1/1/c3/1` di ACCESS1-1 e ACCESS1-3 (ora 1514) e quella del servizio VPLS 100. Le porte di rete (8936) e le `eth1` degli RTU (9500) lo permettono già; con pacchetti da 9000 byte gli stessi 1000 pkt/s porterebbero ~70 Mbit/s. È una modifica di configurazione dei router, **non applicata**.

Test del generatore (solo loopback, non toccano il lab): `python3 scripts/test_load_generator.py`.

### Generatore di traffico verso le interfacce dei router (RETROGEN)

`Traffic-Gen-V1/retrogen/` contiene RETROGEN (generatore TCP/UDP, L2 e L3) e `lab_traffic.py`, che conosce router, interfacce, porte e MAC del lab e manda traffico a una singola interfaccia (`mgmt`, link, `system`, interfacce VPRN) lanciando retrogen nel container giusto (il router vicino per i link, un host per le VPRN). Default prudente: 100 pkt/s per 10 s, massimo 900 pkt/s per porta.

```bash
cd Traffic-Gen-V1/retrogen
./lab_traffic.py list ACCESS1-1 --paths                      # interfacce e da dove si raggiungono
./lab_traffic.py send ACCESS1-2:TO-ACCESS1-1 --rate 50 --duration 10
./lab_traffic.py                                             # menu interattivo
```
Dettagli, opzioni e limiti nel `README.md` di quella cartella. Indipendente dal generatore di carico RTU1↔RTU2 descritto sopra.

### Rilasciare un nuovo `tpt-daemon.py`
1. Copiare **in place** il file nella cartella montata: `cat SmartGrid-Nokia-Dashboard/scripts/tpt-daemon.py > SMART-GRID-DEMO/scripts/tpt-daemon.py` (stesso inode, così il bind mount lo vede).
2. Verificare **dentro** il container: `docker exec RTU1 md5sum /app/tpt-daemon.py` (e `grep` di una stringa nuova). `install-tpt.sh` non basta: salta la copia se il file esiste già.
3. Riavviare i due daemon (un processo Python tiene in memoria il codice vecchio), con gli stessi argomenti di `network.yaml`:
```bash
docker exec RTU1 sh -c "pkill -f '^python3 /app/tpt-daemon.py'"
docker exec -d RTU1 sh -c "nohup python3 /app/tpt-daemon.py --local 192.168.100.3 --peer 192.168.100.4 --api-port 8850 --auto-start --sim-telemetry >/tmp/tpt-daemon.log 2>&1 </dev/null &"
# RTU2: --local 192.168.100.4 --peer 192.168.100.3
```
Il riavvio interrompe il GOOSE per qualche secondo e ferma il carico di fondo.

## 9. Agentic IP Lab

`agentic-ip-lab/` — demo interattiva (Node.js ≥ 18, nessuna dipendenza) del ciclo di controllo agentico del white paper Appledore/Nokia: **intento → osserva → decidi (digital twin + guardrail) → agisci → verifica**, con approvazione umana, rollback ed escalation. Documentazione completa nel suo `README.md`.

- **Modello:** `config.json` descrive i 7 router, gli 8 link, gli host e i due servizi (`S-TP`, `S-SCADA`); i test confrontano questa descrizione con `network.yaml` (`node bin/check-lab.js`).
- **Scenari:** degrado ottico silenzioso (L3), **aumento di latenza** (L3, +3 s) e **aumento di jitter** (L3), taglio fibra (L4), change errato (L6), picco di traffico SCADA, nodo spento (SR1-ACC1). Con latenza e jitter la rete si autocorregge (Flex-Algo + ricalcolo dell'LSP): l'agente attende, verifica e documenta senza cambiare nulla; interviene (standby dell'LSP o metrica IS-IS) solo se non basta. Cervello opzionale **Claude** (`ANTHROPIC_API_KEY` in `agentic-ip-lab/.env`).
- **Claude come cervello dell'agente** (facoltativo): `npm install` in `agentic-ip-lab/`, poi `ANTHROPIC_API_KEY=…` nel file `agentic-ip-lab/.env` (mai nel repository), riavvio del server e selezione di **Claude** nella sezione «Cervello». Guida passo per passo, variabili (`AGENT_MODEL`, `AGENT_EFFORT`, proxy) e risoluzione dei problemi in [`agentic-ip-lab/README.md`](agentic-ip-lab/README.md#cervello-claude-claude-decide).
- **Iniezione reale sul lab** (attiva di default): quando l'interfaccia simula un guasto, viene eseguito sui router veri.

| Guasto | Effetto reale |
|---|---|
| taglio fibra, change errato | `admin-state disable` delle due porte (gNMI) |
| nodo spento | spegne tutte le porte del nodo, comprese le SAP verso RTU/SCADA (il management resta su) |
| degrado ottico | perdita di pacchetti crescente (`tc netem`) sulle interfacce, poi perdita di segnale |
| picco di traffico SCADA | `iperf3` SCADA → RTU1 in scala 1:100 (tetto 30 Mbit/s) |
| aumento di latenza / jitter | `tc netem delay` (con coda ampia sopra i 500 ms) + ritardo statico dell'interfaccia (`if-attribute delay static`) + admin-group `high-jitter` oltre soglia; poi `resignal` esplicito degli LSP |
| metrica IS-IS dell'agente | scritta sui due router, cancellata al rollback |
| SDP/LSP dell'agente | solo le deviazioni dalla base (percorso primario spento, SDP su `sr-isis`), in una richiesta atomica |

- **Sicurezza:** tutto è reversibile e tracciato in `agentic-ip-lab/.lab-state.json`; si toccano solo porte e metriche cambiate dal driver (una porta già spenta dall'operatore non viene toccata né riaccesa). Reset, «Ripara» e l'uscita del server (`SIGINT`/`SIGTERM`) ripristinano il lab; all'avvio vengono annullati i residui di un'esecuzione interrotta. Non esegue mai `docker stop` né `admin save`. Dopo un crash: `node bin/restore-lab.js` (o `--force`). `CLAB_EXEC=0 node server.js` = prova a secco, senza comandi.
- **Percorso reale degli LSP:** in modalità reale il driver legge ogni 5 s gli hop effettivi dei due LSP dai router e la dashboard li mostra come «letti dal router» (altrimenti «simulati»). Se il router non ricalcola lo dice.
- **Configurazione dei router:** `node bin/lab-config.js plan|mdcli|check|apply|rollback` genera da `config.json` le fasi `p2p` → `foundation` → `lsp` → `sdp` → `trigger` (Flex-Algo, LSP, SDP 100). `apply` richiede `--yes` e non salva mai su disco; `check` è in sola lettura. Dettagli e limiti nel README di `agentic-ip-lab/`.
- **Ripristino automatico:** quando un guasto viene riparato, l'agente annulla i propri change (percorso primario dell'LSP riacceso, metrica, limite di banda) con un incidente «Ripristino», soggetto a twin, guardrail e approvazione secondo il livello di autonomia.
- **Lock MD-CLI:** con una sessione `configure exclusive` aperta le scritture gNMI falliscono: il driver lo segnala (scheda «Lab reale») e riprova da solo.
- **Stato attuale:** il server sulla porta 3100 è in modalità **reale**.
- **Interazioni da conoscere:** l'interruttore *Fault simulation* della dashboard e Agentic IP Lab agiscono entrambi sull'`admin-state` delle porte: non usarli insieme sugli stessi link. Se un guasto isola gli RTU per più di 10 s, il generatore di carico (§8) si mette in pausa e riparte da solo a GOOSE ripristinato.
- **Interfaccia:** nello stile della dashboard Smart Grid (carta grigio-beige, Archivo + IBM Plex Mono), con stepper del ciclo di controllo, telemetria del link selezionato con le soglie dell'agente e scheda «Lab reale» con ogni comando eseguito.

## 10. Avvio, arresto, ripristino

### Due script, due compiti: `lab.sh` e `start-all.sh`

Il progetto ha due parti che si avviano separatamente:

- **il laboratorio di rete**: i container di containerlab (7 router SR-SIM, RTU1, RTU2, SCADA, telemetria e, nella variante con PCE, Pola, GoBGP e pce-bridge);
- **le applicazioni web**: la Smart Grid Dashboard (`ping-service.js`, porta 3000) e l'Agentic IP Lab con la Home del progetto (`server.js`, porta 3100), processi Node.js che girano sull'host e parlano con il laboratorio.

| | `lab.sh` | `start-all.sh` |
|---|---|---|
| **Che cosa avvia** | il **laboratorio di rete** (containerlab) | le **applicazioni web** (dashboard e Agentic IP Lab / Home) |
| **Che cosa sceglie** | il tipo di lab: standard, con PCE, con PCE + servizi L2 | l'indirizzo su cui pubblicare i web server (`LAB_BIND`) |
| **Che cosa fa in più** | stato del lab, riparazione di RTU/SCADA, riapplicazione dei servizi L2 dal registro, arresto del lab | apre il browser; resta in primo piano e con Ctrl+C ferma i servizi che ha avviato (l'Agentic IP Lab prima ripristina il lab) |
| **Come si usa** | menu interattivo a frecce (in inglese) o comandi diretti: `./lab.sh pce` | `bash start-all.sh` (opzioni `--host`, `--reconfigure`, `--no-open`, `--sim`, `--supervised`) |
| **Quanto dura** | minuti: crea o ricrea i router | secondi |
| **Script che usa** | `SMART-GRID-DEMO/pce/pce-up.sh`, `pce-down.sh`, `SmartGrid-Nokia-Dashboard/services.js` | `ping-service.js`, `agentic-ip-lab/server.js` |
| **Quando** | per scegliere o cambiare il laboratorio, dopo un riavvio dell'host | sempre, perché la dashboard e la Home siano raggiungibili |

Come lavorano insieme:

- **Prima installazione:** `./lab.sh` per avviare il laboratorio, poi `bash start-all.sh` per le applicazioni web. Alla prima esecuzione `start-all.sh` chiede l'indirizzo di ascolto e lo salva in `.env`.
- **Servizio systemd (consigliato su un server):** `start-all.sh` può girare come servizio utente, così le applicazioni web ripartono da sole se si fermano e all'avvio della macchina:
  ```ini
  # ~/.config/systemd/user/smartgrid.service
  [Unit]
  Description=Smart Grid Dashboard + Agentic IP Lab
  After=network-online.target

  [Service]
  Type=simple
  WorkingDirectory=%h/SMART-GRID-LAB
  ExecStart=/bin/bash %h/SMART-GRID-LAB/start-all.sh --no-open --supervised
  Restart=always
  RestartSec=5
  TimeoutStopSec=60

  [Install]
  WantedBy=default.target
  ```
  ```bash
  systemctl --user daemon-reload && systemctl --user enable --now smartgrid
  sudo loginctl enable-linger $USER          # il servizio parte anche senza una sessione aperta
  ```
  Il servizio non può fare domande: l'indirizzo va scelto prima, una volta, con `bash start-all.sh` interattivo oppure con `--host <IP>`.
- **Cambio di laboratorio:** quando `lab.sh` ricrea i router (attraverso `pce-up.sh`/`pce-down.sh`) ferma il servizio `smartgrid` e lo riavvia alla fine; senza il servizio, dopo `lab.sh` si rilancia `start-all.sh` se le applicazioni web non sono in esecuzione.
- **Arresto:** «Stop the lab» di `lab.sh` ferma il laboratorio e anche il servizio `smartgrid`; `start-all.sh` avviato a mano si ferma con Ctrl+C.

### Requisiti

| Ambiente | Python | Programmi |
|---|---|---|
| Lab: Linux, oppure devcontainer sul Mac | [`requirements.txt`](requirements.txt) (PyYAML) | Docker, containerlab ≥ 0.69, Node.js ≥ 18, `gnmic`, `sshpass`, `git`, `curl`, `sudo`; immagine SR-SIM e licenza Nokia |
| Mac, fuori dal devcontainer | nessun pacchetto (`unoq/ponte_udp.py` usa solo la libreria standard) | OrbStack, `python3` |
| Arduino UNO Q | Pillow, solo per il display e-ink: `sudo apt install python3-pil fonts-dejavu-core` | installati dagli script in `unoq/` |
| Test e prove Modbus della RTU, su un PC | [`unoq/smartgrid-arduino/requirements.txt`](unoq/smartgrid-arduino/requirements.txt), Python ≥ 3.10 | `g++` |

Nel devcontainer i programmi e PyYAML ci sono già (immagine di base e `.devcontainer/setup.sh`); immagine SR-SIM e licenza vanno caricate a mano ([`docs/pce/README.md`](docs/pce/README.md), §3). Su Linux senza devcontainer PyYAML si installa con `sudo apt install python3-yaml` oppure `pip install -r requirements.txt`: serve anche al `python3` di root, perché `pce-up.sh` lo usa con `sudo`.

### Avvio guidato (consigliato)

`lab.sh` è un'applicazione da terminale (in inglese, con uno stile neon «cyberpunk») che chiede quale laboratorio avviare e lo avvia con le configurazioni giuste.

```bash
cd SMART-GRID-LAB
./lab.sh            # oppure: make lab
```

| Voce del menu | Cosa fa |
|---|---|
| **Standard lab** | lab standard (`network.yaml`): 7 router, RTU, SCADA, telemetria, dashboard |
| **Lab with PCE** | lab con PCE (`network.pce.yaml`): in più Pola, GoBGP (BGP-LS), pce-bridge e la vista `/pce.html` (§14) |
| **Lab with PCE + L2 services** | lab con PCE, poi riapplica tutti i servizi L2 del registro `services/` (LSP del PCE, router, sotto-interfacce degli RTU) e li verifica |
| **Apply saved L2 services** | riapplica i servizi del registro al lab in esecuzione |
| **Lab status** | router, dashboard, GOOSE, sessioni PCEP, TED, VLAN 200 |
| **Repair RTU/SCADA** | se `apk add python3` è fallito o un daemon manca, reinstalla python3 e rilancia solo i daemon mancanti (dalle righe `exec` della topologia) |
| **Stop the lab** | `clab destroy` senza `--cleanup` (`clab-Smart-Grid/` resta) e ferma il servizio `smartgrid` |

Scegliendo un avvio, «Apply saved L2 services» o «Stop the lab» si apre prima una **pagina di descrizione**: cos'è quel laboratorio, lo schema della topologia, cosa viene avviato, cosa si può fare dopo, i servizi del registro (dove servono) e che cosa succede rispetto al lab in esecuzione (creato, ricreato, sostituito o solo aggiornato). In fondo si sceglie **▶ Start** o **◀ Back** con ←/→; la pagina vale come conferma. «Lab status» e «Repair RTU/SCADA» partono subito.

Tasti: **↑/↓** (o j/k) per muoversi, **Invio** per scegliere, **1–8** per saltare a una voce, **q** o **Esc** per uscire. Le conferme si scelgono con **←/→** e partono da **No**, così un Invio distratto non ricrea il lab. Senza un terminale interattivo (per esempio in una pipe) il menu diventa numerato. `NO_ANIM=1` salta la sequenza di avvio, `NO_COLOR=1` toglie i colori.

Gli stessi comandi senza menu, utili negli script:
```bash
./lab.sh standard [--yes]     # lab standard
./lab.sh pce [--yes]          # lab con PCE
./lab.sh pce-services [--yes] # lab con PCE + servizi L2 del registro
./lab.sh services             # riapplica i servizi L2 al lab in esecuzione
./lab.sh status               # stato
./lab.sh fix                  # controllo e riparazione di RTU1, RTU2 e SCADA
./lab.sh stop [--yes]         # ferma il lab
```

- **Passare da un tipo di lab all'altro ricrea i router** (dagli startup-config, senza `--cleanup`): le modifiche non salvate sui router (`admin save`) si perdono, e GOOSE, telemetria e dashboard si fermano per alcuni minuti. Per questo `lab.sh` chiede conferma; `--yes` la salta.
- Dopo ogni avvio controlla RTU1, RTU2 e SCADA e ripara i daemon mancanti.
- Riusa gli script del progetto (`SMART-GRID-DEMO/pce/pce-up.sh`, `pce-down.sh`, `SmartGrid-Nokia-Dashboard/services.js`): i messaggi che stampano durante l'avvio sono in italiano.

### Indirizzo dei web server (installazione su un server remoto)

La dashboard (porta 3000) e la Home / Agentic IP Lab (porta 3100) devono ascoltare su un indirizzo che i client possono raggiungere. **Alla prima esecuzione interattiva** `start-all.sh` elenca gli IP del server (escluse le interfacce interne di Docker e containerlab) e chiede quale usare:

```
Su quale indirizzo vuoi pubblicare la dashboard (porta 3000) e la Home / Agentic IP Lab (porta 3100)?
  1) 172.18.172.179   interfaccia eno1
  2) 0.0.0.0          tutte le interfacce
  3) 127.0.0.1        solo questo server (nessun accesso remoto)
  4) un altro indirizzo
```

La scelta viene salvata in `.env` nella radice (`LAB_BIND=…`, file non versionato; modello in `.env.example`) e riusata ai prossimi avvii, anche dal servizio systemd, che non può fare domande.

```bash
bash start-all.sh --host 192.0.2.10     # imposta l'indirizzo senza domande (e lo salva)
bash start-all.sh --reconfigure         # richiede di nuovo l'indirizzo
```

- Senza `LAB_BIND` (e senza terminale) resta il comportamento precedente: dashboard su tutte le interfacce, Agentic IP Lab su `HOST` di `agentic-ip-lab/.env` (default `127.0.0.1`, solo locale).
- `lab.sh` e `scenarios/run.py` leggono lo stesso `LAB_BIND` per raggiungere la dashboard. Le pagine web usano sempre l'indirizzo da cui sono state aperte.
- ⚠ I web server non hanno autenticazione e la dashboard può cambiare la configurazione dei router (servizi L2, LSP del PCE): su una rete condivisa conviene limitare le porte 3000 e 3100 con un firewall.

### Avvio completo
```bash
cd SMART-GRID-LAB/SMART-GRID-DEMO
bash start-lab.sh                 # clab deploy + avvio di ping-service.js (porta 3000, log /tmp/ping-service.log)
bash start-lab.sh --redeploy      # prima distrugge il lab (senza --cleanup), poi lo ricrea; oggi è preferibile ./lab.sh
```
Poi:
```bash
cd ..                                       # radice del repository
bash start-all.sh                           # Smart Grid Dashboard (3000) + Agentic IP Lab (3100) con un solo comando; Ctrl+C li ferma
bash start-all.sh --sim                     # idem, ma l'Agentic IP Lab usa solo il simulatore e non tocca i router
bash start-all.sh --no-open                 # non apre il browser
cd SmartGrid-Nokia-Dashboard && ./scripts/traffic-load.sh profile high    # traffico di fondo (§8)
```
`start-all.sh` apre nel browser, in quest'ordine, la Home del progetto (`http://localhost:3100/home`, da cui si raggiungono le dashboard), la Smart Grid Dashboard e l'Agentic IP Lab. Resta in primo piano e scrive i log in `/tmp/ping-service.log` e `/tmp/agentic-ip-lab.log`. Un servizio già in ascolto sulla sua porta (per esempio la dashboard avviata da `start-lab.sh`) non viene riavviato né fermato: all'uscita ferma solo quelli che ha avviato. L'Agentic IP Lab riceve `SIGTERM` e riporta il lab com'era prima di uscire (fino a mezzo minuto). Per avviarne uno solo: `cd agentic-ip-lab && node server.js` (porta 3100: Home del progetto su `/`, Agentic IP Lab su `/lab`).
Gli IP sono fissi e i daemon degli RTU partono da soli (`exec` in `network.yaml`); i router impiegano alcuni minuti ad avviarsi.

### Verifica rapida
```bash
docker ps --format '{{.Names}}\t{{.Status}}'                  # 14 container del lab
ssh admin@192.168.30.11 'show router isis 1 adjacency'        # adiacenze attese: dc 2, aggregazione 3, accesso 2
./scripts/traffic-load.sh status                              # RTU: GOOSE e carico
node agentic-ip-lab/bin/check-lab.js       # modello dell'agente allineato a network.yaml
```

### Configurazione e persistenza
- La configurazione di avvio dei router è in `SMART-GRID-DEMO/clab-Smart-Grid/<nodo>/A/config/cf3/config.cfg`. **Le modifiche non salvate (`admin save`) si perdono al riavvio del router.**
- ⚠ `clab destroy --cleanup` rimuove la cartella del lab (nessuno script del progetto lo usa più): fai prima una copia di `clab-Smart-Grid/` se contiene configurazioni salvate che vuoi conservare.
- Per le modifiche permanenti: modificare la configurazione, poi `admin save` su ogni nodo toccato.

### Arresto
```bash
./lab.sh stop                                                  # consigliato: ferma lab e servizio smartgrid
cd SMART-GRID-DEMO && sudo clab destroy -t network.yaml        # a mano (senza --cleanup: clab-Smart-Grid/ resta)
```
Prima di fermare Agentic IP Lab con un guasto attivo usa `SIGTERM` (non `kill -9`): ripristina il lab prima di uscire.

## 11. Limiti e anomalie note

| Tema | Cosa | Effetto / cosa fare |
|---|---|---|
| **Licenza** | la licenza SR-SIM (`license.txt`, «Standard», `TiMOS-[BC]-25.*`) **è stata rinnovata: valida fino al 10 febbraio 2027** (`show system license`) | dopo la scadenza i router non ripartono: rinnovarla prima |
| Prestazioni | ~1000 pacchetti/s per porta d'ingresso (§8) | banda massima ~12 Mbit/s con pacchetti da 1514 byte |
| Segment Routing | _Risolto il 1 dicembre 2026:_ SR1-ACC2 aveva il Node-SID mancante, ora ha 20004 (config salvata sul router e in `saved-configs/`). L'originale è in `saved-configs/orig-pre-pce/` | — |
| Nomi interfaccia | su SR1-ACC2 l'interfaccia `TO-DC1` è collegata a **dc2**; su SR1-ACC1 l'interfaccia verso ACCESS1-1 si chiama `TO-ACCESS-1-1` (con trattino in più) | solo estetico, ma attenzione negli script che usano i nomi |
| Servizio SCADA di RTU2 | RTU2 ha `eth2` 192.168.200.10/29 ma ACCESS1-3 non ha la VPRN 200 | la gamba SCADA di RTU2 non è servita; il SCADA parla solo con RTU1 |
| IS-IS | sui dc esiste un'istanza `isis 0` vuota | usare sempre l'istanza **1** nei comandi e nei path gNMI |
| Etichette | nella mappa MPLS di `smart-grid.html` e in `diagrams.html` RTU1 e RTU2 hanno gli IP di management **scambiati** (reali: RTU1 `.6`, RTU2 `.7`; `telemetry.html` è corretto) | solo documentazione a video |
| README della dashboard | in inglese e meno aggiornato di questo (per esempio sull'apertura del file locale) | la pagina è servita da http://<IP-SERVER>:3000/smart-grid.html |
| Rete dei container | i container non hanno accesso diretto a Internet; `network.yaml` usa il proxy `http://<IP-PROXY>:8000` (impostabile con `LAB_HTTP_PROXY`, vedi `SMART-GRID-DEMO/.env.example`) per `apk` | per installare pacchetti serve il proxy |
| Privilegi | `tc` e `nsenter` richiedono `sudo` senza password (presente) | necessario per la perdita di pacchetti (`netem`) di Agentic IP Lab |

## 12. Problemi frequenti

| Sintomo | Causa probabile | Rimedio |
|---|---|---|
| Da un altro PC la dashboard o la Home non si aprono | i web server ascoltano solo in locale (`127.0.0.1`) o su un indirizzo non raggiungibile | `bash start-all.sh --reconfigure` (o `--host <IP>`) e scegli un IP del server; controlla il firewall sulle porte 3000 e 3100 |
| La dashboard mostra tutto offline o «Backend checking…» | `ping-service.js` fermo | da `SmartGrid-Nokia-Dashboard/`: `NO_PROXY=localhost,127.0.0.1,192.168.30.*,192.168.100.*,192.168.200.* nohup node ping-service.js > /tmp/ping-service.log 2>&1 &` (`start-lab.sh` rifà anche il deploy del lab) |
| `peer_alive: false` sugli RTU | GOOSE interrotto (porta spenta, nodo isolato, daemon fermo) | controllare le porte `1/1/c3/1`; `docker exec RTU1 ps` |
| Daemon di RTU o SCADA non partiti dopo un deploy (`apk add python3` fallito) | proxy momentaneamente irraggiungibile durante il deploy | `./lab.sh fix` (reinstalla python3 e rilancia solo i daemon mancanti) |
| Il carico di fondo è a zero | si è fermato (restart dei daemon, pausa per GOOSE perso, stop esplicito) | `./scripts/traffic-load.sh status` poi `profile high` |
| Un link resta «giù» dopo una prova | guasto iniettato non ripristinato (crash) | `node agentic-ip-lab/bin/restore-lab.js --force` |
| `gnmic` risponde «tls: first record does not look like a TLS handshake» | manca `--insecure` | usare `--insecure` (e `skip-verify` non basta) |
| Guasto iniettato ma nessun cambiamento sui router | sessione MD-CLI **esclusiva** aperta (`MGMT_CORE #2052`) | `show system management-interface configuration-sessions`; chiudere con `discard` e `quit-config`: il driver riprova da solo |
| LSP SR-TE giù con `no-cspf-route-to-destination` / `delayMetricLimitExceeded` | interfacce IS-IS broadcast (ritardo incompleto) o link senza `mpls`/`rsvp` abilitati | `node agentic-ip-lab/bin/lab-config.js check`, poi fasi `p2p` e `foundation` (vedi §4) |
| Metrica o configurazione sparite dopo un riavvio | non era stato fatto `admin save` | rifare la modifica e salvare |
| Nuovo `tpt-daemon.py` che «non fa effetto» | il container esegue la copia di `SMART-GRID-DEMO/scripts/` o il processo non è stato riavviato | vedi «Rilasciare un nuovo `tpt-daemon.py`» |

## 13. Struttura delle cartelle

```
SMART-GRID-LAB/
├── README.md, README.en.md            questo file, in italiano e in inglese
├── .github/workflows/checks.yml       CI: shellcheck, sintassi JS/Python/JSON, test dei servizi L2, allineamento di build.py
├── SMART-GRID-DEMO/                   definizione e stato del lab containerlab
│   ├── network.yaml                   topologia (fonte di verità), host, telemetria
│   ├── start-lab.sh                   deploy del lab + avvio del backend della dashboard
│   ├── license.txt                    licenza SR-SIM (scade il 10/02/2027)
│   ├── gnmic.yaml                     sottoscrizioni gNMI
│   ├── configs/prometheus, configs/grafana   configurazione di Prometheus e Grafana
│   ├── scada-simulator/               IEC 104: server RTU, client SCADA, failover (montato in /opt/scada)
│   ├── scripts/tpt-daemon.py          daemon realmente eseguito dagli RTU (montato in /app)
│   ├── pce/                           variante con PCE: build.py (genera network.pce.yaml), Pola, GoBGP, pce-bridge
│   ├── clab-Smart-Grid/               stato del lab: config salvate, inventari ansible/nornir
│   └── network.drawio, *.svg          diagrammi della topologia
├── requirements.txt                   pacchetti Python del lab (§10, «Requisiti»)
├── .env.example                       modello di .env: LAB_BIND, indirizzo dei web server
├── lab.sh                             avvio guidato: sceglie e avvia il lab (standard / PCE / PCE + servizi L2)
├── Makefile                           comandi rapidi (`make help`): PCE, scenari, dashboard, test
├── scenarios/                         scenari PCE: scenarios.json, run.py (§14)
├── services/                          registro dei servizi L2 (VPLS/EVPN): un JSON per servizio (§14)
├── docs/pce/                          guida PCE e report delle fasi di sviluppo
├── Traffic-Gen-V1/retrogen/           RETROGEN + lab_traffic.py: traffico verso le interfacce dei router (§8)
└── SmartGrid-Nokia-Dashboard/         dashboard web e backend
    ├── ping-service.js                backend (porta 3000): rotte HTTP e avvio del server
    ├── lib/                           moduli del backend: context (config), tpt, gnmi, node-data, telemetry, health, pce-proxy, cli
    ├── services.js / services.html    servizi L2: generazione, applicazione, verifica / pagina «Servizi L2»
    ├── topo-map.js, i18n.js           moduli comuni di pce.html e services.html: mappa della rete, lingua IT/EN
    ├── test/                          test di services.js e dell'allowlist del terminale (`node --test SmartGrid-Nokia-Dashboard/test/`)
    ├── smart-grid.html / smart-grid.js / turbine-*.{js,css}   pagina principale
    ├── telemetry.html, network-topology.html, tpt-simulator.html, diagrams.html, …   pagine accessorie
    ├── config.json                    nodi, IP, RTU e servizi; «topology»: mappa, link e siti L2 (servita da /api/topology)
    ├── scripts/tpt-daemon.py          sorgente del daemon (da copiare in SMART-GRID-DEMO/scripts)
    ├── scripts/traffic-load.sh        traffico di fondo RTU1 ↔ RTU2
    ├── scripts/test_load_generator.py test del generatore di carico (loopback)
    ├── scripts/install-tpt.sh         installazione dei daemon (vedi §8 per i limiti)
    ├── README.md                      documentazione della dashboard
    └── SmartGrid-Documento-Tecnico.md documento tecnico

agentic-ip-lab/     Agentic IP Lab (agente AI, twin, iniezione reale)
```

## 14. PCE (variante con Pola)

Il laboratorio ha una variante con un **PCE stateful** (Pola, PCEP, BGP-LS con GoBGP) che calcola e ricalcola percorsi SR-TE sopra IS-IS e TI-LFA, con una vista nella dashboard (`/pce.html`) e quattro scenari (bassa latenza, 1+1 disgiunto, simmetria, guasto e riottimizzazione).

```bash
make pce-images      # una volta: compila Pola e GoBGP
make pce-up          # ricrea il lab con il PCE (alcuni minuti; i router ripartono dagli startup-config)
make pce-test        # prova di fumo
make pce-scenarios   # i quattro scenari con verifiche
make pce-down        # torna al lab senza PCE
```
Guida completa, architettura, API, limiti, Codespaces ed esercizi per gli studenti: [`docs/pce/README.md`](docs/pce/README.md). La variante è generata da `SMART-GRID-DEMO/pce/build.py` e non modifica `network.yaml`.

### Servizi L2 (VPLS ed EVPN) e pagina «Servizi L2»

La dashboard ha una pagina **Servizi L2** (`http://localhost:3000/services.html`, collegata da `pce.html` e dalla mappa MPLS) che crea un servizio **VPLS** o **EVPN** tra ACCESS1-1 e ACCESS1-3 e applica la configurazione a tutti i livelli: porta di accesso in dot1q, BGP EVPN, tag di tunnel e template del PCE, servizio, LSP del PCE (una per verso) e sotto-interfacce `eth1.<vlan>` degli RTU. Prima di applicare mostra l'anteprima dei comandi per router ed esegue `validate` e `compare`; dopo verifica il servizio e il ping tra gli RTU.

Il processo completo di creazione di servizi e LSP, con gli schemi, è in [`docs/pce/SERVIZI-E-LSP.md`](docs/pce/SERVIZI-E-LSP.md).

#### La pagina dei servizi

La pagina (IT/EN) ha la stessa grafica di `pce.html`:

- **mappa**: servizi L2 e telecontrollo SCADA sui link della rete; alone e frecce per i servizi su LSP del PCE, tratteggio per quelli su SR-ISIS (percorso IGP stimato). Clic su un router, sullo SCADA o su una riga del registro per evidenziare, `Esc` per azzerare; i pulsanti «Mostra» accendono e spengono servizi L2, SCADA e metriche;
- **Telecontrollo SCADA** (VPRN 200, IEC 60870-5-104): sessione, uplink attivo (primario o backup), percorso e, per ogni RTU, se è **fisica** (Arduino UNO Q, `./lab.sh rtu fisica`) o **virtuale** (container) e l'ultima misura. RTU2 compare come «non servita» finché su ACCESS1-3 manca la VPRN 200: dopo averla configurata, imposta `served: true` in `config.json`, sezione `topology.scada`;
- **terminale interattivo** in fondo alla pagina: un blocco di contesto è *derivato* da TED, registro e LSP del PCE (ed è etichettato così). Comandi locali: `help`, `nodes`, `services`, `select <router>`, `trace <servizio>`, `disconnect`, `clear`, `history`. `show …`, `ping …` e `traceroute …` vengono **eseguiti davvero sul router selezionato** via SSH (filtri `| match`, `| count`, `| no-more`); frecce per la cronologia, `Tab` per completare;
- registro dei servizi L2, modulo del nuovo servizio, anteprima e log delle operazioni.

> **Nota di sicurezza.** È un laboratorio: la dashboard **non ha autenticazione** e usa le credenziali di default dei router. L'API dei servizi modifica la configurazione dei router; il terminale accetta solo comandi in lettura (allowlist in `lib/cli.js`, token facoltativo `SMARTGRID_CLI_TOKEN`). Non esporre la porta 3000 su reti non fidate.

I servizi sono salvati nel registro [`services/`](services/README.md) (un JSON per servizio) e `lab.sh` li riapplica dopo l'avvio. Il servizio della VLAN 200 su LSP del PCE (`TELEPROTECTION-PCE-CONTROLLED`) è il primo del registro; come funziona il legame tra il servizio e le LSP del PCE: [`docs/pce/L2-VLAN200.md`](docs/pce/L2-VLAN200.md).

```bash
make services-check   # anteprima e validate di tutti i servizi del registro
make services-apply   # riapplica tutti i servizi (router + RTU + LSP)
```

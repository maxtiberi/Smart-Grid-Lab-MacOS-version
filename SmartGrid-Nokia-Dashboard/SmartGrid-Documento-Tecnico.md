# SmartGrid Nokia Dashboard — Documento Tecnico

## Piattaforma di simulazione smart-grid con telemetria live da rete MPLS Nokia SR-OS e teleprotezione IEC 61850

---

## 1. Sintesi

La SmartGrid Nokia Dashboard è una suite web multi-pagina che combina la **simulazione animata di una rete elettrica** (generazione, trasmissione, distribuzione) con **telemetria reale** proveniente da una rete di trasporto MPLS Nokia SR-OS (immagine `srsim` 25.10.R1, containerlab) e con un sistema di **teleprotezione IEC 61850 GOOSE** simulato su due RTU. È concepita per dimostrare, in un unico ambiente didattico, il legame diretto tra lo stato del piano di trasporto di telecomunicazioni (MPLS, IS-IS, Segment Routing) e la continuità operativa di un servizio OT (Operational Technology) critico come la teleprotezione elettrica: un guasto su un singolo collegamento della rete di comunicazione si traduce, in tempo reale, nella perdita di potenza trasmissibile sulla rete elettrica simulata e nell'apertura del canale di teleprotezione.

A differenza del progetto NRSII (focalizzato sulla dimostrazione dei protocolli di rete in sé), la SmartGrid Dashboard è orientata a un pubblico **utility/energy** e usa la rete come infrastruttura abilitante di un caso d'uso verticale, non come oggetto di studio diretto.

---

## 2. Ambito e differenza rispetto alla documentazione esistente

Il progetto include già un `README.md` interno molto dettagliato, che descrive fedelmente il nucleo del sistema (dashboard principale, endpoint di monitoraggio MPLS, teleprotezione). Questo documento **integra** quella base con elementi verificati direttamente sul codice sorgente e assenti dal README:

- un **canale Server-Sent Events** (`/api/events`) per la distribuzione push della telemetria, usato dalle pagine satellite di telemetria/diagrammi, in aggiunta al polling REST classico usato dalla dashboard principale;
- il monitoraggio dello **stato dell'LSP SR-TE/RSVP-TE** verso il nodo di accesso remoto (`/api/mpls/srte-lsp`), con distinzione tra path primario e secondario;
- endpoint aggiuntivi non documentati (`/api/scada/status`, `/api/telemetry/all`, `/api/telemetry/fresh`, `/api/sim/port-state`);
- la **struttura multi-pagina** reale dell'applicazione (sei pagine HTML indipendenti oltre alla dashboard principale), non solo `smart-grid.html`.

---

## 3. Architettura

```
┌────────────────────────────────────────────────────────────────────┐
│                            config.json                              │
│      nodi · link · credenziali · endpoint RTU · parametri rete      │
└───────────────────────────┬──────────────────────────────────────────┘
                            │ caricato a runtime da backend e frontend
                            ▼
        ┌───────────────────────────────────────────────────┐
        │           ping-service.js  (porta 3000)            │
        │           ~1840 righe · Node.js http nativo         │
        │                                                     │
        │  • ping ICMP (IP whitelisted)                       │
        │  • orchestrazione gNMI via docker exec gnmic         │
        │  • cache di telemetria (telemetryCache) aggiornata   │
        │    da polling periodico interno                     │
        │  • /api/events  → stream SSE (push, con heartbeat)  │
        │  • /api/mpls/*  → salute link, accessi, LSP SR-TE   │
        │  • /api/tpt/*   → proxy verso i due daemon RTU       │
        │  • /api/scada/* , /api/telemetry/*                  │
        └───────────┬───────────────────────┬─────────────────┘
                    │ REST (fetch, polling)  │ SSE (EventSource, push)
                    ▼                        ▼
        ┌─────────────────────┐   ┌──────────────────────────────┐
        │  smart-grid.html     │   │  telemetry.html / diagrams.html│
        │  (dashboard primaria)│   │  (pagine satellite)             │
        │  smart-grid.js:       │   └──────────────────────────────┘
        │   class SmartGrid     │
        │   class DraggableTopology
        └─────────────────────┘

     Rete containerlab (192.168.30.0/24):
     ┌─────────────────────────────────────────────────────────────┐
     │  7 router Nokia SR-OS (srsim 25.10.R1) — gNMI :57400          │
     │  DC-1  DC-2  SR1-ACC1  SR1-ACC2  ACCESS1-1  ACCESS1-2  ACCESS1-3│
     │       raggiunti tramite il container "gnmic" (docker exec)     │
     │                                                                 │
     │  2 container RTU (Linux) — tpt-daemon.py                       │
     │  RTU1 (192.168.30.7)  RTU2 (192.168.30.6)                      │
     │  GOOSE su UDP :61850 · API HTTP :8850                          │
     └─────────────────────────────────────────────────────────────┘
```

### 3.1 Il pattern ibrido polling + push

Il sistema espone la telemetria in **due modalità distinte a seconda della pagina**:

- La **dashboard principale** (`smart-grid.html`) interroga il backend a **polling REST** su cicli temporizzati indipendenti per dominio funzionale (stato accessi ogni 10s, stato link ogni 15s, stato servizio gNMI ogni 5s), mantenendo la logica di aggiornamento semplice e disaccoppiata per ciascuna vista.
- Le **pagine di telemetria dedicata** (`telemetry.html`, `diagrams.html`) si abbonano invece a uno **stream SSE** (`/api/events`) alimentato da una cache di telemetria (`telemetryCache`) mantenuta lato backend da un polling interno continuo verso i router. Alla connessione, il client riceve immediatamente lo stato corrente (o un evento `wait` se la cache non è ancora pronta), poi aggiornamenti incrementali; un heartbeat ogni 25 secondi mantiene viva la connessione attraverso eventuali proxy.

Questa architettura ibrida separa la superficie "operativa" (la dashboard, robusta e a bassa frequenza) dalla superficie "diagnostica" (le pagine di telemetria, a più alta reattività).

---

## 4. Topologia di rete rappresentata

### 4.1 Router SR-OS

| Nodo logico | Container | Ruolo | Collegamenti |
|---|---|---|---|
| mpls-dc1 | DC-1 | Core | → SR1-ACC1, → DC-2 |
| mpls-dc2 | DC-2 | Core | → SR1-ACC2, → DC-1 |
| mpls-acc1 | SR1-ACC1 | Aggregazione | → DC-1, → ACCESS1-1, → SR1-ACC2 |
| mpls-acc2 | SR1-ACC2 | Aggregazione | → DC-2, → ACCESS1-3, → SR1-ACC1 |
| mpls-a1-1 | ACCESS1-1 | Accesso | → ACCESS1-2, → SR1-ACC1, → RTU1 |
| mpls-a1-2 | ACCESS1-2 | Accesso | → ACCESS1-1, → ACCESS1-3 |
| mpls-a1-3 | ACCESS1-3 | Accesso | → ACCESS1-2, → SR1-ACC2, → RTU2 |

Topologia ridondata a doppio anello (core DC1↔DC2, aggregazione ACC1↔ACC2, accesso A1-1↔A1-2↔A1-3), con i due RTU di teleprotezione attestati sui nodi di accesso periferici (ACCESS1-1 e ACCESS1-3): la comunicazione GOOSE tra i due RTU attraversa l'intera dorsale MPLS.

### 4.2 RTU di teleprotezione

| RTU | IP gestione | IP GOOSE | Nodo di accesso | API |
|---|---|---|---|---|
| RTU1 | 192.168.30.7 | 192.168.100.3 | ACCESS1-1 | :8850 |
| RTU2 | 192.168.30.6 | 192.168.100.4 | ACCESS1-3 | :8850 |

### 4.3 Collegamento monitorato per la teleprotezione

Il link `ACCESS1-1 ↔ RTU1` (porta `1/1/c3/1`) è il punto di osservazione privilegiato: quando risulta `down` via gNMI, il canale di teleprotezione nella UI passa in stato di guasto, indipendentemente dallo stato reale del traffico GOOSE (che continua a essere simulato dai daemon RTU indipendentemente dalla rete fisica).

---

## 5. Backend — `ping-service.js`

Servizio Node.js monolitico (nessuna dipendenza npm — `http` nativo), in ascolto sulla porta 3000, che aggrega quattro domini funzionali distinti.

### 5.1 Orchestrazione gNMI

Il backend non dialoga direttamente via gRPC con i router: esegue **`docker exec` verso il container `gnmic`**, che effettua la query gNMI reale (`get --path ... --format json`) verso l'IP del router target sulla porta 57400. Questo pattern isola le credenziali e la libreria client gNMI in un unico container dedicato, mantenendo il backend applicativo privo di dipendenze gRPC dirette.

Per ciascun nodo, la query di telemetria completa (`/gnmic/node/:nodeId`) esegue **8 interrogazioni gNMI in parallelo**: stato operativo di tutte le interfacce, oggetti interfaccia con IP e contatori, stato operativo delle porte fisiche, stato istanza IS-IS, dettaglio livello IS-IS, adiacenze IS-IS per interfaccia, riepilogo delle SR policy, tabella degli adjacency-SID.

### 5.2 Monitoraggio salute rete (endpoint `/api/mpls/*`)

| Endpoint | Funzione |
|---|---|
| `/api/mpls/access-health` | Liveness container + stato della porta verso l'RTU, per i due nodi di accesso periferici |
| `/api/mpls/link-health` | Stato operativo delle porte su tutti e 7 i nodi, mappato sui 10 collegamenti logici della topologia |
| `/api/mpls/srte-lsp` | Stato dell'LSP SR-TE/RSVP-TE verso il nodo di accesso remoto: nome, stato operativo, path attivo (primario/secondario), elenco dei path configurati |

La logica di determinazione dello stato di un link è deliberatamente **prudente rispetto ai falsi positivi**: un link è `down` se almeno un estremo riporta `down`; è `up` se almeno un estremo riporta `up`; è `unknown` (non `down`) se entrambi gli estremi non sono raggiungibili via gNMI. Un errore di comunicazione con il collector non viene mai interpretato come guasto di rete.

### 5.3 Cache di telemetria e streaming (SSE)

Un ciclo interno mantiene aggiornata `telemetryCache` (stato per nodo + stato dell'LSP), che viene:
- distribuita via `GET /api/telemetry/all` / `/api/telemetry/fresh` su richiesta puntuale;
- **spinta in push** via `GET /api/events` (`text/event-stream`) verso i client sottoscritti, con invio immediato dello stato corrente alla connessione e successivi aggiornamenti incrementali.

### 5.4 Proxy di teleprotezione (`/api/tpt/*`)

Il backend funge da **proxy applicativo** verso i due daemon RTU (porta 8850 su ciascun container), inoltrando simultaneamente comandi di stato/trip/clear/start/stop a entrambi gli endpoint e aggregandone le risposte in un'unica vista combinata lato dashboard. Include anche un endpoint di installazione remota (`/api/tpt/install`) per il deploy del daemon Python sui container RTU.

### 5.5 Altri domini

- `/api/scada/status` — stato del layer SCADA simulato (IEC 60870-5-104, si veda §8).
- `/api/sim/port-state` (POST) — endpoint di simulazione/override manuale dello stato porta, verosimilmente a supporto della modalità "Manual Override" descritta in §7.4.
- `/ping`, `/health` — liveness di servizio.

---

## 6. Frontend — struttura multi-pagina

L'applicazione non è una singola pagina ma una **suite di sei viste HTML indipendenti**, ciascuna con proprio scopo, tutte alimentate dallo stesso `config.json` e dallo stesso backend:

| Pagina | Dimensione | Ruolo |
|---|---|---|
| `index.html` | redirect | Punto d'ingresso, reindirizza a `smart-grid.html` |
| `smart-grid.html` | ~3000 righe | **Dashboard primaria**: simulazione rete elettrica + topologia MPLS live + teleprotezione |
| `network-topology.html` | ~1800 righe | Vista dedicata alla topologia di rete |
| `telemetry.html` | ~1800 righe | Vista di telemetria dettagliata, alimentata via SSE |
| `turbine.html` | ~1860 righe | Simulazione/animazione di una turbina eolica |
| `tpt-simulator.html` | ~1330 righe | Simulatore standalone della teleprotezione IEC 61850 |
| `diagrams.html` | ~840 righe | Vista diagrammi, alimentata via SSE |
| `evpn-simulator/evpn-learning-platform.html` | ~1910 righe | Piattaforma didattica separata per l'apprendimento di EVPN (indipendente dal lab MPLS principale) |

### 6.1 `smart-grid.js` — logica della dashboard primaria

Due classi principali (nessun framework SPA):

- **`class SmartGrid`** — motore della simulazione: stato degli impianti di generazione, calcolo del flusso di potenza, gestione degli slider di potenza nucleare, rumore realistico su solare/eolico, ciclo di animazione a `requestAnimationFrame`, integrazione dello stato di salute della rete di trasporto nel calcolo della potenza trasmissibile.
- **`class DraggableTopology`** — gestione dell'interattività dei nodi trascinabili nel diagramma SVG della rete elettrica, con ricalcolo live dei percorsi di collegamento.

A queste si affiancano IIFE indipendenti per: il controller di stato del servizio gNMI (pill di stato in header), i popup di telemetria live per DC-1/DC-2/ACCESS1-1, il toggle del pannello sicurezza, e il pannello di controllo della teleprotezione.

---

## 7. Funzionalità della dashboard primaria

### 7.1 Simulazione della rete elettrica

- **4 impianti di generazione**: nucleare α e β (1,2 GW ciascuno, con slider di potenza regolabile 0–100%), solare (800 MW) ed eolico (400 MW), questi ultimi con rumore realistico (±5% e ±7,5%) applicato in continuo.
- Flusso di energia animato dalla generazione, attraverso la sottostazione di elevazione, sui 4 feeder (F1–F4) fino alle sottostazioni secondarie (S1–S4) e alla città (domanda 2,8 GW).
- Nodo DER (fotovoltaico + accumulo, 350 kW) sul feeder F4, con flusso bidirezionale.
- **Riduzione di potenza in funzione dello stato della rete di trasporto**: ciascuna unità di trasmissione (nodo di accesso) risultata offline riduce la potenza cittadina disponibile del 25% — è il meccanismo che rende visibile l'impatto di un guasto di rete sulla continuità del servizio elettrico simulato.

### 7.2 Topologia MPLS live

Diagramma SVG dei 7 nodi con stile differenziato per ruolo (core/aggregazione/accesso/RTU). I collegamenti che riportano stato `down` via gNMI diventano rossi e lampeggianti. Il click su un nodo (DC-1, DC-2, ACCESS1-1) apre un popup di telemetria live con griglia porte fisiche colorata per stato, tabella interfacce (stato, IP, contatori), adiacenze IS-IS e riepilogo Segment Routing (prefix-SID, adjacency-SID attivi).

### 7.3 Teleprotezione (pannello infografico)

Rappresentazione industriale: linea AT 400 kV, trasformatori, rack RTU 19", collegamento di comunicazione MPLS-TP con impulsi animati GOOSE (andata e ritorno) tra ACCESS1-1 e ACCESS1-3. Il guasto sulla porta verso RTU1 attiva un badge `LINK FAULT` sul collegamento. Controlli di trip/clear proxati simultaneamente a entrambi i daemon RTU; badge di stato CLOSED (normale) / OPEN (guasto o trip).

### 7.4 Altri elementi

- **Anelli statistici**: router online (su 7), RTU raggiungibili (su 2), salute complessiva (media pesata) — aggiornati ad ogni ciclo di monitoraggio.
- **Pannello sicurezza**: commutazione tra animazione pacchetti "sicura" (icone scudo verdi, AES-256) e "insicura" (lucchetto aperto, rosso).
- **Override manuale**: forza tutti i dispositivi/link online, sospende tutti i poll di monitoraggio; ripristina lo stato precedente alla disattivazione.

### 7.5 Comportamento di fronte a errori e dati mancanti

Due garanzie di robustezza esplicite nel codice:
- **Null-guard iniziale**: lo stato di salute degli accessi è inizializzato a `null`; finché il primo campione reale non arriva, il sistema mantiene lo stato di default "tutto operativo" invece di mostrare falsi guasti al caricamento.
- **Nessun downgrade su errore transitorio**: se una `fetch` fallisce, viene mantenuto l'ultimo stato noto in cache — un guasto viene mostrato solo a fronte di un riscontro esplicito di stato `down`, mai per assenza di risposta.

---

## 8. Teleprotezione — `tpt-daemon.py`

Daemon Python eseguito all'interno di ciascun container RTU, che implementa una macchina a stati **IEC 61850-8-1 GOOSE** completa:

- **Trasporto**: UDP unicast, porta 61850.
- **Codifica**: BER (Basic Encoding Rules), tag IMPLICIT context-specific.
- **Dataset**: 4 elementi — `Tr` (trip, booleano), `Cs` (comando, booleano), `V` (tensione, float32), `I` (corrente, float32).
- **Schema di ritrasmissione** conforme a IEC 61850-8-1 §8.3.3: alla variazione di stato, burst rapido (T1 = 2ms ×2, T2 = 10ms, T3 = 100ms ×2), poi heartbeat stazionario T0 = 1000ms. Contatori `stNum` (incrementato a ogni trip/clear) e `sqNum` (incrementato a ogni burst di ritrasmissione), conformi alla semantica standard GOOSE.
- **Simulazione telemetria** opzionale: tensione oscillante ±2% a 0,3 Hz e corrente ±10% a 0,5 Hz in condizioni normali; al trip, tensione crolla a 0,35 p.u. e corrente sale a 2,8 p.u.

API HTTP locale (porta 8850) per stato, log delle ultime 50 PDU GOOSE ricevute, comandi start/stop/trip/clear e override manuale di tensione/corrente.

Questo componente è **indipendente dalla rete MPLS simulata**: il traffico GOOSE reale viaggia sulla rete containerlab, mentre lo stato di "guasto" mostrato in dashboard riflette lo stato del link `ACCESS1-1 ↔ RTU1` osservato via gNMI — la dashboard correla quindi due segnali realmente distinti (stato del trasporto vs. stato applicativo GOOSE) in un'unica indicazione visiva.

---

## 9. Configurazione — `config.json`

Fonte unica di verità per l'intero sistema, letta a runtime sia dal backend sia dal frontend (via `GET /api/config`): nessun indirizzo IP o parametro di rete è cablato nel codice applicativo. Contiene:

- `services` — porte dei servizi backend.
- `mplsRtus` — endpoint e IP GOOSE/peer dei due RTU.
- `mplsNetwork` — credenziali gNMI, container e binario `gnmic`, inventario nodi e relativi IP/porte.
- `grid` — parametri della simulazione elettrica (domanda città, numero di unità di trasmissione, percentuale di perdita per unità offline).

Poiché containerlab può riassegnare gli indirizzi IP ad ogni redeploy, il progetto fornisce `scripts/update-ips.sh` per risincronizzare `config.json` con gli IP correnti dei container (modalità dry-run di default, `--apply` per scrivere).

---

## 10. Stack tecnologico

| Livello | Tecnologia |
|---|---|
| Raccolta telemetria | gNMI via `docker exec gnmic` (nessun client gRPC diretto nel backend applicativo) |
| Backend | Node.js, modulo `http` nativo, zero dipendenze npm, ~1840 righe |
| Streaming realtime | Server-Sent Events (`text/event-stream`), consumato dalle pagine di telemetria/diagrammi |
| Frontend | HTML/CSS/JS vanilla, SVG per topologia e infografiche, nessun framework SPA |
| Teleprotezione | Python, protocollo IEC 61850-8-1 GOOSE su UDP, API HTTP locale |
| Virtualizzazione lab | containerlab, immagine Nokia `vr-sros` (`srsim`) 25.10.R1 |

Nota di sicurezza (già presente nel README originale e confermata): credenziali gNMI in chiaro in `config.json`, TLS disabilitato (`insecure: true`), CORS aperto, nessuna autenticazione sugli endpoint — coerente con un ambiente di laboratorio, non idoneo all'esposizione fuori dalla rete del lab.

---

## 11. Confronto sintetico con la piattaforma NRSII

| Aspetto | SmartGrid Dashboard | NRSII Dashboard |
|---|---|---|
| Oggetto di studio | Rete come infrastruttura abilitante di un servizio OT verticale | Protocolli e meccanismi di rete stessi |
| Pubblico | Utility / energy, dimostrativo | Tecnico / certificazione Nokia |
| Superficie applicativa | 6 pagine HTML indipendenti | 2 interfacce (dashboard + console NOC) |
| Aggiornamento dati | Ibrido: polling REST (dashboard) + SSE (telemetria/diagrammi) | Polling REST uniforme (5s) su entrambe le interfacce |
| Interattività di rete | Nessun controllo attivo su parametri di rete dalla UI | Modifica di metriche IS-IS/delay direttamente dalla UI |
| Componente OT dedicato | Sì — daemon IEC 61850 GOOSE su RTU | Assente |

Le due piattaforme condividono lo stesso principio di fondo — nessun dato mostrato è mock, tutto proviene da interrogazioni gNMI reali verso router Nokia SR-OS in un lab containerlab — ma rispondono a obiettivi didattici complementari.

---

*Documento redatto a seguito di verifica diretta del codice sorgente (`ping-service.js`, `smart-grid.js`, struttura delle pagine HTML), a integrazione del `README.md` del progetto. I dettagli implementativi riflettono lo stato del codice al momento della stesura.*

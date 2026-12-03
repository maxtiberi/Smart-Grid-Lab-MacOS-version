# PCE nel laboratorio Smart-Grid

Il laboratorio ha una variante con un **PCE stateful**: un server (Pola) che conosce la topologia della rete, calcola i percorsi SR-TE e li installa sui router con PCEP, ricalcolandoli quando la rete cambia. Questa guida spiega cosa c'è, come si avvia e come lo si usa; in fondo c'è una sezione con esercizi per gli studenti.

Servizio L2 (VLAN 200, EVPN-MPLS) che usa le LSP del PCE: [L2-VLAN200.md](L2-VLAN200.md).

Report delle fasi di sviluppo (decisioni, misure, problemi trovati): [PHASE_0](PHASE_0.md) · [PHASE_1](PHASE_1.md) · [PHASE_2](PHASE_2.md) · [PHASE_3](PHASE_3.md) · [PHASE_4](PHASE_4.md). Scenari: [../../scenarios/README.md](../../scenarios/README.md).

## Indice
1. [Cosa fa e cosa no](#1-cosa-fa-e-cosa-no)
2. [Architettura](#2-architettura)
3. [Requisiti](#3-requisiti)
4. [Avvio e arresto](#4-avvio-e-arresto)
5. [Uso](#5-uso)
6. [API del pce-bridge](#6-api-del-pce-bridge)
7. [Pola e le patch locali](#7-pola-e-le-patch-locali)
8. [Limiti noti](#8-limiti-noti)
9. [Problemi frequenti](#9-problemi-frequenti)
10. [Codespaces e devcontainer](#10-codespaces-e-devcontainer)
11. [Per gli studenti](#11-per-gli-studenti)
12. [Servizio L2 della VLAN 200 su LSP del PCE](L2-VLAN200.md)
13. [Creazione di servizi L2 e LSP con il PCE: il processo, con schemi](SERVIZI-E-LSP.md)

---

## 1. Cosa fa e cosa no

**Fa:**
- legge il database IS-IS dei router (topologia, SID, metriche IGP/TE, **ritardo dei link**) via BGP-LS, in un **TED**;
- calcola percorsi **dinamici** (metrica IGP, TE, ritardo, numero di salti, con eventuali nodi di passaggio) o installa percorsi **espliciti**;
- li crea sui router come LSP SR-TE «PCE-initiated» e li **ricalcola da solo** quando un link cade o il ritardo cambia;
- offre una vista web (mappa, LSP, sessioni, eventi) e quattro scenari con verifiche.

**Non fa:**
- non sostituisce l'IGP né TI-LFA: la protezione locale (~35 ms) agisce per prima, il PCE ricalcola il percorso migliore **dopo**, in secondi;
- non gestisce le LSP della teleprotezione (`to-ACCESS1-3`, `TO-ACCESS1-1`, di proprietà dell'Agentic IP Lab): le **vede** ma non le tocca, e il bridge rifiuta di cancellarle;
- non offre disgiunzione né simmetria come vincoli: si ottengono con i nodi di passaggio.

## 2. Architettura

```
 7 router SR OS (PCC)                         LAN 192.168.90.0/24 (bridge Linux "pce-sw")
  ├─ PCEP :4189 (dal system IP) ─────────────────────────────────────┐
  └─ dc1: BGP-LS (iBGP) ──────────► GoBGP 192.168.90.11 ─gRPC─┐      │
                                                               ▼      ▼
                                                    Pola 192.168.90.10  (TED + PCE stateful)
                                                      │ gRPC 127.0.0.1:50051 (non esposto)
                                                    pce-bridge :8090  (REST + SSE, stesso container)
                                                      │ http://192.168.30.41:8090
                          dashboard (ping-service.js :3000)  ── /api/pce/*  ──►  pce.html
                            └─ scenarios.js (scenari, guasti via gNMI)
```

| Pezzo | Dove | Note |
|---|---|---|
| Topologia con PCE | `SMART-GRID-DEMO/network.pce.yaml`, `pce/configs/*.cfg` | **generati** da `pce/build.py` (da `network.yaml` e `saved-configs/`, che restano invariati) |
| Pola | `pce/pola/` | compilato da sorgente con 5 patch locali (§7); immagine `smartgrid/pola:local` |
| GoBGP | `pce/gobgp/` | v4.11.0, un solo vicino BGP-LS (dc1) |
| pce-bridge | `pce/bridge/main.go` | Go, nel container di Pola; registro delle LSP per nome |
| Vista web | `SmartGrid-Nokia-Dashboard/pce.html` | `http://localhost:3000/pce.html` |
| Scenari | `scenarios/` + `SmartGrid-Nokia-Dashboard/scenarios.js` | CLI `scenarios/run.py` |
| Configurazione originale | `saved-configs/orig-pre-pce/` | i router prima del PCE |

Sui router: sessione PCEP **in-band** dal system IP verso Pola (raggiunto da dc1 e dc2 sulla porta `1/1/c4/1`), `lsp-template` PCE-initiated, `pce-report` per vedere anche le LSP locali, e su dc1 l'esportazione BGP-LS dell'IS-IS. SR1-ACC2 ha il Node-SID 20004 (mancava).

## 3. Requisiti

| Cosa | Note |
|---|---|
| Host Linux con Docker e containerlab (≥ 0.68; provato con 0.83), 4 CPU, 16 GB di RAM | i 7 router SR-SIM sono pesanti |
| **Immagine `localhost/nokia/srsim:25.10.R1` e licenza** (`SMART-GRID-DEMO/license.txt`) | di Nokia: **non** sono nel repository, vanno caricate (`docker load`). La licenza del laboratorio scade il 10/02/2027 |
| Internet al primo avvio | per compilare Pola e GoBGP (GitHub, go.dev, proxy.golang.org) e per `apk add python3` nei container degli RTU. Dietro proxy: `LAB_HTTP_PROXY` (vedi `SMART-GRID-DEMO/.env.example`) |
| `sshpass`, `python3` + `python3-yaml`, `git`, `curl`, `gnmic`, `node` ≥ 18, `sudo` senza password | `.devcontainer/setup.sh` li installa nel devcontainer |

Il toolchain Go non serve installarlo: `build-image.sh` lo scarica in `~/.cache/smartgrid-pce` se manca.

## 4. Avvio e arresto

```bash
make pce-images        # una volta: compila Pola (+ bridge) e GoBGP
make pce-up            # ricrea il lab con il PCE: alcuni minuti
make pce-status        # 7 sessioni PCEP, TED 7 nodi / 8 link
make dashboard         # dashboard (3000) e Agentic IP Lab (3100)
make pce-test          # prova di fumo (≈ 10 s)
make pce-down          # torna al lab senza PCE
```

`make help` elenca tutto. Senza `make`: `bash SMART-GRID-DEMO/pce/pce-up.sh` (e `pce-down.sh`, `status.sh`, `test.sh`).

⚠ **`pce-up.sh` ricrea il lab**: ferma il servizio `smartgrid` se c'è, distrugge il lab **senza** `--cleanup` e lo riavvia. I router ripartono dagli startup-config, quindi le modifiche **non salvate** (`admin save`) si perdono. Prima di un cambio di variante copia `clab-Smart-Grid/` se contiene configurazioni che vuoi conservare. Lo script copia i nuovi `config.cfg` dentro `clab-Smart-Grid/` (containerlab non li sovrascrive) e salva i vecchi come `config.cfg.before-pce-up`.

Dopo il deploy: i daemon degli RTU e lo SCADA partono dalle righe `exec` di `network.yaml`. Se `apk add python3` fallisce (proxy), vedi §9.

## 5. Uso

**Dashboard:** `http://localhost:3000/pce.html`. Mappa con le LSP (clic per evidenziare), tabella delle LSP con segment list e percorso stimato, sessioni PCEP, eventi in tempo reale, modulo «Nuova policy» e sezione **Scenari**. Il collegamento «PCE / LSP» compare nella dashboard principale solo se il bridge risponde. Con `pce.enabled: false` in `SmartGrid-Nokia-Dashboard/config.json` la vista si disattiva.

**Riga di comando (sui router e su Pola):**
```bash
docker exec pola pola session                 # sessioni PCEP
docker exec pola pola ted                     # TED: nodi, link, SID, metriche
docker exec pola pola sr-policy list          # LSP viste da Pola
ssh admin@192.168.30.11 'show router mpls sr-te-lsp'    # sul router (password NokiaSros1!)
curl --noproxy '*' http://192.168.30.41:8090/api/pce/state
```
(`--noproxy '*'` serve se la shell ha un proxy aziendale: gli IP del lab non passano da lì.)

**Creare una LSP** dal modulo o via API (§6). Dinamica: scegli la metrica (e, se vuoi, un nodo di passaggio). Esplicita: elenca i SID di nodo (`20003, 20004, 20013`).

**Scenari:** sezione «Scenari» della vista, oppure `python3 scenarios/run.py run all`.

## 6. API del pce-bridge

Raggiungibile da `http://localhost:3000/api/pce/...` (proxy del backend) e direttamente da `http://192.168.30.41:8090/api/pce/...`.

| Metodo e percorso | Cosa fa |
|---|---|
| `GET /health`, `GET /state` | stato; istantanea completa (sessioni, LSP, nodi, link) |
| `GET /sessions`, `/policies`, `/topology` | parti dell'istantanea |
| `POST /policies` | crea una LSP: `{"name","headend","endpoint","metric":"igp\|te\|delay\|hopcount","waypoints":[...]}` oppure `{"...","segments":["20003","20013"]}` |
| `DELETE /policies/{nome}` | cancella una LSP **creata dal bridge** (403 per le altre) |
| `GET /events` | SSE: `state` (istantanea) e `pce` (eventi leggibili) |
| `GET /scenarios`, `POST /scenarios/{id}/apply\|fault\|restore\|reset`, `GET /scenarios/{id}/status?phase=` | scenari (gestiti dal backend della dashboard) |

Errori: 400 richiesta non valida · 403 LSP non gestita · 409 nome già usato / nessuna sessione PCEP / TED assente · 502 Pola rifiuta · 503 PCE disabilitato.

## 7. Pola e le patch locali

Pola (nttcom/pola, MIT) è compilato al commit `9036708` da `pce/pola/build-image.sh` con queste patch (`pce/pola/patches/`), pensate per un'eventuale pull request:

| Patch | Perché |
|---|---|
| 0001 `delay-fallback-min-max` | SR OS esporta il ritardo come min e max, Pola legge solo la media |
| 0002 `recompute-dynamic-on-ted-change` | Pola ricalcola le policy dinamiche solo alla prima sincronizzazione: ora anche a ogni variazione del TED (non tocca le LSP riportate dai router) |
| 0003 `delete-by-plsp-id` | SR OS riporta colore 0, quindi la cancellazione per (colore, endpoint) non funziona e può colpire l'LSP sbagliata |
| 0004 `adopt-existing-by-name` | dopo un riavvio di `polad` SR OS rifiuta di cancellare le LSP PCE-initiated (PCErr 19/3): si «adottano» per nome |
| 0005 `accept-removal-report-lspid-zero` | SR OS conferma le rimozioni con LSP-ID 0 e Pola non le toglieva dall'elenco |

Motivo del build da sorgente: l'immagine pubblicata di Pola allega un'associazione di tipo 6 che SR OS 25.10 rifiuta (PCErr 26/1).

## 8. Limiti noti

- **Rilevamento guasti lento:** non c'è BFD, quindi IS-IS impiega 11–30 s (porta giù su entrambi i lati) o più (da un lato solo) a notare un link caduto; nel frattempo agiscono IGP e TI-LFA.
- **Un solo speaker BGP-LS (dc1):** con due speaker Pola scarta gli aggiornamenti. Se dc1 cade il TED si congela.
- **Pola raggiungibile solo via dc1/dc2** con rotte statiche (nessuna ridondanza vera): se dc1 cade cadono PCEP e BGP-LS.
- Le policy create con la CLI di Pola (non dal bridge) non sono né adottate né ricreate dopo un riavvio di `polad`.
- Il percorso disegnato nella mappa è **stimato** dal TED con la metrica IGP; il percorso reale tra due SID lo decide l'IGP del router.
- Il guasto degli scenari è una modifica di configurazione dei router: se uno scenario si interrompe, `make pce-reset`.
- Non verificati: il funzionamento su arm64 e in Codespaces; l'aspetto della vista in un browser (provata la logica, non il rendering).

## 9. Problemi frequenti

| Sintomo | Rimedio |
|---|---|
| `make pce-status`: 0 sessioni PCEP o TED vuoto subito dopo `pce-up` | i router impiegano alcuni minuti e il TED si completa ~40 s dopo; ripeti. Se persiste: `docker logs pola`, `docker exec pola pola session` |
| `curl` verso `192.168.30.x` risponde con un errore «upstream connect error» | proxy aziendale nella shell: usa `--noproxy '*'` |
| `apk add python3` fallito: `peer_alive: false` o SCADA fermo dopo il deploy | rifai l'installazione con il proxy (`docker exec RTU1 sh -c "http_proxy=$http_proxy apk add --no-cache python3"`, idem RTU2 e SCADA) e riavvia i daemon con le righe `exec` di `network.yaml` |
| `build-image.sh` fallisce al download | serve Internet o il proxy (`http_proxy`/`https_proxy`); il toolchain Go finisce in `~/.cache/smartgrid-pce` |
| Dopo un riavvio di `polad` le LSP sembrano ferme | attendi ~1 min: le sessioni si risincronizzano e il bridge adotta o ricrea le policy |
| Una LSP «fantasma» resta in Pola | era creata prima della patch 0005; `make pce-up` azzera tutto |
| Link o ritardo anomali dopo uno scenario interrotto | `make pce-reset` |

## 10. Codespaces e devcontainer

`.devcontainer/devcontainer.json` usa l'immagine containerlab con Docker-in-Docker (4 CPU, 16 GB), aggiunge Node 20 e Go, installa gli strumenti con `.devcontainer/setup.sh` e inoltra le porte 3000 (dashboard, `/pce.html`) e 3100 (Agentic IP Lab).

**Cosa non c'è:** l'immagine dei router e la licenza Nokia. In un Codespace va caricata l'immagine (`docker load -i …`) e messa la licenza in `SMART-GRID-DEMO/license.txt`; senza di esse il lab non parte. Non ho potuto provare l'ambiente in un vero Codespace: la configurazione è scritta, non verificata, e la macchina da 4 CPU potrebbe essere stretta per 7 router.

---

## 11. Per gli studenti

Obiettivo: capire che cosa aggiunge un PCE a una rete che ha già IS-IS, Segment Routing e TI-LFA. Servono il lab avviato (`make pce-up`), la dashboard (`make dashboard`) e la pagina `http://localhost:3000/pce.html`.

**Concetti da avere in mente**
- **PCC / PCE / PCEP:** i router (PCC) parlano con il server (PCE) via PCEP. Il PCE è *stateful*: ricorda le LSP e le può modificare.
- **PCE-initiated:** il PCE ordina al router di creare l'LSP (PCInitiate). **Delegata:** l'LSP nasce sul router, che ne affida il controllo al PCE.
- **TED:** la mappa della rete che il PCE costruisce da IS-IS tramite BGP-LS.
- **Node-SID / Adjacency-SID:** etichette per «vai al nodo X» (percorso scelto dall'IGP) e «esci da questo link» (percorso forzato).

### Esercizio 1 — Guarda cosa c'è
1. `docker exec pola pola session`: quante sessioni? A quali router?
2. `docker exec pola pola ted`: quanti nodi e link? Qual è il ritardo di ogni link?
3. Nella vista PCE, spegni «Mostra LSP dei router»: chi ha creato le LSP che vedi? E quelle tratteggiate?

*Atteso:* 7 sessioni (i sette router), 7 nodi e 8 link; le LSP `to-ACCESS1-3` e `TO-ACCESS1-1` sono dei router (teleprotezione), le tue sono «PCE».

### Esercizio 2 — Percorso dinamico
Crea (modulo «Nuova policy») tre LSP ACCESS1-1 → ACCESS1-3 con metrica IGP, TE e ritardo. Su un router: `show router mpls sr-te-lsp "<nome>" path detail`.
- Cosa vedi nella segment list? Perché ha **due** SID e non uno per link?
- I tre percorsi sono uguali? Perché?

*Atteso:* tutti e tre passano da ACCESS1-2 (`20011 → 20013`): la rete è piccola e le metriche concordano. I SID sono di nodo: tra un SID e l'altro decide l'IGP.

### Esercizio 3 — Quando la metrica conta
Esegui lo scenario **Bassa latenza**. Guarda la linea temporale.
- Quale LSP si sposta quando il ritardo di L3 sale a 20 ms, e quale no? Perché?
- Quanto tempo ci mette? Da cosa dipende?

*Atteso:* si sposta solo la LSP con metrica di ritardo (via SR1-ACC1 → SR1-ACC2). L'IGP conosce il costo amministrativo (10 per link), non il ritardo. Il tempo (15–40 s) è propagazione IS-IS + BGP-LS + ricalcolo.

### Esercizio 4 — Guasto: TI-LFA contro PCE
Esegui **Guasto e riottimizzazione**.
- Nella linea temporale compaiono due percorsi diversi dopo il guasto: quali, e chi li decide?
- Perché il «giro lungo» è temporaneo?
- Quanto passa tra guasto e ricalcolo? Come lo ridurresti?

*Atteso:* prima il percorso dell'IGP (la segment list vecchia, instradata sul percorso rimasto, con un giro lungo), poi quello ricalcolato da Pola (`20003 → 20004 → 20013`). Il tempo è dominato dal rilevamento del guasto: con BFD scenderebbe a decine di millisecondi.

### Esercizio 5 — Disgiunto e simmetrico
Esegui **Percorsi disgiunti 1+1** e **Simmetria**.
- Perché la teleprotezione preferisce due percorsi senza link in comune?
- Perché per la misura del ritardo andata e ritorno serve la simmetria?
- Come sono stati ottenuti, e quale vincolo del PCE mancherebbe per farlo in automatico?

*Atteso:* un guasto singolo non può toccare entrambi; un percorso diverso nei due sensi falsa la misura del ritardo di andata e ritorno. Sono ottenuti con i nodi di passaggio (decisi a mano); mancano un vincolo di disgiunzione (associazione RFC 8800) e uno di simmetria (bidirezionalità), che Pola non implementa.

### Esercizio 6 — Il protocollo (Wireshark)
Apri `docs/pce/captures/phase1-pcep-pce-initiated.pcap` con Wireshark e filtra `pcep`.
- Trova i messaggi Open, Keepalive, PCInitiate e PCRpt. Chi manda cosa?
- In un PCInitiate trova il nome della LSP e la segment list (oggetto ERO).
- Confronta con `phase1-old-image-pcerr-26-1.pcap`: quale errore compare e perché?

*Atteso:* il PCE manda PCInitiate, il router risponde con PCRpt (stato dell'LSP); PCErr 26/1 «Association Type is not supported» perché la vecchia versione di Pola allegava un'associazione che SR OS non annuncia.

### Sfide
- Aggiungi uno scenario in `scenarios/scenarios.json` (per esempio: LSP con metrica TE e nodo di passaggio ACCESS1-2, guasto su L4) e fallo girare con `run.py`.
- Cosa succede alla LSP se spegni **un solo lato** di L3? Misura il tempo e spiega la differenza con lo spegnimento di entrambi.
- Perché `DELETE` di una LSP dei router risponde 403, e perché è una scelta voluta?

# Fase 3 — pce-bridge e vista «PCE / LSP» nella dashboard

_1 dicembre 2026. Branch `feature/pce`._

**Esito: completata.** Un sidecar in Go (`pce-bridge`) traduce l'API gRPC di Pola in REST + SSE, il backend Node lo inoltra, e `pce.html` mostra mappa, LSP, sessioni, eventi e un modulo per creare policy. Per renderlo affidabile ho aggiunto due patch a Pola (cancellazione per PLSP-ID e «adozione» delle LSP dopo un riavvio).

## Architettura

```
browser ── /api/pce/* ──► ping-service.js (proxy, nessuna dipendenza npm) ──► pce-bridge :8090 ──gRPC 127.0.0.1:50051──► polad
                                                                              (stesso container "pola", 192.168.30.41)
```

- **`pce/bridge/main.go`** (Go, solo libreria standard + il pacchetto gRPC generato di Pola). `pce/pola/build-image.sh` lo copia nell'albero sorgente di Pola e lo compila insieme a `polad`: stesso container, stessa immagine `smartgrid/pola:local`, `run.sh` lo riavvia se esce. Il gRPC di Pola resta su `127.0.0.1`, non esposto.
- **Proxy in `ping-service.js`**: `/api/pce/*` verso `pce.bridgeUrl` (`config.json`). Consente solo i metodi previsti (GET, `POST /policies`, `DELETE /policies/<nome>`), inoltra anche l'SSE. Con `pce.enabled: false` (o sezione assente) risponde **503**.
- **`pce.html`**: stessa grafica di `telemetry.html`. I link «PCE / LSP» in `sinottico.html` e `smart-grid.html` compaiono solo se `/api/pce/health` risponde.

## API del bridge

| Metodo e percorso | Cosa fa |
|---|---|
| `GET /api/pce/health` | stato del bridge e di Pola |
| `GET /api/pce/state` | istantanea completa (sessioni, LSP, nodi, link) |
| `GET /api/pce/sessions` | sessioni PCEP: router, stato, sync, uptime |
| `GET /api/pce/policies` | tutte le LSP viste da Pola, con segment list, percorso stimato, origine |
| `GET /api/pce/topology` | nodi e link del TED (anche quelli caduti, con `up:false`), metriche IGP/TE/ritardo |
| `POST /api/pce/policies` | crea una policy (vedi sotto) |
| `DELETE /api/pce/policies/{nome}` | cancella una policy **creata dal bridge** |
| `GET /api/pce/events` | SSE: `event: state` (istantanea, a ogni cambiamento) e `event: pce` (eventi leggibili) |

Corpo di `POST /api/pce/policies` (nomi dei router come nel TED, oppure IP):

```json
{"name":"lowlat-a11-a13","headend":"ACCESS1-1","endpoint":"ACCESS1-3","metric":"delay"}
{"name":"via-acc1","headend":"ACCESS1-1","endpoint":"ACCESS1-3","metric":"te","waypoints":["SR1-ACC1"]}
{"name":"ritorno","headend":"ACCESS1-3","endpoint":"ACCESS1-1","segments":["20004","20003","20010"]}
```

`metric`: `igp`, `te`, `delay`, `hopcount` (policy **dinamica**, calcolata e ricalcolata da Pola). `segments`: SID di nodo (policy **esplicita**). Il colore, se omesso, lo assegna il bridge (da 1000). Errori: 400 (richiesta), 403 (LSP non gestita), 409 (nome già usato, nessuna sessione PCEP, TED assente), 502 (Pola rifiuta), 503.

## Cosa fa il bridge oltre a tradurre

1. **Registro per nome** (`/pola/bridge-registry.json`). SR OS non restituisce il colore, quindi la cancellazione di Pola per (colore, endpoint) non trova le LSP e, peggio, può scegliere una LSP sbagliata con lo stesso endpoint (`to-ACCESS1-3` ha colore 0 come le altre). Il bridge identifica le policy per **nome e PLSP-ID**.
2. **Non tocca le LSP che non ha creato.** `DELETE` su una LSP fuori dal registro risponde 403 (verificato su `to-ACCESS1-3::to-ACCESS1-3-backup`): la teleprotezione dell'Agentic IP Lab resta fuori dal controllo del PCE.
3. **Riapplica le policy dopo un riavvio di Pola** (riconciliazione ogni 2 s): se una policy del registro non c'è più in Pola la ricrea; se il router l'ha ri-riportata ma Pola non sa più che è dinamica, la **adotta** (patch 0004) senza toccare il router.
4. **Percorso stimato**: espande la segment list sul TED (Dijkstra con metrica IGP fra le tappe) per disegnare le LSP sulla mappa. È una stima: il percorso reale lo decide l'IGP del router fra un SID e l'altro.
5. **Eventi** confrontando istantanee successive: sessioni PCEP, LSP (nuova, rimossa, stato, cambio di percorso), link e nodi che entrano o escono dal TED, azioni dell'API, riapplicazioni.

## Patch a Pola (nuove)

- **0003 `delete-by-plsp-id`**: `DeleteSRPolicy` accetta il `plsp_id` e non richiede colore/endpoint/nome. Necessaria perché SR OS riporta colore 0.
- **0004 `adopt-existing-by-name`**: se `CreateSRPolicy` riceve un nome già presente nella sessione (LSP ri-riportata dal router dopo il riavvio di `polad`), non manda un nuovo PCInitiate (che il router rifiuta con PCErr 23/1) ma memorizza il percorso dinamico sulla LSP esistente e manda un PCUpdate. Da quel momento Pola la ricalcola di nuovo quando cambia il TED (patch 0002).

Scoperta utile per la documentazione: **SR OS rifiuta di cancellare una LSP PCE-initiated dopo che la sessione PCEP è stata ricreata** (PCErr tipo 19 valore 3 al PCInitiate di rimozione). Per questo la riconciliazione adotta invece di cancellare e ricreare.

## Prove

| Prova | Esito |
|---|---|
| Create dinamica (igp), con waypoint (te via SR1-ACC1), esplicita | ✅ percorsi `20011→20013`, `20003→20004→20013`, `20004→20003→20010`; i router mostrano le LSP |
| `DELETE` di una LSP gestita | ✅ rimossa dal router |
| `DELETE` di una LSP del router | ✅ 403, non toccata |
| Nome duplicato / headend sconosciuto | ✅ 409 / 400 |
| Riavvio di `polad` con due policy dinamiche | ✅ riadottate entro ~60 s (il tempo della risincronizzazione PCEP); in un caso Pola le aveva perse del tutto e il bridge le ha ricreate |
| Guasto del link L3 (porta giù su **entrambi** i lati) | ✅ `br-igp` ricalcolata via SR1-ACC1 in **11 s**; ripristinata in 31 s dopo il ripristino del link |
| Proxy Node: 405 su metodi non previsti, 403 sulla LSP protetta, SSE inoltrato | ✅ |
| `pce.html`: sintassi e rendering con dati reali (prova con DOM simulato) | ✅ (nessun browser nell'ambiente: la verifica visiva va fatta a mano) |

## Limiti e punti aperti

- **Controllo visivo**: non avendo un browser nell'ambiente, `pce.html` è verificata con un DOM simulato e con le API reali, non a occhio. Va aperta una volta.
- Le policy **create a mano con la CLI di Pola** (come `dyn-a11-a13-*` della Fase 2) compaiono come «Pola», non gestite: il bridge non le cancella.
- La cancellazione di una policy **esplicita** ri-riportata dopo un riavvio di Pola (rara) fallirebbe con lo stesso PCErr 19/3: il bridge segnala l'errore ma non può risolverlo (serve rimuoverla dal router).
- Il registro è nel container di Pola: un redeploy completo lo azzera (voluto, il lab riparte pulito).
- Il percorso disegnato è stimato (punto 4).
- Restano i limiti della Fase 2: un solo speaker BGP-LS, rilevamento guasti lento senza BFD (11 s con porta giù su entrambi i lati, 23 s su uno solo).

## Verifica da avvio pulito

Ricreato il lab con `bash pce/pce-up.sh` (nessun intervento manuale sul PCE): 7 sessioni PCEP, TED 7 nodi / 8 link, bridge raggiungibile anche dal proxy Node (`/api/pce/health`), una policy creata dall'API subito attiva (`ACCESS1-1 → ACCESS1-2 → ACCESS1-3`). `pce-up.sh` ora attende e stampa questo quadro.

Un problema **estraneo al PCE** ma da sapere: in questo avvio `apk add python3` nei container RTU1, RTU2 e SCADA è fallito («network connection aborted», proxy momentaneamente irraggiungibile), quindi i daemon GOOSE/SCADA non sono partiti. L'ho risolto a mano (apk add con il proxy + avvio dei processi come nelle righe `exec` di `network.yaml`) e GOOSE è tornato `peer_alive: true`. Se capita ancora, ripetere l'installazione con il proxy e riavviare i daemon, oppure rifare `pce-up.sh`.

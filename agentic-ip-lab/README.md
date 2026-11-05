# Agentic IP Lab · Smart Grid IP/MPLS

Demo interattiva del ciclo di controllo agentico descritto nel white paper Appledore/Nokia ("It helps to know what you're talking about"):
**intento → osserva → decidi (digital twin + guardrail) → agisci → verifica**, con approvazione umana, rollback ed escalation.

Zero dipendenze: serve solo Node.js ≥ 18.

## Avvio rapido
```bash
cp .env.example .env     # una volta: indirizzo, porta, proxy, chiavi (il file .env non è versionato)
node server.js            # http://127.0.0.1:3100 di default; HOST=<ip> (o 0.0.0.0) per esporlo in rete, PORT per la porta (3100 è usata anche dal backend NRSII: PORT=3110)
node bin/lab.js status    # CLI (altro terminale)
node bin/headless.js degrade auto   # senza server né browser (scenari: degrade, latency, cut, bad_change, burst, node)
npm test                  # 68 test: scenari, coerenza con il lab, driver reale (esecutore finto), endpoint
node bin/check-lab.js     # confronta config.json con network.yaml del lab in funzione
```
Di default gira un **simulatore** (IS-IS SPF, protezione TI-LFA, telemetria, allarmi): non servono Docker né licenze.

## Topologia: il lab containerlab «Smart-Grid»
La demo modella il lab in funzione (`SMART-GRID-LAB/SMART-GRID-DEMO/network.yaml`, Nokia SR-SIM 25.10, IS-IS istanza 1, SR-MPLS + TI-LFA):

```
            dc1 ─────L8───── dc2          SCADA: eth2→dc2 (primario), eth1→dc1 (backup)
             │                │
            L1                L2
             │                │
         SR1-ACC1 ──L7── SR1-ACC2
             │                │
            L5                L6
             │                │
        ACCESS1-1 ─L3─ ACCESS1-2 ─L4─ ACCESS1-3
          RTU1                           RTU2
```
| Elemento | Nel lab | In `config.json` |
|---|---|---|
| Router | `dc1`, `dc2`, `SR1-ACC1/2`, `ACCESS1-1/2/3` (IP di management 192.168.30.x) | `nodes` (con `mgmt`, `sys`, `sid`) |
| Link | 8 link router-router, tutti con metrica IS-IS 10 | `links` L1–L8 (porte e nomi interfaccia come sui router) |
| Host | RTU1, RTU2 (teleprotezione + SCADA), SCADA dual-homed su dc1/dc2 | `hosts` (disegnati nella topologia, non nel grafo di routing) |
| Teleprotezione | VPLS 100 tra ACCESS1-1 e ACCESS1-3 (RTU1 ↔ RTU2), **critica** | servizio `S-TP` |
| SCADA | VPRN 200: SCADA ↔ RTU1 (IEC 60870-5-104), dc2 poi dc1 | servizio `S-SCADA` (`b: ["dc2","dc1"]` = failover) |

**Cosa NON è nel lab e quindi è un'ipotesi della demo:** banda dei link (le porte SR-SIM sono virtuali da 100G: qui 1 Gbps sull'anello d'accesso e 10 Gbps sul resto, per rendere possibile una congestione), ritardi, domanda di traffico e SLA (8 ms teleprotezione, 50 ms SCADA).
`node bin/check-lab.js` e i test verificano che nodi, IP, link, porte e attacchi degli host coincidano con `network.yaml`; se il lab non c'è si usa lo snapshot `tests/fixtures/smart-grid.topology.json` (`node bin/check-lab.js --snapshot` per aggiornarlo).

## Scenari (concetto del paper → cosa si vede)
| Scenario | Cosa mostra | Concetto |
|---|---|---|
| **Aumento di latenza** (L3 o L4, anello d'accesso, +12 ms) | Il link resta su, senza errori e con RX normale: nessun allarme di link down, ma S-TP (teleprotezione, SLA 8 ms) sfora lo SLA (13,3 ms) e compaiono solo `DELAY_HIGH` e `SLA_BREACH`. L'IGP non se ne accorge e l'SDP 100 (`sr-isis true`) segue l'IGP. L'agente rileva il ritardo one-way, elenca gli **LSP SR-TE pre-configurati** su ACCESS1-1 (`to-ACCESS1-3`) e ACCESS1-3 (`TO-ACCESS1-1`), li prova sul twin uno per uno (il principale passa da ACCESS1-2: 13,3 ms, non risolve; il backup passa da SR1-ACC1/SR1-ACC2: 1,45 ms, risolve) e, dopo l'approvazione, **sostituisce `sr-isis` con l'LSP nell'SDP su entrambi i PE** attivando il backup. Nessuna interruzione, protezione TI-LFA mantenuta, rollback possibile. Senza LSP utili ripiega sulla metrica IS-IS | Prestazioni, non solo guasti; scelta tra più rimedi con il twin; re-route dei servizi critici |
| **Degrado ottico silenzioso** (L3, ACCESS1-1↔ACCESS1-2) | Nessun allarme: l'agente vede la deriva di RX/errori, alza la metrica IS-IS e sposta S-TP su SR1-ACC1/2 PRIMA del guasto. Quando il link cade, interruzione 0 ms. Spegni l'agente per vedere ~35 ms di TI-LFA | Quiet failures, NOC proattivo |
| **Taglio fibra** (L4, ACCESS1-2↔ACCESS1-3) | ~11 allarmi grezzi su 5 livelli → 1 incidente; TI-LFA sposta S-TP in ~35 ms, ma l'anello è aperto: S-TP resta senza protezione residua. L'agente lo rileva, lo dichiara («servizi DEGRADATI») e passa all'umano per l'intervento sul campo | Correlazione, limiti dell'automazione |
| **Change errato** (L6, SR1-ACC2↔ACCESS1-3) | Un operatore spegne l'uplink di backup di ACCESS1-3: nessun allarme di servizio, ma l'intento «protetto» di S-TP è violato. L'agente lo correla al change (ontologia: L6 è nel backup di S-TP) e fa rollback | Intento, ontologia, change management |
| **Picco di traffico SCADA** (S-SCADA) | Raffica sul link d'accesso L5 (1 Gbps): rate-limit solo su S-SCADA (non critico), mai su S-TP. Funziona anche con S-TP già reinstradata sullo stesso link dopo un taglio | Domain-first, guardrail |
| **Nodo spento** (SR1-ACC1) | Impatto da percorso normale (S-SCADA) e da backup (S-TP), protezione persa, escalation | Impatto dall'ontologia |

Provare anche: **autonomia** Osserva / Proponi (approvazione) / Auto; **guardrail** (chiamare `apply_change` su S-TP viene bloccato); **agente spento**; **failover SCADA** (spegni `dc2`: S-SCADA passa su dc1).

## Architettura
`config.json` (unica sorgente) → `lib/sim.js` (rete) → `lib/ontology.js` (entità/relazioni) → `lib/twin.js` (prova sul gemello) → `lib/guardrails.js` → `lib/tools.js` (strumenti in stile MCP, anche via JSON-RPC su `POST /mcp`) → `lib/agent.js` (macchina a stati deterministica) → `server.js` (REST + SSE) → `public/index.html`.
L'agente agisce **solo** tramite gli strumenti, tutti tracciati nel pannello «Chiamate agli strumenti».
### Cervello Claude («Claude decide»)

Il selettore **Cervello** dell'interfaccia (o `AGENT_BRAIN=claude` all'avvio) sostituisce la sequenza fissa di passi con un modello Claude che **decide da solo quali strumenti MCP chiamare e cosa concludere**. Ogni passo dell'agente è una chiamata al modello: Claude scrive una o due frasi, chiede gli strumenti (`get_alarms`, `get_telemetry`, `query_ontology`, `analyze_impact`, `list_changes`, `simulate_change`, `check_guardrails`, `apply_change`, `update_ticket`) e alla fine chiama `finish_incident` con causa radice e sintesi. Nell'interfaccia ogni passo porta l'etichetta «Claude · modello» e un riassunto del ragionamento.

- **Claude non tocca la rete e non si approva da solo.** Una proposta (`apply_change`) la valuta sempre il codice: prova sul digital twin, guardrail, poi il livello di autonomia (*osserva*: registra soltanto; *proponi*: attende l'approvazione umana; *auto*: applica). Dopo un change, la **verifica è deterministica** e fa rollback se introduce violazioni; se Claude dice «risolto» senza aver applicato nulla mentre il guasto c'è ancora, l'incidente passa comunque all'umano.
- **Ripiego:** se l'API fallisce, manca la chiave, il modello rifiuta, risponde troncato o non chiude entro 14 passi, l'incidente prosegue con il ragionamento deterministico e l'interfaccia lo dichiara (Claude resta spento finché non lo riattivi). Se un change era già applicato, viene verificato e passato all'operatore.
- **Configurazione:** l'SDK ufficiale `@anthropic-ai/sdk` è una dipendenza *opzionale* (`npm install`); servono `ANTHROPIC_API_KEY` (o `ant auth login`) nell'ambiente del server. `AGENT_MODEL` (predefinito `claude-opus-5-5`) e `AGENT_EFFORT` (`low`…`max`, predefinito `medium`) ne regolano modello e profondità. Senza credenziali il pulsante Claude è disabilitato e spiega perché. Dietro un proxy (`https_proxy`, rispettando `no_proxy`) il client lo usa tramite `undici` (dipendenza opzionale): il fetch di Node da solo lo ignora e l'SDK darebbe «Connection error». Non mettere mai la chiave nel repository.
- **Token:** a fine incidente il passo di chiusura riporta i token usati (totale, ingresso, uscita, letti dalla cache, numero di chiamate), lo stesso conteggio è nel ticket, nell'etichetta «Claude · N token» dell'incidente e, per passo, nell'intestazione di ogni passo. Con il cervello deterministico non c'è alcun conteggio.
- **Costo e ritmo:** un incidente richiede 5-8 chiamate; il ritmo minimo di 2 s tra i passi resta, e ogni chiamata ne aggiunge la latenza.
- I test usano un client finto a copione (`tests/fake-claude.js`): non fanno chiamate di rete.

Il vecchio hook `lib/llm.js` (endpoint compatibile OpenAI, `LLM_URL`/`LLM_API_KEY`) riformula solo la causa radice del cervello deterministico: se manca o fallisce si usa il testo deterministico.

## Interfaccia e design
Una sola pagina (`public/index.html`, nessuna dipendenza), **nello stile della dashboard Smart Grid** (`smart-grid.css`): carta grigio-beige, barra nera accanto al titolo, titoli chiari in maiuscolo con filetto, Archivo + IBM Plex Mono, pulsanti a spigolo vivo con bordo nero, pillole mono; nella mappa fasce per livello (CORE / AGGREGAZIONE / ACCESSO / APPARATI), apparati scuri con LED, collegamenti sottili (dorsale ardesia, aggregazione lavanda, accesso verde-acqua), teleprotezione in viola e SCADA in ambra come nella mappa MPLS della dashboard. Solo tema chiaro, come il riferimento. I font arrivano da Google Fonts (come nella dashboard); offline si usano font di sistema.
- **Gerarchia:** un solo numero in evidenza («servizi nel loro intento»); scenari e agente nella stessa colonna; autonomia e on/off dell'agente nella scheda dell'agente; stato del **lab reale** in intestazione.
- **Ritmo dell'agente:** tra un passo e il successivo passano **almeno 2 secondi** (`agent.stepDelayMs` in `config.json`; il server impone comunque un minimo di 2000 ms anche se `AGENT_STEP_MS` è più basso, e `AGENT_STEP_MS=3000` lo rallenta ancora). La pausa è misurata dall'ultimo passo eseguito; il primo passo di un incidente parte subito. `bin/headless.js` e i test non hanno pause. Un degrado silenzioso si chiude in ~33 s, prima della perdita di segnale (~50 s).
- **Ciclo di controllo visibile:** stepper *Intento → Osserva → Decidi → Agisci → Verifica* per ogni incidente («Agisci» barrato quando non ci sono azioni di configurazione); richiesta di approvazione descritta in italiano.
- **Mappa:** stati dei link con icona + parola (● ok, ▲ carico alto o segnale degradato, ◆ saturo, ✕ giù); i link sani restano nel colore del livello, quelli in difetto si ingrossano e prendono il colore di stato; metrica modificata dall'agente evidenziata (`m500↑`); percorsi dei servizi sempre visibili (S-TP linea continua, S-SCADA punteggiata).
- **Telemetria del link selezionato:** RX, errori, utilizzo con le soglie «agente» e «allarme», marcatori di guasto e change, cursore con tooltip (mouse e frecce), vista tabella (`/api/history/<link>`).
- **Tunnel e LSP attivi, cambi di percorso** (nella scheda «Topologia e servizi», sotto la mappa): per ogni servizio il binding (SDP 100 / VPRN 200 auto-bind), il tunnel in uso (`sr-isis` = segue l'IGP, oppure l'LSP SR-TE con ruolo principale/backup), il percorso router per router in ciascun verso con la latenza, e gli LSP pre-configurati non in uso. Sotto, la cronologia dei cambi: istante, servizio, tunnel e percorso prima/dopo, latenza prima→dopo e causa (guasto con TI-LFA, change dell'agente o dell'operatore con il suo ID, riconvergenza IGP). Un cambio è registrato anche quando i link restano gli stessi ma cambia il tunnel (SDP da `sr-isis` al principale dell'LSP). Per 20 s dopo un cambio il servizio è evidenziato. Dati dal simulatore: `view().pathChanges` e `services[].tunnel`.
- **Centro allarmi** (sezione a tutta larghezza): tutti gli allarmi grezzi generati da un guasto, per mostrare la complessità del monitoring. Riepilogo (attivi, livelli e apparati coinvolti, segnali di partenza contro sintomi, gravità), barre per livello della pila (fisico/ottico, BFD, IS-IS, MPLS·SR-TE, BGP VPN, servizio, applicazione, gestione, capacità), andamento degli allarmi generati negli ultimi 60 s e tabella filtrabile per stato, gravità, livello, tipo e testo libero. Un taglio di fibra produce ~11 allarmi, lo spegnimento di ACCESS1-3 ~20 su 8 livelli (LOS, BFD, IS-IS, FRR, LSP SR-TE, sessioni iBGP, istanze VPLS/VPRN, perdita GOOSE sulle RTU, timeout SNMP/gNMI). Il degrado silenzioso, invece, non ne genera nessuno. Il simulatore assegna a ogni allarme `layer` e `root` (segnale di partenza o sintomo a cascata).
- **Ontologia** con relazioni cliccabili; **registro a schede** (chiamate MCP, eventi, ticket, **lab reale** con i comandi eseguiti).
- **Accessibilità:** testi ≥ 12 px effettivi, controlli ≥ 40 px, tastiera completa (il focus resta al suo posto a ogni aggiornamento), annunci per lettori di schermo, `prefers-reduced-motion`, mobile senza scroll orizzontale della pagina. Colori dei servizi e degli stati validati su carta e fasce con `validate_palette.py` di dataviz (ΔE ≥ 28, segni ≥ 3:1); `axe-core` WCAG 2.1 AA: 0 violazioni.

## Iniezione REALE dei guasti sul lab Smart-Grid
Quando l'Agentic IP Lab simula un guasto, **il guasto viene iniettato sui router veri** del lab containerlab in funzione. Il simulatore resta il modello e la fonte della telemetria (RX, errori, utilizzo, allarmi); un *riconciliatore* (`lib/drivers/clab.js`) porta i router allo stato del simulatore a ogni cambiamento, quindi segue anche ciò che il simulatore fa da solo (degrado → LOS) e le azioni dell'agente.

| Guasto simulato | Effetto reale |
|---|---|
| Taglio fibra, change errato (`link_down`, `bad_change`) | gNMI `admin-state disable` sulle due porte del link |
| Nodo spento (`node_down`) | `disable` di tutte le porte del nodo, comprese le SAP verso RTU/SCADA; il management resta su (nessun `docker stop`) |
| Degrado ottico (`link_degrade`) | perdita di pacchetti crescente (`tc netem`, fino al 20%) sulle interfacce dei due router, poi LOS = porte spente |
| Aumento di latenza (`latency_up`) | ritardo aggiunto con `tc netem delay` in uscita sulle due porte del link (+12 ms per verso) |
| Azione `set_sdp_transport` | gNMI su ACCESS1-1 e ACCESS1-3: `service sdp 100 lsp <nome>` + `sr-isis false`; con percorso «backup» si spegne anche il `primary` dell'LSP (`mpls lsp … primary … admin-state disable`) perché subentri lo standby. Rollback: `sr-isis true`, primary riacceso, lsp tolto dall'SDP. **Non provata sui router veri**: i test usano l'esecutore finto; la sintassi gNMI va verificata alla prima esecuzione con `CLAB_EXEC=1`, e il cambio di binding dell'SDP può causare una breve interruzione della teleprotezione |
| Picco di traffico SCADA (`congestion`) | `iperf3` UDP SCADA → RTU1 attraverso la VPRN, in scala 1:100 (960 Mbps simulati ≈ 9,6 Mbps, tetto 30); il rate-limit dell'agente riavvia il flusso a un tasso minore |
| Azione dell'agente `set_isis_metric` | gNMI `set` della metrica IS-IS livello 2 (istanza 1) sulle due interfacce; il rollback la cancella (torna al default) |

**Sicurezza.** Tutto è reversibile e tracciato in `.lab-state.json`: si toccano solo porte, metriche e interfacce cambiate dal driver (una porta già spenta dall'operatore resta com'è). Reset, «Ripara», uscita del server (`SIGINT`/`SIGTERM`, con ripristino prima di uscire) annullano le modifiche; all'avvio il server annulla i residui di un'esecuzione interrotta. Dopo un crash: `node bin/restore-lab.js` (oppure `--force` per riportare a default tutte le porte e metriche della config). Non si esegue mai `docker stop` né `admin save`. La capacità reale del percorso è di pochi Mbps (a 20 Mbps il ricevitore perde il 42%): per questo il traffico è scalato.
`CLAB_EXEC=0 node server.js` = prova a secco (nessun comando eseguito); il sudo senza password serve per `nsenter`/`tc`. L'intestazione mostra lo stato (`ATTIVO · 2 porte spente`, `PROVA A SECCO`, errori) e la scheda «Lab reale» del registro elenca ogni comando. Verificato dal vivo su L8 (dc1–dc2, collegamento di backup): porte `oper down`, adiacenze IS-IS 2→1, netem 2→8%, metrica 500 sui router, `iperf3` attivo, ripristino completo anche con `SIGTERM`. I test usano un esecutore finto e non toccano il lab.

## Cautele
- È una **dimostrazione illustrativa**: il simulatore non è SR OS e i numeri (latenze, 35 ms di TI-LFA) sono ipotesi di modello.
- Il progetto riprende l'architettura della dashboard Smart Grid interna (Node.js nativo, `config.json`, SVG) ma è scritto da zero: non contiene codice interno. Prima di condividerlo all'esterno verifica comunque classificazione, nomi dei clienti e l'uso del marchio Nokia.
- Il white paper è sponsorizzato da Nokia.

## LSP pre-configurati e scenario «SDP su LSP»

`config.json → lsps` descrive gli LSP SR-TE p2p della teleprotezione (nomi, percorsi principale/standby e hop). Il simulatore li usa così: SDP su `sr-isis` = percorso IGP; SDP legato all'LSP = percorso dell'LSP (principale, con standby che subentra se l'hop sparisce; oppure «backup» con principale spento). Per verso conta la latenza peggiore. Se l'LSP non ha alcun percorso utilizzabile l'SDP è giù, senza ripiego sull'IGP, come sul router.

Stato del lab reale (letto in sola lettura con `node bin/check-lsp.js`): su **ACCESS1-1** l'LSP `to-ACCESS1-3` ha il principale via ACCESS1-2 (il link lento) e lo standby via SR1-ACC1; su **ACCESS1-3** l'LSP `TO-ACCESS1-1` ha solo un principale senza hop (CSPF libero, quindi segue l'IGP). Perché l'intera teleprotezione, in entrambi i versi, eviti il link lento serve il percorso di backup anche su ACCESS1-3 (il simulatore lo assume, marcato `planned`). Comandi da eseguire sul router (il controllo li ristampa):

```
# ACCESS1-3
/configure router "Base" mpls path "to-ACCESS1-1-backup" admin-state enable
/configure router "Base" mpls path "to-ACCESS1-1-backup" hop 1 ip-address 100.0.0.2 type strict
/configure router "Base" mpls lsp "TO-ACCESS1-1" secondary "to-ACCESS1-1-backup" admin-state enable
/configure router "Base" mpls lsp "TO-ACCESS1-1" secondary "to-ACCESS1-1-backup" standby true
/commit
```

Finché il backup di ritorno non esiste, il driver reale lo segnala nello stato del lab e lascia acceso il principale su ACCESS1-3.

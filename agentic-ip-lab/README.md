# Agentic IP Lab · Smart Grid IP/MPLS

Demo interattiva del ciclo di controllo agentico descritto nel white paper Appledore/Nokia ("It helps to know what you're talking about"):
**intento → osserva → decidi (digital twin + guardrail) → agisci → verifica**, con approvazione umana, rollback ed escalation.

Zero dipendenze: serve solo Node.js ≥ 18.

## Avvio rapido
```bash
cp .env.example .env     # una volta: indirizzo, porta, proxy, chiavi (il file .env non è versionato)
node server.js            # http://127.0.0.1:3100 di default = Home del progetto (l'Agentic IP Lab è su /lab); HOST=<ip> (o 0.0.0.0) per esporlo in rete, PORT per la porta (3100 è usata anche dal backend NRSII: PORT=3110)
node bin/lab.js status    # CLI (altro terminale)
node bin/headless.js degrade auto   # senza server né browser (scenari: degrade, latency, jitter, cut, bad_change, burst, node)
npm test                  # 84 test: scenari, coerenza con il lab, driver reale (esecutore finto), endpoint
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
| **Aumento di latenza** (L3 o L4, anello d'accesso, **+3 s** di ritardo) | Link su, senza errori, RX normale: nessun allarme di link down; S-TP (teleprotezione, SLA 8 ms) sfora lo SLA (circa 3001 ms contro 8 ms) e compaiono solo `DELAY_HIGH` e `SLA_BREACH`. Il suo SDP 100 usa un **LSP SR-TE a ritardo minimo** (Flex-Algo 128, metrica `delay`): dopo ~4 s di riconvergenza l'LSP si **ricalcola da solo** su ACCESS1-1 › SR1-ACC1 › SR1-ACC2 › ACCESS1-3 (1,45 ms). L'agente non cambia nulla: attende, verifica, documenta (con il percorso prima/dopo) e chiude. Se la rete non basta (tutti i percorsi lenti) ripianifica: prova sul twin i percorsi dell'LSP (principale/standby) o la metrica IS-IS | Prestazioni, non solo guasti; self-healing della rete e ruolo dell'agente come verificatore |
| **Aumento di jitter** (L3, +3 ms) | Come sopra, ma sale solo il jitter: S-TP (sensibile anche al jitter, SLA 1 ms) sfora lo SLA di jitter. Il link supera `flexalgo.maxJitterMs` (1 ms), prende l'admin-group `high-jitter` ed è **escluso dal Flex-Algo**: l'LSP cambia percorso dopo ~4 s. Allarmi `JITTER_HIGH` e `SLA_BREACH` | Sensibilità a delay **e** jitter |
| **Degrado ottico silenzioso** (L3, ACCESS1-1↔ACCESS1-2) | Nessun allarme: l'agente vede la deriva di RX/errori, attiva lo standby dell'LSP (`set_sdp_transport secondary`, il principale segue il ritardo e non la metrica IS-IS) e sposta S-TP su SR1-ACC1/2 PRIMA del guasto. Quando il link cade, interruzione 0 ms. Spegni l'agente per vedere ~35 ms di TI-LFA | Quiet failures, NOC proattivo |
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

**Come attivare Claude (passo per passo)**
1. **Chiave API:** creane una nella console Anthropic (console.anthropic.com → API keys). Serve un account con crediti; è una chiave a consumo, diversa dall'abbonamento a Claude.ai.
2. **Dipendenze:** nella cartella `agentic-ip-lab` esegui `npm install`. `node_modules` non è su GitHub e l'SDK `@anthropic-ai/sdk` (con `undici`, per i proxy) è una dipendenza opzionale: senza, il pulsante Claude resta spento con «SDK non installato».
3. **Credenziali:** copia `.env.example` in `.env` (stessa cartella di `server.js`) e scrivi la riga `ANTHROPIC_API_KEY=sk-ant-...` (senza spazi attorno a `=`). In alternativa esporta la variabile nella shell prima dell'avvio (`export ANTHROPIC_API_KEY=...`) oppure usa `ant auth login`. `.env` è ignorato da git: **non mettere mai la chiave nel repository** né in `README.md` o `.env.example`.
4. **(Facoltativo)** nello stesso `.env`: `AGENT_MODEL` (predefinito `claude-opus-5-5`), `AGENT_EFFORT` (`low`…`max`, predefinito `medium`), `AGENT_BRAIN=claude` per partire già con Claude, `https_proxy` / `no_proxy` se esci da un proxy aziendale, `ANTHROPIC_BASE_URL` per un gateway.
5. **Riavvia il server** (`node server.js` o `npm start`): il `.env` si legge solo all'avvio. Poi ricarica la pagina.
6. **Usalo:** nella scheda dell'agente, sezione **Cervello**, scegli **Claude**. Provoca un guasto da uno scenario: ogni passo dell'agente porta l'etichetta «Claude · modello» e un riassunto del ragionamento; a fine incidente compaiono i token usati. Per decidere cosa fa, imposta anche il livello di autonomia (osserva / proponi / auto).

**Se Claude non si può scegliere**, sotto «Cervello» la pagina scrive il motivo:

| Messaggio | Causa e rimedio |
|---|---|
| «SDK non installato» | Esegui `npm install` nella cartella `agentic-ip-lab` e riavvia. |
| «credenziali mancanti» | Il file deve essere `agentic-ip-lab/.env` (non nella cartella superiore, non `.env.txt`), con `ANTHROPIC_API_KEY=…`; riavvia il server. |
| «Connection error» / timeout | Rete o proxy: imposta `https_proxy` (e `no_proxy`) nel `.env`; serve `undici` (`npm install`). |
| 401 / «invalid x-api-key» | Chiave errata, scaduta o senza crediti: rigenerala nella console. |
| Dopo un errore Claude si spegne da solo | È il ripiego: l'incidente prosegue col ragionamento deterministico; riattiva Claude dal selettore dopo aver corretto la causa. |

Il pulsante resta disattivato finché il server non vede le credenziali; con Claude attivo i dati del lab (allarmi, telemetria, topologia) vengono inviati all'API Anthropic: evitalo se non vuoi che escano dalla rete. Ogni incidente fa 5-8 chiamate al modello (costo a consumo).

**Chiedi a Claude: verifiche di stato con un prompt.** Con il cervello **Claude** attivo, nella scheda dell'agente compare la sezione **«Chiedi a Claude»**: scrivi una domanda (Invio per inviare, Maiusc+Invio per andare a capo) o scegli uno degli esempi, e Claude risponde in italiano, in breve, con i valori letti.
- **Cosa si può chiedere:** semplici verifiche di **stato dei router, dei protocolli e delle interfacce**, per esempio «le adiacenze IS-IS di dc1 sono tutte up?», «quali porte sono giù su ACCESS1-2?», «stato delle sessioni BGP su dc1 e dc2», «l'LSP to-ACCESS1-3 è up? quale percorso usa?», «versione e uptime di tutti i router».
- **Sola lettura:** Claude ha solo strumenti di lettura. Con il **lab reale collegato** usa `router_state`, una lettura gNMI `get` su `/state/…` del router scelto (argomenti pronti: `system`, `ports`, `interfaces`, `isis`, `isis_adjacencies`, `bgp`, `lsps`, `sdp`, oppure un percorso `/state/…` preciso; mai `/configure`, mai `set`). Senza lab reale (simulato o prova a secco) usa i dati del simulatore (`get_topology`, `get_alarms`, `get_telemetry`, `list_lsps`, …) e lo dichiara. Non ha `apply_change`, né può aprire ticket o chiudere incidenti: se gli chiedi una modifica risponde che da qui si può solo verificare. Il testo restituito dai router è trattato come dato, non come istruzioni.
- **Contesto:** le ultime 6 domande (solo testo) fanno da contesto, la storia si ripristina ricaricando la pagina (`GET /api/chat`) e si azzera con «Reset». Una domanda alla volta, massimo 2000 caratteri; ogni risposta mostra gli strumenti usati e i token. `POST /api/ask {prompt}` fa la stessa cosa da riga di comando; `ASK_EFFORT` (predefinito `low`) regola la profondità, il modello è `AGENT_MODEL`. Le chiamate sono nel registro degli strumenti con autore `claude-chat`.
- **Sul Mac** le letture passano da `docker exec` come le altre (vedi «Mac»).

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
- **LSP sulla mappa** (scheda «Topologia e servizi»): il percorso dell'LSP è evidenziato con un alone viola, dash animati che scorrono nel verso del traffico con frecce, **numeri sugli hop** (1, 2, 3…), il ritorno come linea tratteggiata parallela; dopo un cambio il **percorso precedente** resta per 30 s come linea rossa puntinata, e durante il ricalcolo il **percorso di destinazione** è un contorno viola tratteggiato. Sotto la mappa una barra riassume LSP, ruolo (principale/standby), hop numerati, latenza rispetto allo SLA, ritorno e causa dell'ultimo cambio. Le animazioni si fermano con «riduci movimento» del sistema; legenda in fondo.
- **Tunnel e LSP attivi, cambi di percorso** (nella scheda «Topologia e servizi», sotto la mappa): per ogni servizio il binding (SDP 100 / VPRN 200 auto-bind), il tunnel in uso (LSP SR-TE principale a ritardo minimo o standby, oppure `sr-isis`), il **Flex-Algo** con la sua regola (metrica delay, link con jitter oltre soglia esclusi, riconvergenza), il percorso router per router di **andata e ritorno** con la latenza, e il **ricalcolo dell'LSP in corso** con il tempo mancante e il percorso di destinazione. Sotto, la cronologia dei **cambi di percorso** durante la simulazione e la correzione degli eventi: istante, servizio, LSP e percorsi (andata/ritorno) prima e dopo, latenza prima→dopo e causa (Flex-Algo che ricalcola l'LSP per ritardo o jitter, guasto con TI-LFA, change con il suo ID, riconvergenza IGP). Un cambio è registrato anche quando i link restano gli stessi ma cambia il tunnel. Per 20 s dopo un cambio il servizio è evidenziato. La tabella dei servizi mostra latenza **e jitter** rispetto agli SLA e il dettaglio del link ha il grafico del jitter. Dati: `view().pathChanges`, `services[].tunnel`.
- **Centro allarmi** (sezione a tutta larghezza): tutti gli allarmi grezzi generati da un guasto, per mostrare la complessità del monitoring. Riepilogo (attivi, livelli e apparati coinvolti, segnali di partenza contro sintomi, gravità), barre per livello della pila (fisico/ottico, BFD, IS-IS, MPLS·SR-TE, BGP VPN, servizio, applicazione, gestione, capacità), andamento degli allarmi generati negli ultimi 60 s e tabella filtrabile per stato, gravità, livello, tipo e testo libero. Un taglio di fibra produce ~11 allarmi, lo spegnimento di ACCESS1-3 ~20 su 8 livelli (LOS, BFD, IS-IS, FRR, LSP SR-TE, sessioni iBGP, istanze VPLS/VPRN, perdita GOOSE sulle RTU, timeout SNMP/gNMI). Il degrado silenzioso, invece, non ne genera nessuno. Il simulatore assegna a ogni allarme `layer` e `root` (segnale di partenza o sintomo a cascata).
- **Ontologia** con relazioni cliccabili; **registro a schede** (chiamate MCP, eventi, ticket, **lab reale** con i comandi eseguiti).
- **Accessibilità:** testi ≥ 12 px effettivi, controlli ≥ 40 px, tastiera completa (il focus resta al suo posto a ogni aggiornamento), annunci per lettori di schermo, `prefers-reduced-motion`, mobile senza scroll orizzontale della pagina. Colori dei servizi e degli stati validati su carta e fasce con `validate_palette.py` di dataviz (ΔE ≥ 28, segni ≥ 3:1); `axe-core` WCAG 2.1 AA: 0 violazioni.

## Home del progetto e design della rete Smart Grid (progetto unico)
**`/`** (`public/home.html`; `/home` reindirizza qui) è la pagina d'ingresso sulla porta 3100: tre schede con spiegazione e pulsante per il design didattico (Teleprotezioni e Architettura), la **Smart Grid Dashboard** (porta 3000, stesso host; mostra se è raggiungibile) e l'**Agentic IP Lab**, più un percorso consigliato. L'Agentic IP Lab è su **`/lab`** (`http://<host>:3100/lab`). Vi si torna dal link «Home del progetto» nell'intestazione e da «⌂ Home» nelle pagine del design.

Nell'intestazione, accanto allo stato del lab, il blocco **Design Smart Grid** apre le due pagine del design sviluppato a parte, che spiega come funziona una rete Smart Grid:
- **Teleprotezioni** (`/design/teleprotezioni.dc.html`, versione inglese: `/design/teleprotezioni.en.dc.html`, selettore IT/EN nell’intestazione): evoluzione della rete in 4 fasi, schemi POTT/PUTT/DCB/GOOSE, effetto di ritardo e jitter dell'IP/MPLS, simulatore passo-passo e glossario.
- **Architettura** (`/design/architettura.dc.html`): catena di potenza e rete di controllo IP/MPLS, servizi (teleprotezione, SCADA, WAMS, AMI, DER, PTP) e pannello dei componenti.
- **↗ Originale**: il design su claude.ai (privato, serve l'accesso). Dalle pagine locali un rimando riporta al lab, e nella tabella dei servizi l'intento con jitter rimanda al design.

Le pagine sono servite da `public/design/` senza dipendenze di rete: React, ReactDOM e Babel stanno in `public/design/vendor/` (licenza MIT, hash SHA-384 verificati su quelli di `support.js`). **Non definire `window.__resources`** nelle pagine: disattiva la correzione di `support.js` per le tabelle e le righe `<sc-for>` restano vuote. Solo il font Archivo arriva da Google Fonts (offline si usa un font di sistema). Verificato anche da `tests/scenarios.test.js`.

## Iniezione REALE dei guasti sul lab Smart-Grid
Quando l'Agentic IP Lab simula un guasto, **il guasto viene iniettato sui router veri** del lab containerlab in funzione. Il simulatore resta il modello e la fonte della telemetria (RX, errori, utilizzo, allarmi); un *riconciliatore* (`lib/drivers/clab.js`) porta i router allo stato del simulatore a ogni cambiamento, quindi segue anche ciò che il simulatore fa da solo (degrado → LOS) e le azioni dell'agente.

| Guasto simulato | Effetto reale |
|---|---|
| Taglio fibra, change errato (`link_down`, `bad_change`) | gNMI `admin-state disable` sulle due porte del link |
| Nodo spento (`node_down`) | `disable` di tutte le porte del nodo, comprese le SAP verso RTU/SCADA; il management resta su (nessun `docker stop`) |
| Degrado ottico (`link_degrade`) | perdita di pacchetti crescente (`tc netem`, fino al 20%) sulle interfacce dei due router, poi LOS = porte spente |
| Aumento di latenza (`latency_up`) | ritardo aggiunto con `tc netem delay` in uscita sulle due porte del link (+3000 ms per verso nello scenario; la coda netem è portata a 100000 pacchetti sopra i 500 ms) |
| Aumento di jitter (`jitter_up`) | `tc netem delay 0ms Xms` (jitter) sulle due porte; oltre `flexalgo.maxJitterMs` l'interfaccia riceve l'admin-group `high-jitter` (inviato come oggetto del contenitore `if-attribute`: la lista diretta veniva rifiutata dal router con «Invalid JSON data type - leaf-list»; da riverificare dal vivo) (escluso dal Flex-Algo) |
| Ritardo e Flex-Algo | con `latency_up` si aggiorna anche `if-attribute delay static` (µs) delle due interfacce: IS-IS TE lo diffonde e il CSPF degli LSP ricalcola davvero; la riparazione ripristina il valore di base |
| Azione `set_sdp_transport` | con la configurazione di base (SDP già su LSP) il driver scrive solo le **deviazioni**: `secondary` spegne il `primary` dell'LSP sui due PE; `sr-isis` riporta l'SDP su sr-isis in UNA richiesta atomica (`sr-isis true` + `lsp` tolto); il rollback le annulla. **Non provata sui router veri**: i test usano l'esecutore finto |
| Picco di traffico SCADA (`congestion`) | `iperf3` UDP SCADA → RTU1 attraverso la VPRN, in scala 1:100 (960 Mbps simulati ≈ 9,6 Mbps, tetto 30); il rate-limit dell'agente riavvia il flusso a un tasso minore |
| Azione dell'agente `set_isis_metric` | gNMI `set` della metrica IS-IS livello 2 (istanza 1) sulle due interfacce; il rollback la cancella (torna al default) |

**Sicurezza.** Tutto è reversibile e tracciato in `.lab-state.json`: si toccano solo porte, metriche e interfacce cambiate dal driver (una porta già spenta dall'operatore resta com'è). Reset, «Ripara», uscita del server (`SIGINT`/`SIGTERM`, con ripristino prima di uscire) annullano le modifiche; all'avvio il server annulla i residui di un'esecuzione interrotta. Dopo un crash: `node bin/restore-lab.js` (oppure `--force` per riportare a default tutte le porte e metriche della config). Non si esegue mai `docker stop` né `admin save`. La capacità reale del percorso è di pochi Mbps (a 20 Mbps il ricevitore perde il 42%): per questo il traffico è scalato.
`CLAB_EXEC=0 node server.js` = prova a secco (nessun comando eseguito); il sudo senza password serve per `nsenter`/`tc`. L'intestazione mostra lo stato (`ATTIVO · 2 porte spente`, `PROVA A SECCO`, errori) e la scheda «Lab reale» del registro elenca ogni comando. Verificato dal vivo su L8 (dc1–dc2, collegamento di backup): porte `oper down`, adiacenze IS-IS 2→1, netem 2→8%, metrica 500 sui router, `iperf3` attivo, ripristino completo anche con `SIGTERM`. I test usano un esecutore finto e non toccano il lab.

### Mac (OrbStack / Docker Desktop)
Sul Mac gli IP dei router (`192.168.30.x`) non sono raggiungibili dall'host e Docker gira in una macchina virtuale (niente PID, niente `nsenter`). Il driver reale se ne accorge da solo (`lib/netaccess.js`): all'avvio prova una lettura gNMI dall'host e, se fallisce, passa alla **modalità docker**, scritta nel registro del lab reale («accesso ai router») e in `status().access`:
- **gnmic** → `docker exec gnmic /app/gnmic …` (il container sta sulla rete di management; il `gnmic` dell'host non serve);
- **ricalcolo LSP** → `ssh` dentro il container `RTU1`, con la password data da `SSH_ASKPASS` (niente `sshpass`);
- **netem** (latenza, jitter, perdita) → `docker exec <router> tc qdisc …` (i container SR-SIM sono privilegiati e hanno `tc`), niente `sudo nsenter`.

Si forza con `NET_ACCESS=docker` (o `host`, o `lab.networkAccess.mode` in `config.json`); `NET_CONTAINER` e `NET_SSH_CONTAINER` cambiano i container usati. Vale anche per `bin/lab-config.js`. Provato su Linux forzando la modalità docker (lettura gNMI, ssh con askpass, `tc qdisc show` nel router); non provato su un Mac vero. `.env`: `NET_ACCESS=docker`.

## Ripristino dopo la riparazione
Un change dell'agente serve finché dura il guasto che lo ha motivato (SDP sullo standby con il primario dell'LSP in `admin-state disable`, metrica IS-IS, limite di banda). Quando il guasto è **riparato** (chip «Ripara», `clear`, Reset non conta) e resta tale per `agent.revertAfterTicks` secondi (3), l'agente apre un incidente **«Ripristino: annullo CHG-xxx dopo la riparazione»** e fa il rollback del change: passa da digital twin e guardrail come ogni azione, con «Auto» procede, con «Proponi» attende l'approvazione, con «Osserva» non c'è nulla da annullare. Sul lab reale il driver riaccende il percorso primario (`admin-state enable`) su entrambi i PE. Vale per degrado ottico, latenza (standby statico), limite di banda del picco SCADA; con latenza e jitter risolti dalla rete (nessun change dell'agente) non c'è nulla da annullare. Se il guasto è ancora presente il ripristino non parte, anche se il change ha già abbassato il sintomo sotto soglia.

## Percorso degli LSP: reale o simulato
Con il lab reale (`CLAB_EXEC=1`) il driver **legge ogni 5 s gli hop effettivi** dei due LSP dai router (gNMI: `lsp[...]/oper-state`, `active-path` e `actual-route-hop-list`, collegata dall'indice `ar-hop-list-index`) e il simulatore li adotta: percorso, latenza e SLA mostrati dalla dashboard sono quelli del lab, non un'ipotesi. Un cambio di percorso compare solo se il router lo fa davvero (causa «il router ha cambiato il percorso dell'LSP»). Se il CSPF a ritardo minimo sceglierebbe un altro percorso ma il router non ha ricalcolato, la barra LSP lo dice («il router NON ha ricalcolato»: manca un innesco, fase `trigger`). Se un LSP è down sul router, l'SDP e il servizio risultano giù. Etichette: «percorso LETTO DAL ROUTER» oppure «percorso SIMULATO» (prova a secco, o router non letti). Senza innesco configurato il simulatore, in modalità reale, **non** inventa più il ricalcolo dopo `reoptS`.

## Stato verificato sul lab (6 novembre 2026)
- Fasi `p2p`, `foundation` (con `mpls`/`rsvp` sui link), `lsp`, `sdp` e `trigger` applicate: `node bin/lab-config.js check` dice «allineato». LSP `to-ACCESS1-3` / `TO-ACCESS1-1`, standby e SDP 100 `up`.
- `tools perform router "Base" mpls sr-te-cspf path-computation-method local-cspf to 100.10.0.3 metric-type delay skip-interface "TO-ACCESS1-2"` restituisce l'alternativa via SR1-ACC1 e SR1-ACC2 (1300 µs): prima delle interfacce `mpls`/`rsvp` sui link rispondeva «no CSPF path».
- Il driver esegue il `resignal` degli LSP dopo ogni variazione di ritardo: il comando è accettato dai router e fa partire il CSPF. **Il ciclo completo dopo l'abilitazione di `mpls`/`rsvp` (guasto su L3 → `resignal` → LSP che passa da SR1-ACC1/SR1-ACC2 → ritorno su L3 alla riparazione) va ancora verificato dal vivo**: l'ultima prova, fatta prima, mostrava il percorso invariato proprio perché l'alternativa non era calcolabile.
- Sul lab l'iniezione del ritardo (netem + ritardo statico) e il ripristino sono verificati, anche con +3 s su L3.

## Se i guasti non compaiono sui router
- **Sessione MD-CLI esclusiva aperta** (`configure exclusive`, o una sessione rimasta aperta): `MGMT_CORE #2052 Exclusive datastore access unavailable`. Finché c'è, gNMI non può scrivere su quel router e il guasto resta solo nel simulatore. Il driver lo riconosce, lo scrive nel log e nella scheda «Lab reale» («IN ATTESA · sessione MD-CLI esclusiva su …») e **riprova da solo** ogni ~8 s (fino a 40 volte) appena la sessione si chiude: chiudila con `discard` e `quit-config`. Per vedere chi la tiene: `show system management-interface configuration-sessions`.
- Il ripristino fallito (stesso errore) non viene dimenticato: resta in coda e si completa al tentativo successivo.
- Verifica diretta: `show router ... interface` non mostra il ritardo; si legge con gNMI `/state/router[router-name=Base]/interface[interface-name=TO-ACCESS1-2]/if-attribute/delay/operational` (µs) e con `sudo nsenter -t <pid> -n tc qdisc show dev e1-1-c1-1` per il netem.

## Cautele
- È una **dimostrazione illustrativa**: il simulatore non è SR OS e i numeri (latenze, 35 ms di TI-LFA) sono ipotesi di modello.
- Il progetto riprende l'architettura della dashboard Smart Grid interna (Node.js nativo, `config.json`, SVG) ma è scritto da zero: non contiene codice interno. Prima di condividerlo all'esterno verifica comunque classificazione, nomi dei clienti e l'uso del marchio Nokia.
- Il white paper è sponsorizzato da Nokia.

## Flex-Algo, LSP e SDP 100: configurazione del lab

Cosa si vuole ottenere: la teleprotezione (servizio 100) è sensibile a **delay e jitter**; per questo c'è un **Flex-Algo 128** a ritardo minimo su tutta la rete, l'**SDP 100 usa un LSP SR-TE** tra ACCESS1-1 e ACCESS1-3 (e viceversa) e l'LSP **cambia percorso da solo** quando il ritardo (o il jitter) di un link dell'anello sale. Il simulatore modella tutto questo (`config.json`: `flexalgo`, `lsps`, SLA di jitter di S-TP); i router si configurano con `bin/lab-config.js`, che genera la configurazione da `config.json`.

```
node bin/lab-config.js plan [--only ROUTER]      # cosa verrebbe configurato (gNMI), senza toccare nulla
node bin/lab-config.js mdcli --only ACCESS1-1    # lo stesso come comandi MD-CLI da incollare (poi «commit»)
node bin/lab-config.js check                     # confronto con il lab vivo, SOLA LETTURA
node bin/lab-config.js apply --phase foundation --yes   # poi --phase lsp, poi --phase sdp (solo con --yes)
node bin/lab-config.js rollback --phase sdp --yes       # annulla (l'SDP torna su sr-isis); idem lsp, foundation
```

| Fase | Dove | Cosa |
|---|---|---|
| `p2p` | tutti e 7 i router, **per primi** | `interface-type point-to-point` su ogni interfaccia IS-IS di link. Le interfacce Ethernet nascono `broadcast` (pseudonodi/DIS): nel database TE il ritardo c'è solo sul tratto router→pseudonodo, il CSPF a ritardo non somma un percorso valido (`oper-metric 16777215`) e con un limite di ritardo l'LSP cade (`delayMetricLimitExceeded`). **Le due estremità di un link devono avere lo stesso tipo**: applicare a tutti i router di seguito (le adiacenze IS-IS si riformano in pochi secondi) |
| `foundation` | tutti e 7 i router | **interfacce di link abilitate sia in `mpls` sia in `rsvp`**: sul lab c'erano solo sull'anello d'accesso e il CSPF degli LSP SR-TE usa solo link abilitati in entrambi i contesti, quindi l'alternativa via SR1-ACC1/SR1-ACC2 (e lo standby) non era calcolabile (`tools perform router "Base" mpls sr-te-cspf path-computation-method local-cspf to 100.10.0.3 metric-type delay skip-interface TO-ACCESS1-2` → «no CSPF path»); IS-IS TE con `advertise-delay true` (senza, il CSPF a ritardo scarta i link e l'LSP resta down con `no-cspf-route-to-destination`); admin-group `high-jitter`; definizione `Flex-Algo-128` (metrica `delay`, esclude `high-jitter`); partecipazione e annuncio IS-IS; **SID Flex-Algo** di nodo (21001…21013); **ritardo statico** (µs) di ogni interfaccia di link, dai ritardi di `config.json` |
| `lsp` | ACCESS1-1, ACCESS1-3 | LSP SR-TE con percorso **primario dinamico** (path `delay-dynamic` senza hop, `metric-type delay`, CSPF sul ritardo) e **standby statico** (via SR1-ACC1 su ACCESS1-1, via SR1-ACC2 su ACCESS1-3, da creare); il vecchio primario con hop `loose` via ACCESS1-2 si toglie |
| `trigger` | ACCESS1-1, ACCESS1-3 | **dopo** p2p, foundation, lsp, sdp: `delay-metric-limit 5000` sul primario e `sr-te-resignal resignal-on-igp-event`, gli innesco del ricalcolo dell'LSP quando il ritardo sale |
| `sdp` | ACCESS1-1, ACCESS1-3 | SDP 100 legato all'LSP: `sr-isis false` + `lsp` in **una sola richiesta** (su SR OS non possono coesistere: SVCMGR #7720). Parte solo se l'LSP è `oper-state up` con un percorso valido |

Stato del lab quando ho scritto questo piano (`check`): Flex-Algo 128 con metrica `delay` presente solo sui router di accesso (mancano core e aggregazione, né SID Flex-Algo né ritardi statici), LSP ancora con il vecchio primario via ACCESS1-2, nessun backup su ACCESS1-3, SDP 100 su `sr-isis`. **Ordine obbligatorio:** `p2p` → `foundation` → `lsp` → `sdp` → `trigger`; `apply --phase lsp|sdp` si rifiuta di partire se i ritardi statici e la partecipazione Flex-Algo non sono su tutti i router (senza ritardi l'LSP a ritardo minimo non ha percorso, `no-cspf-route-to-destination`, e l'SDP va giù). **Nulla è stato applicato ai router da me**: `apply` richiede `--yes` e va eseguito fase per fase (prova prima con `--only ACCESS1-1`). La configurazione non viene salvata su disco (mai `admin save`).

Limiti da conoscere:
- Nel modello YANG di SR OS 25.10 **non esiste una foglia che leghi un LSP a un Flex-Algo**. L'LSP usa il Flex-Algo in modo indiretto: stesso criterio (ritardo), stesso ritardo statico/dinamico diffuso da IS-IS TE, SID Flex-Algo di nodo disponibili per i percorsi. Il calcolo del percorso è il CSPF dell'LSP con `metric-type delay`; verifica sul router con `show router mpls sr-te-lsp` che il percorso segua il ritardo.
- **Verificato sul lab (+3 s su L3 dalla dashboard): l'LSP non si ricalcola, nemmeno con `delay-metric-limit` e `resignal-on-igp-event`** (`cspf-queries` fermo, nessun cambio di percorso). L'unico innesco che funziona è il comando operativo `tools perform router "Base" mpls resignal sr-te-lsp "<lsp>" path "<path>"`, raggiungibile solo da MD-CLI/SSH (non da gNMI): il driver lo esegue su entrambi i PE ~4 s dopo ogni variazione di ritardo/jitter e alla riparazione (`lab.resignalOnDelayChange`, richiede `sshpass`). Lo standby `to-ACCESS1-3-backup` era sempre giù per l'hop `strict` verso SR1-ACC1: con `hopType: loose` il CSPF trova la strada. Prima di questa verifica ipotizzavo che bastassero gli innesco configurati:
- **Sul router l'LSP non si ricalcola da solo quando cambia il ritardo.** Il driver aggiorna il ritardo statico e il router lo vede (`delay operational`), ma un LSP SR-TE si riottimizza solo su innesco: timer (minimo 30 min), `sr-te-resignal resignal-on-igp-event` o un **limite di ritardo** sul percorso (`delay-metric-limit`, 5 ms = ben sotto lo SLA di 8 ms). La fase `trigger` li configura (solo dopo `p2p`); l'effetto di `delay-metric-limit` va verificato sul lab (nel simulatore il ricalcolo dopo `reoptS` è un'ipotesi).
- Il jitter non è una metrica Flex-Algo: si esclude un link con un admin-group (`exclude` nella definizione). Sul lab reale l'admin-group lo mette il driver quando inietti il guasto (in produzione lo farebbe una soglia di misura TWAMP-light); il ritardo statico imita la misura.
- Il ritardo di riconvergenza (`flexalgo.reoptS` = 4 s) e l'isteresi (`hysteresisMs` = 0,05 ms, da tenere ben sotto la differenza di 0,1 ms tra anello e deviazione) sono parametri del simulatore, non misure del router.
- La sintassi gNMI delle fasi è verificata solo sull'esistenza dei percorsi (letti sul router), non applicata: la prima esecuzione reale va fatta con attenzione, router per router.
 IS-IS TE con `advertise-delay true` (senza, il CSPF a ritardo scarta i link e l'LSP resta down con `no-cspf-route-to-destination`); admin-group `high-jitter`; definizione `Flex-Algo-128` (metrica `delay`, esclude `high-jitter`); partecipazione e annuncio IS-IS; **SID Flex-Algo** di nodo (21001…21013); **ritardo statico** (µs) di ogni interfaccia di link, dai ritardi di `config.json` |
| `lsp` | ACCESS1-1, ACCESS1-3 | LSP SR-TE con percorso **primario dinamico** (path `delay-dynamic` senza hop, `metric-type delay`, CSPF sul ritardo) e **standby statico** (via SR1-ACC1 su ACCESS1-1, via SR1-ACC2 su ACCESS1-3, da creare); il vecchio primario con hop `loose` via ACCESS1-2 si toglie |
| `trigger` | ACCESS1-1, ACCESS1-3 | **dopo** p2p, foundation, lsp, sdp: `delay-metric-limit 5000` sul primario e `sr-te-resignal resignal-on-igp-event`, gli innesco del ricalcolo dell'LSP quando il ritardo sale |
| `sdp` | ACCESS1-1, ACCESS1-3 | SDP 100 legato all'LSP: `sr-isis false` + `lsp` in **una sola richiesta** (su SR OS non possono coesistere: SVCMGR #7720). Parte solo se l'LSP è `oper-state up` con un percorso valido |

Stato del lab quando ho scritto questo piano (`check`): Flex-Algo 128 con metrica `delay` presente solo sui router di accesso (mancano core e aggregazione, né SID Flex-Algo né ritardi statici), LSP ancora con il vecchio primario via ACCESS1-2, nessun backup su ACCESS1-3, SDP 100 su `sr-isis`. **Ordine obbligatorio:** `p2p` → `foundation` → `lsp` → `sdp` → `trigger`; `apply --phase lsp|sdp` si rifiuta di partire se i ritardi statici e la partecipazione Flex-Algo non sono su tutti i router (senza ritardi l'LSP a ritardo minimo non ha percorso, `no-cspf-route-to-destination`, e l'SDP va giù). **Nulla è stato applicato ai router da me**: `apply` richiede `--yes` e va eseguito fase per fase (prova prima con `--only ACCESS1-1`). La configurazione non viene salvata su disco (mai `admin save`).

Limiti da conoscere:
- Nel modello YANG di SR OS 25.10 **non esiste una foglia che leghi un LSP a un Flex-Algo**. L'LSP usa il Flex-Algo in modo indiretto: stesso criterio (ritardo), stesso ritardo statico/dinamico diffuso da IS-IS TE, SID Flex-Algo di nodo disponibili per i percorsi. Il calcolo del percorso è il CSPF dell'LSP con `metric-type delay`; verifica sul router con `show router mpls sr-te-lsp` che il percorso segua il ritardo.
- **Verificato sul lab (+3 s su L3 dalla dashboard): l'LSP non si ricalcola, nemmeno con `delay-metric-limit` e `resignal-on-igp-event`** (`cspf-queries` fermo, nessun cambio di percorso). L'unico innesco che funziona è il comando operativo `tools perform router "Base" mpls resignal sr-te-lsp "<lsp>" path "<path>"`, raggiungibile solo da MD-CLI/SSH (non da gNMI): il driver lo esegue su entrambi i PE ~4 s dopo ogni variazione di ritardo/jitter e alla riparazione (`lab.resignalOnDelayChange`, richiede `sshpass`). Lo standby `to-ACCESS1-3-backup` era sempre giù per l'hop `strict` verso SR1-ACC1: con `hopType: loose` il CSPF trova la strada. Prima di questa verifica ipotizzavo che bastassero gli innesco configurati:
- **Sul router l'LSP non si ricalcola da solo quando cambia il ritardo.** Il driver aggiorna il ritardo statico e il router lo vede (`delay operational`), ma un LSP SR-TE si riottimizza solo su innesco: timer (minimo 30 min), `sr-te-resignal resignal-on-igp-event` o un **limite di ritardo** sul percorso (`delay-metric-limit`, 5 ms = ben sotto lo SLA di 8 ms). La fase `trigger` li configura (solo dopo `p2p`); l'effetto di `delay-metric-limit` va verificato sul lab (nel simulatore il ricalcolo dopo `reoptS` è un'ipotesi).
- Il jitter non è una metrica Flex-Algo: si esclude un link con un admin-group (`exclude` nella definizione). Sul lab reale l'admin-group lo mette il driver quando inietti il guasto (in produzione lo farebbe una soglia di misura TWAMP-light); il ritardo statico imita la misura.
- Il ritardo di riconvergenza (`flexalgo.reoptS` = 4 s) e l'isteresi (`hysteresisMs` = 0,05 ms, da tenere ben sotto la differenza di 0,1 ms tra anello e deviazione) sono parametri del simulatore, non misure del router.
- La sintassi gNMI delle fasi è verificata solo sull'esistenza dei percorsi (letti sul router), non applicata: la prima esecuzione reale va fatta con attenzione, router per router.

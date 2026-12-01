# Fase 0 — Discovery e piano (PCE per Smart-Grid-DEMO)

_1 dicembre 2026. Nessuna modifica a router, topologia, backend o frontend: solo letture (file, gNMI, `tree` MD-CLI in sola lettura) e questo documento._

**Esito in breve**

- Il lab è più semplice del previsto sul fronte ambiente (Linux x86_64, non macOS) e ha già tutto il necessario per un PCE: IS-IS TE con `advertise-delay`, SR-MPLS con TI-LFA, Flex-Algo 128 e due SR-TE LSP.
- **SR OS 25.10 espone tutto quello che serve** (`pcep pcc`, `mpls pce-report`, `mpls pce-init-lsp`, `pce-control`/`pce-report` per LSP, `bgp family bgp-ls`, `isis database-export`): verificato sul router, vedi §3.
- **Pola non dichiara Nokia tra gli interop** (solo IOS-XR, Junos, FRR): la Fase 1 resta un vero go/no-go.
- **Pola non ha vincoli di disgiunzione, simmetria, affinità o banda** nel formato delle policy: gli scenari 2 e 3 della Fase 4 richiedono il calcolo nel `pce-bridge` (SID list esplicite). Era previsto dal brief, ma qui è certo.
- Tre cose da decidere prima di partire: come collegare Pola (in-band richiede un **redeploy** del lab), il destino delle due LSP gestite dall'Agentic IP Lab, e il commit del lavoro già presente sul branch `main`. Vedi §6 e §7.

---

## 1. Ambiente

| Voce | Valore |
|---|---|
| Host | Linux (Ubuntu), `x86_64`, 56 CPU, 377 GB RAM, 3,8 TB liberi |
| Docker / containerlab | 29.9.2 (amd64) / 0.83.0 |
| Immagine router | `localhost/nokia/srsim:25.10.R1` (SR-SIM, solo x86_64) |
| Licenza SR-SIM | **valida fino al 10 febbraio 2027** (71 giorni, rilasciata il 13/11/2026). Il README dice «scade il 12 novembre 2026»: è superato |
| Internet dall'host | raggiungibile (GitHub, ghcr.io); i container no (proxy solo per `apk`) |
| Repository | git, branch `main`, remoto `origin/main`. Non c'è `feature/pce` |
| Modifiche non committate | `README.md`, `start-all.sh`, `Traffic-Gen-V1/` (lavoro precedente, estraneo al PCE) |

Differenze rispetto al brief: l'ambiente di sviluppo è **Linux**, non macOS/OrbStack; il file di topologia è `SMART-GRID-DEMO/network.yaml` (non `.clab.yml`); le startup-config sono in `SMART-GRID-DEMO/saved-configs/*.cfg`. Esiste un `.devcontainer/devcontainer.json` (immagine `devcontainer-dind-slim:0.68.0`, 4 CPU, 16 GB) per Codespaces.

Nota: SR-SIM è solo x86_64. Su Apple Silicon gira in emulazione, quindi la portabilità multi-arch riguarda i **componenti nuovi** (Pola, GoBGP, `pce-bridge`), non i router.

## 2. Inventario del repository

```
SMART-GRID-LAB/
├── SMART-GRID-DEMO/            network.yaml, start-lab.sh, saved-configs/, gnmic.yaml, scada-simulator/, scripts/tpt-daemon.py
├── SmartGrid-Nokia-Dashboard/  backend ping-service.js (1863 righe, zero dipendenze), net-exec.js, config.json, 9 pagine HTML
├── agentic-ip-lab/             Node.js, porta 3100, config.json proprio, guasti reali sul lab
├── start-all.sh                avvia dashboard + Agentic IP Lab
└── .devcontainer/              Codespaces
```

- **Le startup-config salvate coincidono con quelle in esecuzione** (confronto senza commenti: 0 differenze su tutti e 7 i router). `network.yaml` le usa con `startup-config: saved-configs/<nodo>.cfg`.
- I router hanno `gnmi auto-config-save true`: una modifica via gNMI finisce da sola in `clab-Smart-Grid/<nodo>/A/config/cf3/config.cfg` (cartella non versionata). Per versionarla va ricopiata a mano in `saved-configs/`, come dice `saved-configs/README.md`.
- `.gitmodules` dichiara `SmartGrid-Nokia-Dashboard` come submodule, ma i file sono tracciati direttamente nel repository: la voce è residua. Non tocca il PCE, ma conviene saperlo prima del branch.

### Backend (`SmartGrid-Nokia-Dashboard/ping-service.js`)
- `http` nativo, **un solo `if/else if` di rotte** in `createServer` (righe ~1226-1818), niente framework. File statici serviti dallo stesso server.
- **SSE già presente**: `GET /api/events` (riga ~1719) con eventi `telemetry`. Il pattern da copiare per `/api/pce/events`.
- gNMI via `gnmic` (host o `docker exec gnmic` secondo `net-exec.js`), semaforo per limitare le richieste, cache e sottoscrizioni push.
- Rotte esistenti rilevanti: `/api/config`, `/api/mpls/srte-lsp` (percorso reale delle due LSP), `/api/mpls/link-health`, `/api/telemetry/*`, `/api/sim/port-state` (spegne porte).

### Frontend
Nove pagine HTML statiche: `smart-grid.html` (principale), `telemetry.html`, `network-topology.html`, `tpt-simulator.html`, `turbine.html`, `diagrams.html`, `sinottico.html`, `index.html`, `icon-styles-preview.html`. **Non c'è una navigazione condivisa**: ogni pagina rimanda alle altre con link propri (per esempio `smart-grid.html` → `telemetry.html`, `tpt-simulator.html`, `turbine.html`). La voce «aggiungi il link alla nuova vista nella navigazione» significa quindi decidere dove metterlo (proposta in §5, Fase 3).

### Configurazione: ci sono tre fonti, non una
| File | Cosa contiene | Chi lo legge |
|---|---|---|
| `SmartGrid-Nokia-Dashboard/config.json` | nodi MPLS, IP, porte, credenziali gNMI, RTU, servizi | backend (`/api/config`), frontend |
| `agentic-ip-lab/config.json` | nodi, link, SID, ritardi, LSP, Flex-Algo, scenari | Agentic IP Lab |
| `SMART-GRID-DEMO/network.yaml` | topologia containerlab | containerlab; l'Agentic Lab lo confronta (`bin/check-lab.js`) |

Proposta: la sezione `pce` va nel `config.json` **della dashboard** (è quello che il brief chiama fonte di verità e che il frontend già carica), e `pce-bridge` lo legge montato in sola lettura.

## 3. Router, SR e link

| Router | Ruolo | Mgmt | System IP | Node-SID | SID Flex-Algo 128 |
|---|---|---|---|---|---|
| dc1 | core | 192.168.30.2 | 10.0.0.1 | 20001 | 21001 |
| dc2 | core | 192.168.30.3 | 10.0.0.2 | 20002 | 21002 |
| SR1-ACC1 | aggregazione | 192.168.30.4 | 100.0.0.1 | 20003 | 21003 |
| SR1-ACC2 | aggregazione | 192.168.30.5 | 100.0.0.2 | **assente** | 21004 |
| ACCESS1-1 | accesso | 192.168.30.11 | 100.10.0.1 | 20010 | 21010 |
| ACCESS1-2 | accesso | 192.168.30.12 | 100.10.0.2 | 20011 | 21011 |
| ACCESS1-3 | accesso | 192.168.30.13 | 100.10.0.3 | 20013 | 21013 |

- **IGP:** IS-IS istanza **1** (la 0 è vuota), livello 2, tutti i link `point-to-point`, metrica 10, `traffic-engineering true`, `advertise-delay true`, `application-link-attributes legacy`.
- **SR:** SRGB globale di default (20000–40000, verificato su dc1), `prefix-sid-range global`, **TI-LFA** (`max-sr-frr-labels 3`) su tutti i nodi. Admin-group `high-jitter` (valore 1). Flex-Algo 128, metrica `delay`, esclude `high-jitter`.
- **Ritardo dei link:** `if-attribute delay static` in microsecondi sulle interfacce (valori in tabella sotto), aggiornato dall'Agentic IP Lab durante i suoi scenari.
- **BGP:** AS 65000, solo iBGP VPN-IPv4 tra ACCESS1-1 e i due dc. Nessun route reflector, **nessuna famiglia BGP-LS**.
- **Servizi:** VPLS 100 (teleprotezione, SDP 100 legato all'LSP SR-TE) e VPRN 200 (SCADA).
- **LSP SR-TE già presenti** (solo su ACCESS1-1 e ACCESS1-3): `to-ACCESS1-3` e `TO-ACCESS1-1`, `type p2p-sr-te`, **`path-computation-method local-cspf`**, `metric-type delay`, primario `delay-dynamic` (limite 5000 µs), standby statico `…-backup` via SR1-ACC1 / SR1-ACC2, `sr-te-resignal resignal-on-igp-event true`.

| Link | Estremi (porta) | Interfacce | Delay |
|---|---|---|---|
| L1 | dc1 `1/1/c1/1` ↔ SR1-ACC1 `1/1/c1/1` | To-SR1-ACC1 / TO-DC1 | 0,3 ms |
| L2 | dc2 `1/1/c1/1` ↔ SR1-ACC2 `1/1/c1/1` | TO-SR1-ACC2 / TO-DC1 | 0,3 ms |
| L3 | ACCESS1-1 `c1/1` ↔ ACCESS1-2 `c1/1` | TO-ACCESS1-2 / TO-ACCESS1-1 | 0,6 ms |
| L4 | ACCESS1-2 `c2/1` ↔ ACCESS1-3 `c1/1` | TO-ACCESS1-3 / TO-ACCESS1-2 | 0,6 ms |
| L5 | SR1-ACC1 `c2/1` ↔ ACCESS1-1 `c2/1` | TO-ACCESS-1-1 / TO-SR1-ACC1 | 0,5 ms |
| L6 | SR1-ACC2 `c2/1` ↔ ACCESS1-3 `c2/1` | TO-ACCESS1-3 / TO-SR1-ACC2 | 0,5 ms |
| L7 | SR1-ACC1 `c3/1` ↔ SR1-ACC2 `c3/1` | TO-SR1-ACC2 / TO-SR1-ACC1 | 0,3 ms |
| L8 | dc1 `c2/1` ↔ dc2 `c2/1` | TO-DC2 / TO-DC1 | 0,2 ms |

Subnet dei link: vedi `README.md` §3 (192.168.10/20/50/60/70/80.0/29, 192.168.10.24/29, 172.10.0.0/29). **Libere per il PCE** (da confermare): 192.168.90.0/24 e 10.255.0.0/24.

### Rete di management
`smart_grid_lab_mgmt` 192.168.30.0/24, IP **fissi** (`mgmt-ipv4`), `external-access: true`. I router usano l'istanza `management` (vuota) separata da `Base`. Da Linux gli IP 192.168.30.x sono raggiungibili dall'host; su macOS il backend passa da `docker exec gnmic` (`net-exec.js`).

### Cosa ho verificato su SR OS 25.10.R1 (dc1, sola lettura)
Interrogando il router con gNMI e con `tree flat detail` in `edit-config read-only`:

| Funzione | Percorso MD-CLI | Esito |
|---|---|---|
| PCC | `configure router "Base" pcep pcc` con `admin-state`, `local-address`, `peer <ip>` (`admin-state`, `preference`, `authentication-keychain`, `tls-client-profile`), `keepalive`, `dead-timer`, `redelegation-timer`, `state-timer`, `max-srte-pce-init-lsps`, `report-path-constraints`, `pce-associations (policy / diversity)` | **esiste** |
| PCE-initiated SR-TE | `configure router "Base" mpls pce-init-lsp sr-te` | **esiste** |
| Report allo stato PCE | `configure router "Base" mpls pce-report sr-te` | **esiste** |
| Controllo per LSP | `mpls lsp "x" pce-control`, `pce-report`, `path-computation-method` | **esistono** |
| BGP-LS | `configure router "Base" bgp family bgp-ls` e per gruppo; `isis 1 database-export bgp-ls-identifier` | **esistono** |
| `pcep pcc pce`, `bgp link-state`, `mpls pce-initiated-lsp` | — | **non esistono** (nomi sbagliati, evitati) |

**Non ancora verificato** (lo faremo in Fase 1/2, sul router, prima di scrivere la config): i valori ammessi dei leaf (`path-computation-method pce`, `pce-control`), la sintassi completa di `isis 1 database-export`, il nome del gruppo BGP per BGP-LS, e i comandi `show router pcep …` / `show router mpls sr-te-lsp` per la verifica. Nessun comando verrà scritto a memoria.

## 4. Pola e GoBGP: cosa sappiamo

- Pola (MIT) ha immagini `ghcr.io/nttcom/pola:latest` e `:latest-debug` **multi-arch (amd64 e arm64)**: non serve compilare. Parametri di `polad.yaml`: indirizzo e porta PCEP (4189), gRPC, TED via GoBGP con `asn`, timer PCEP.
- **GoBGP non ha un'immagine multi-arch pronta** (`osrg/gobgp` risulta single-arch, `ghcr.io/osrg/gobgp` negata). Pola stessa, nei suoi esempi, usa binari compilati in locale. Piano: un `Dockerfile` multi-stage (Go → immagine minima) compilato con `docker buildx`.
- **Formato delle policy** (schema JSON di Pola): `headend`/`endpoint`, `color`, `candidatePath` con `explicit.segmentList` oppure `dynamic.metric ∈ {igp, te, delay, hopcount}` più `waypoints`, `preference`.
- **Non ci sono** vincoli di affinità, esclusione di link, banda, disgiunzione né simmetria. Quindi:
  - scenario 1 (bassa latenza): `metric: delay` → fattibile se SR OS esporta il ritardo in BGP-LS;
  - scenari 2 (disgiunti) e 3 (simmetria): **calcolo nel `pce-bridge`** e policy `explicit` con SID list.
- L'API è **gRPC**, di default su `127.0.0.1`: va configurato per essere raggiungibile dal sidecar.
- **Interop con Nokia non dichiarata**. La libreria è usata con IOS-XR, Junos e FRR.

## 5. Piano per le fasi 1-4

### Fase 1 — Smoke test PCEP
1. Branch `feature/pce`, copia delle 7 `saved-configs/*.cfg` in `saved-configs/orig-pre-pce/` (oltre a git, come richiesto).
2. Aggiunta di `pola` (e dell'infrastruttura di collegamento, vedi decisione 1) a `network.yaml` dietro un profilo/flag opzionale.
3. PCC su **3 router** (proposta: dc1, SR1-ACC1, ACCESS1-1: una catena che attraversa core, aggregazione e accesso) con `pcep pcc`, `mpls pce-report sr-te`, `mpls pce-init-lsp sr-te`.
4. Policy esplicita PCE-initiated con SID list statica (usando i node-SID 20001/20003/20010, **non** SR1-ACC2 che non ne ha), poi prova PCC-initiated con delega. Per non toccare le LSP di produzione, **le LSP di prova usano nomi nuovi**.
5. Verifica: sessione stabile 10 minuti, LSP oper-up con ping/traceroute MPLS, capture `tcpdump` in `docs/pce/captures/`.
6. Gate di interop: se fallisce, report e Piano B.

### Fase 2 — TED via BGP-LS e percorsi dinamici
GoBGP come BGP-LS speaker (sessione iBGP con 1-2 router, famiglia `bgp-ls`), `isis 1 database-export`, Pola con `ted.source: gobgp`. Poi policy dinamiche `igp`, `te`, `delay`, e estensione ai 7 PCC. **Da verificare:** che SR OS esporti in BGP-LS il ritardo unidirezionale (`if-attribute delay`) e la TE metric: senza, `metric: delay` non funziona.

### Fase 3 — `pce-bridge` e dashboard
- `pce-bridge` in **Go** (binario statico, stesso ecosistema di Pola, client gRPC generato dai `.proto` di Pola), container `FROM scratch`/distroless, build multi-arch con `buildx`.
- Rotte del brief, con proxy dal backend Node (modulo `http` nativo, nessuna dipendenza) e SSE `GET /api/pce/events` sul modello di `/api/events`.
- Vista **`pce.html`** nello stile delle altre (stesso CSS di `smart-grid.css`), con mappa SVG, tabella policy, form, log eventi. Il link va in `smart-grid.html` accanto a «TELEMETRY DETAIL» (nessuna navigazione condivisa da cui partire).
- Se `pce.enabled` è `false` in `config.json`, il backend risponde `503 {pce:"disabled"}` e la pagina mostra «PCE non attivo».

### Fase 4 — Scenari
1. **Bassa latenza:** `metric: delay` + `containerlab tools netem` sul link attivo. Dipende dal punto aperto di Fase 2. Se SR-SIM non supporta il ritardo dinamico (TWAMP-light), uso `if-attribute delay static` come fa già l'Agentic IP Lab.
2. **Disgiunti 1+1:** calcolo nel bridge (due percorsi link-disjoint o node-disjoint sul TED), policy esplicite.
3. **Simmetria:** percorso inverso calcolato nel bridge, due policy esplicite; confronto con IGP.
4. **Guasto e riottimizzazione:** TI-LFA subito, poi PCE; timeline a due fasi. Il guasto va fatto con `admin-state disable` via gNMI (come la dashboard) o `ip link set … down` nel netns: sono equivalenti per il PCE.
   Script in `scenarios/` con reset; il traffico GOOSE deve restare attivo.

### Fase 5 — Documentazione e portabilità
`docs/pce/README.md`, target `make pce-up|pce-down|scenario-*`, prova su Codespaces (x86_64; `devcontainer.json` ha già 16 GB), sezione studenti.

## 6. Rischi e interazioni da conoscere

1. **Agentic IP Lab sulle stesse LSP.** Governa `to-ACCESS1-3` e `TO-ACCESS1-1`: le ricalcola (`resignal`), ne cambia metrica e standby, e `bin/lab-config.js check` e `check-lab.js` confrontano la configurazione con il suo modello. Se il PCE delegasse quelle LSP, i due controllori si contrasterebbero. Proposta: **il PCE gestisce solo LSP nuove** (nomi e colori propri) e non delega mai `to-ACCESS1-3` / `TO-ACCESS1-1`. Da verificare che `lab-config check` non segnali come anomalia la nuova configurazione `pcep`.
2. **Scenari in conflitto.** I guasti dell'Agentic IP Lab (porte spente, `tc netem`) e quelli degli scenari PCE agiscono sugli stessi link: da non eseguire insieme. Lo scrivo nel README.
3. **Banda del lab.** SR-SIM inoltra ~1000 pkt/s per porta d'ingresso (~12 Mbit/s): il traffico degli scenari resta piccolo. Il generatore di carico RTU1↔RTU2 e `lab_traffic.py` non servono per il PCE.
4. **SR1-ACC2 senza node-SID.** Nessuna SID list può attraversarlo con il node-SID; si userebbero adjacency-SID. Aggiungere il node-SID (es. 20004) è una modifica di configurazione **che non farò senza il tuo consenso**: renderebbe il lab più regolare, ma cambia un router esistente.
5. **Redeploy.** Aggiungere link nuovi richiede `containerlab deploy` con nodi nuovi: i router non si aggiungono porte a caldo. Il redeploy riavvia i router (alcuni minuti) e interrompe GOOSE, telemetria e Agentic IP Lab. La licenza è valida, quindi si può fare. `clab destroy --cleanup` cancella `clab-Smart-Grid/`: **mi fermo e chiedo** prima, come da brief.
6. **Credenziali.** Restano in chiaro (lab). Pola non ha autenticazione sul gRPC: lo lego a una rete interna del lab e lo documento. Nessun peggioramento rispetto a oggi.
7. **Licenza** in scadenza il 10/02/2027: ricordarlo nel README del PCE.

## 7. Decisioni aperte (con la mia proposta)

| # | Decisione | Proposta | Perché |
|---|---|---|---|
| 1 | **Connettività PCEP** | **In-band**: nodo `pce-sw` (bridge Linux) con link verso `dc1:1/1/c4/1` e `dc2:1/1/c4/1` (porte libere, da configurare con `breakout c1-10g`), rete 192.168.90.0/24; Pola e GoBGP sul bridge. Pola raggiungibile dai 7 router via IS-IS | È come lo fa Pola nei suoi esempi e come si fa in produzione; dà ridondanza (due ingressi). L'out-of-band richiede che SR OS apra sessioni PCEP dall'istanza `management`, che non ho potuto verificare e che probabilmente non è supportato |
| 2 | **Modello di LSP** | Si decide dopo la Fase 1; provo entrambi | Dipende dall'interop |
| 3 | **Linguaggio del bridge** | **Go** | Binario statico multi-arch, client gRPC nativo, stesso ecosistema di Pola |
| 4 | **Router BGP-LS** | **dc1 e dc2** (core, ridondanza), GoBGP come peer iBGP | Sono già i nodi di collegamento con il PCE |
| 5 | **Flag nel `network.yaml`** | Nodi PCE in un file separato `network.pce.yaml` (clab supporta più file) o sezioni commentate attivate da `make pce-up` | Il lab deve partire anche senza PCE e senza toccare il file di base |

## 8. Cosa mi serve da te per partire

1. **Conferma del piano** (o le correzioni) e delle decisioni 1-5.
2. **Branch:** il working tree ha già modifiche non legate al PCE (`README.md`, `start-all.sh`, `Traffic-Gen-V1/`). Propongo di **committarle prima su `main`** (commit separato) e poi aprire `feature/pce`. Dimmi se preferisci un altro ordine.
3. **Redeploy:** autorizzi una finestra in cui il lab si riavvia (stima 10-15 minuti)? Serve per i link verso `pce-sw`. Non faccio `destroy --cleanup` senza un tuo via libera esplicito.
4. **SR1-ACC2:** vuoi che aggiunga il node-SID, o lo lasciamo com'è e lavoriamo intorno?
5. **Agentic IP Lab:** confermi che il PCE non debba toccare le due LSP della teleprotezione?

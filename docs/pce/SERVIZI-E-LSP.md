# Creazione di servizi L2 e LSP con il PCE

Questo documento descrive il processo completo con cui il laboratorio crea un **servizio L2 (EVPN o VPLS)** tra due siti di accesso e, quando il trasporto è il PCE, le **LSP SR-TE calcolate da Pola**. Lo segue dal punto di vista dell'**applicazione** (pagina, backend, PCE) e da quello dei **router** (configurazione, PCEP, BGP EVPN, tabella dei tunnel, piano dati).

- Pagina: `http://<host>:3000/services.html` · codice: [`SmartGrid-Nokia-Dashboard/services.js`](../../SmartGrid-Nokia-Dashboard/services.js) · registro: [`services/`](../../services/README.md)
- Contesto: [variante con PCE](README.md) · [legame VPLS–LSP, prove e problemi della VLAN 200](L2-VLAN200.md)

> Gli schemi sono in Mermaid: GitHub li mostra come diagrammi. In un editor senza supporto Mermaid si leggono come testo.

## Indice
1. [I componenti](#1-i-componenti)
2. [Il processo in breve](#2-il-processo-in-breve)
3. [Sequenza completa](#3-sequenza-completa)
4. [Lato router: che cosa viene configurato](#4-lato-router-che-cosa-viene-configurato)
5. [Come nasce una LSP del PCE (PCEP)](#5-come-nasce-una-lsp-del-pce-pcep)
6. [Come il servizio si lega alla LSP](#6-come-il-servizio-si-lega-alla-lsp)
7. [Piano dati: il pacchetto sul filo](#7-piano-dati-il-pacchetto-sul-filo)
8. [Verifica](#8-verifica)
9. [Dopo la creazione: guasti, cancellazione, riavvio](#9-dopo-la-creazione-guasti-cancellazione-riavvio)
10. [Le varianti: EVPN su SR-ISIS e VPLS classico](#10-le-varianti-evpn-su-sr-isis-e-vpls-classico)
11. [Comandi utili](#11-comandi-utili)
12. [Limiti e stato delle prove](#12-limiti-e-stato-delle-prove)

---

## 1. I componenti

```mermaid
flowchart LR
    subgraph APP["Applicazione"]
        UI["services.html<br/>(browser)"]
        BE["ping-service.js<br/>+ services.js<br/>(backend :3000)"]
        REG[("services/*.json<br/>registro")]
    end
    subgraph PCE["PCE"]
        BR["pce-bridge<br/>REST :8090"]
        POLA["Pola<br/>PCE stateful + TED"]
        GOBGP["GoBGP<br/>BGP-LS"]
    end
    subgraph NET["Rete Nokia SR OS"]
        A11["ACCESS1-1<br/>100.10.0.1"]
        A13["ACCESS1-3<br/>100.10.0.3"]
        DC1["dc1"]
    end
    subgraph HOST["Apparati"]
        RTU1["RTU1 eth1.vlan"]
        RTU2["RTU2 eth1.vlan"]
    end
    UI -- "HTTP /api/services" --> BE
    BE --- REG
    BE -- "SSH MD-CLI<br/>validate / commit" --> A11 & A13
    BE -- "HTTP" --> BR
    BR -- "gRPC" --> POLA
    POLA -- "PCEP" --> A11 & A13
    DC1 -- "BGP-LS (topologia)" --> GOBGP --> POLA
    BE -- "docker exec" --> RTU1 & RTU2
    RTU1 -- "802.1Q vlan" --> A11
    RTU2 -- "802.1Q vlan" --> A13
```

| Componente | Ruolo nel processo |
|---|---|
| `services.html` | modulo (tipo, VLAN, trasporto, siti, indirizzi), anteprima, log, mappa |
| `services.js` | legge i router, genera i comandi, li valida e applica, crea LSP e sotto-interfacce, verifica, salva nel registro |
| pce-bridge | API REST verso Pola; tiene un registro delle LSP per nome |
| Pola | calcola il percorso sul TED e lo installa sul router con PCEP; lo ricalcola quando la rete cambia |
| GoBGP + dc1 | portano a Pola la topologia IS-IS (BGP-LS): nodi, link, SID, metriche, ritardo |
| ACCESS1-1 / ACCESS1-3 | PE del servizio: porta dot1q, VPLS, BGP EVPN, LSP del PCE |
| RTU1 / RTU2 | estremi del servizio: sotto-interfaccia `eth1.<vlan>` |

## 2. Il processo in breve

```mermaid
flowchart TD
    A["1 · Modulo<br/>tipo, VLAN, trasporto, siti"] --> B["2 · Anteprima<br/>legge i router, genera i comandi,<br/>validate + compare (nessuna modifica)"]
    B -->|errori| A
    B -->|ok| C["3 · LSP del PCE<br/>una per verso (solo EVPN su PCE)"]
    C --> D["4 · Router<br/>commit su ACCESS1-1, poi ACCESS1-3"]
    D -->|errore| R["rollback sui router<br/>già configurati"]
    D --> E["5 · RTU<br/>sotto-interfacce eth1.vlan"]
    E --> F["6 · Registro<br/>services/nome.json"]
    F --> G["7 · Verifica<br/>servizio, destinazioni EVPN, ping"]
    G -->|destinazioni non risolte| K["reset della sola sessione<br/>BGP EVPN tra i siti"] --> G
```

## 3. Sequenza completa

Esempio: servizio EVPN `rtu-vlan210`, VLAN 210, tra ACCESS1-1 (RTU1) e ACCESS1-3 (RTU2), trasporto «LSP del PCE».

```mermaid
sequenceDiagram
    autonumber
    actor U as Utente
    participant P as services.html
    participant S as services.js
    participant R1 as ACCESS1-1
    participant R3 as ACCESS1-3
    participant B as pce-bridge
    participant PO as Pola
    participant H as RTU1 / RTU2

    U->>P: compila il modulo, «Anteprima e verifica»
    P->>S: POST /api/services/preview
    S->>B: GET /api/pce/health (PCE attivo?)
    S->>R1: admin show configuration flat
    S->>R3: admin show configuration flat
    Note over S: genera i comandi per livello<br/>(porta, bgp, pce, servizio)
    S->>R1: edit-config private, comandi, validate, compare, discard
    S->>R3: edit-config private, comandi, validate, compare, discard
    S-->>P: comandi + differenze + LSP + sotto-interfacce
    U->>P: «Applica ai router»
    P->>S: POST /api/services (avvia l'operazione)
    loop una LSP per verso
        S->>B: POST /api/pce/policies (nome, testa, coda, metrica)
        B->>PO: gRPC CreateSRPolicy
        PO->>R1: PCEP PCInitiate (segment list)
        R1-->>PO: PCEP PCRpt (LSP su, delegata)
    end
    S->>R1: edit-config private, comandi, validate, commit
    S->>R3: edit-config private, comandi, validate, commit
    R1-)R3: BGP EVPN: rotte IMET e MAC (RT del servizio)
    R3-)R1: BGP EVPN: rotte IMET e MAC
    S->>H: docker exec: ip link add eth1.210 ...
    S->>S: salva services/rtu-vlan210.json
    S->>R1: show service id ... evpn-mpls
    S->>R3: show service id ... evpn-mpls
    opt destinazioni EVPN non risolte
        S->>R1: clear router bgp neighbor 100.10.0.3
    end
    S->>H: ping RTU1 → RTU2 su eth1.210
    P->>S: GET /api/services/jobs/id (ogni 1,2 s)
    S-->>P: log dell'operazione
```

## 4. Lato router: che cosa viene configurato

`services.js` legge prima la configurazione in esecuzione e genera solo ciò che serve. I comandi sono raggruppati per livello; i primi tre sono **condivisi** tra i servizi e non vengono tolti quando si cancella un servizio.

| Livello | Comandi (esempio sul sito ACCESS1-1) | Quando |
|---|---|---|
| **porta** | `delete … vpls "TELEPROTECTION" sap 1/1/c3/1` · `port 1/1/c3/1 ethernet encap-type dot1q` · `vpls "TELEPROTECTION" sap 1/1/c3/1:*` | solo se la porta non è già dot1q; il GOOSE passa al SAP `:*` (breve interruzione) |
| **bgp** | `autonomous-system 65000` (se manca anche `bgp local-as`) · gruppo `evpn` (iBGP, `local-address` = system IP, `family evpn`) · vicino 100.10.0.3 | servizi EVPN |
| **pce** | `admin-tags admin-tag "PCE"` · `route-admin-tag-policy "PCE-ONLY" include "PCE"` · template `pce-init-sr`: `admin-tag "PCE"`, `metric 100`, `max-sr-labels label-stack-size 3` | EVPN su PCE |
| **servizio** | community `SVC<id>-RT` · policy `SVC<id>-IMPORT` (accetta il RT, `admin-tag-policy "PCE-ONLY"`) · VPLS: `service-id`, RD, RT, `vsi-import`, `bgp-evpn evi`, `mpls 1` con `auto-bind-tunnel` (`resolution-filter sr-te`, `enforce-strict-tunnel-tagging`) · `sap 1/1/c3/1:<vlan>` | sempre (EVPN) |

Ogni router viene configurato in una **sessione privata** (`edit-config private` → comandi → `validate` → `commit`). Se il commit del secondo router fallisce, il servizio viene tolto dal primo.

Gli oggetti creati e come si collegano tra loro:

```mermaid
flowchart LR
    SAP["SAP 1/1/c3/1:210"] --> VPLS["VPLS rtu-vlan210<br/>service-id 400"]
    VPLS --> EVPN["bgp-evpn<br/>EVI, RD, RT"]
    VPLS --> IMP["vsi-import<br/>SVC400-IMPORT"]
    IMP --> COMM["community SVC400-RT<br/>target:65000:400"]
    IMP --> TAGP["admin-tag-policy<br/>PCE-ONLY → tag PCE"]
    EVPN --> ABT["auto-bind-tunnel<br/>sr-te + strict tagging"]
    ABT --> TTM[("tabella dei tunnel<br/>sr-te verso 100.10.0.3")]
    TPL["template pce-init-sr<br/>admin-tag PCE, metric 100,<br/>stack 3+3"] -. "istanzia" .-> LSP["LSP del PCE<br/>rtu-vlan210-a11-a13"]
    LSP --> TTM
    TAGP -. "filtra" .-> TTM
```

## 5. Come nasce una LSP del PCE (PCEP)

Le LSP del PCE **non sono nella configurazione** del router: le crea il router su ordine di Pola, partendo dal template `pce-init-sr`.

```mermaid
sequenceDiagram
    participant S as services.js
    participant B as pce-bridge
    participant PO as Pola (TED)
    participant R as ACCESS1-1 (PCC)
    participant T as tabella dei tunnel
    S->>B: POST /api/pce/policies {name, headend, endpoint, metric}
    B->>B: registra la policy per nome
    B->>PO: CreateSRPolicy
    PO->>PO: calcola il percorso sul TED<br/>(metrica te / igp / delay / hopcount)
    PO->>R: PCInitiate: nome, segment list 20011 → 20013
    R->>R: crea la LSP dal template pce-init-sr<br/>(tipo pceInitP2PSrTe, tag PCE, metric 100)
    R->>T: voce sr-te verso 100.10.0.3 (TTM Tunnel Id)
    R-->>PO: PCRpt: LSP up, delegata al PCE
    Note over PO,R: da qui Pola può ricalcolarla (PCUpdate)
```

Perché il servizio non punta alla LSP per nome: un SDP accetta solo LSP presenti nella configurazione (`sdp … lsp "nome"` → `validate`: «Entry does not exist»), mentre la LSP del PCE esiste solo nella tabella dei tunnel. Il servizio la raggiunge quindi **per destinazione**, con l'EVPN.

## 6. Come il servizio si lega alla LSP

Il legame avviene quando il router riceve le rotte EVPN dell'altro sito e deve raggiungerne il next-hop.

```mermaid
flowchart TD
    A["ACCESS1-3 annuncia le rotte EVPN<br/>next-hop 100.10.0.3, RT del servizio"] --> B{"vsi-import SVC400-IMPORT:<br/>RT del servizio?"}
    B -->|no| X["rotta ignorata"]
    B -->|sì| C["rotta accettata<br/>+ admin-tag-policy PCE-ONLY"]
    C --> D["cerca un tunnel verso 100.10.0.3<br/>nella tabella dei tunnel"]
    D --> E{"tipo sr-te?<br/>(resolution-filter)"}
    E -->|no| F["scartato:<br/>tunnel IS-IS, SDP"]
    E -->|sì| G{"tag PCE?<br/>(enforce-strict-tunnel-tagging)"}
    G -->|no| H["scartato:<br/>LSP dell'Agentic IP Lab"]
    G -->|sì| I{"stack di etichette<br/>entro il limite?"}
    I -->|no| J["FibProg N · LabelStackLimit<br/>servizio giù"]
    I -->|sì| K["destinazione EVPN Up<br/>sr-te:tunnel-id della LSP del PCE"]
```

Esempio reale (servizio della VLAN 200):

```
show router bgp next-hop evpn
  100.10.0.3   sr-te   FibProg Y   PCE-ONLY (strict-tagged)
show service id 300 evpn-mpls
  100.10.0.3   sr-te:671770   524282   Up   bum
```

Ogni verso è indipendente: ACCESS1-1 usa la LSP verso 100.10.0.3, ACCESS1-3 quella verso 100.10.0.1. Per questo servono due LSP.

## 7. Piano dati: il pacchetto sul filo

```
RTU1 eth1.210 ──► ACCESS1-1 ══════════════ LSP del PCE ══════════════► ACCESS1-3 ──► RTU2 eth1.210
                      │                                                     │
                      ▼                                                     ▼
   ┌──────────┬──────────┬─────┬────┬──────────────────┬──────────────────────────────────┐
   │ SID 20011│ SID 20013│ ELI │ EL │ etichetta EVPN   │ Ethernet + 802.1Q 210 dell'RTU     │
   └──────────┴──────────┴─────┴────┴──────────────────┴──────────────────────────────────┘
     └─ LSP del PCE: dove passa  └ entropy   └ servizio VPLS   └ il frame originale
```

- Il primo pacchetto è un ARP broadcast: viaggia con l'etichetta della rotta IMET (replica di ingresso) e insegna i MAC; poi il traffico unicast usa le rotte MAC.
- Il **limite di etichette** conta: con uno stack massimo di 5 + 3 il router rifiuta il next-hop (`LabelStackLimit`); il template del PCE usa 3 + 3.

## 8. Verifica

Al termine `services.js`:

1. legge `show service id <id> base` (stato del servizio) ed `evpn-mpls` (destinazioni e tunnel) su ogni sito;
2. se le destinazioni non risultano, **resetta la sola sessione BGP EVPN** tra i siti e ricontrolla per un minuto: dopo un cambio di policy o di tunnel SR OS non rivaluta da solo il next-hop delle rotte già ricevute;
3. fa un **ping** tra gli RTU sulla sotto-interfaccia della VLAN, per circa un minuto.

Il risultato compare nel log della pagina e, in seguito, con il pulsante **Verifica**.

## 9. Dopo la creazione: guasti, cancellazione, riavvio

```mermaid
stateDiagram-v2
    [*] --> Attivo: applicazione riuscita
    Attivo --> Attivo: link guasto → Pola ricalcola (PCUpdate) — stesso tunnel, nuova segment list
    Attivo --> Giu: LSP del PCE cancellata — (nessun ripiego: tag obbligatorio)
    Giu --> Attivo: il PCE ricrea una LSP col tag
    Attivo --> Registro: riavvio del lab — (config non salvata su flash)
    Registro --> Attivo: lab.sh riapplica dal registro
    Attivo --> [*]: Cancella (pagina)
```

- **Guasto di un link:** Pola ricalcola la LSP e manda un PCUpdate; il tunnel resta lo stesso, quindi il servizio dovrebbe seguirlo senza interruzioni oltre a quella del rilevamento (non ancora provato sui servizi).
- **Cancellazione dalla pagina:** toglie dai router VPLS, policy e community; dagli RTU le sotto-interfacce; dal PCE le due LSP; dal registro il file. Restano i prerequisiti condivisi (porta dot1q, BGP EVPN, tag, template).
- **Riavvio del lab:** `pce-up.sh` riscrive le configurazioni di avvio dei router, quindi il servizio sparisce; `lab.sh` («Lab with PCE + L2 services» o «Apply saved L2 services») lo riapplica dal registro.

## 10. Le varianti: EVPN su SR-ISIS e VPLS classico

| | EVPN su PCE | EVPN su SR-ISIS | VPLS classico |
|---|---|---|---|
| LSP del PCE | sì, una per verso | no | no |
| Livelli | porta, bgp, pce, servizio | porta, bgp, servizio | porta, servizio |
| Trasporto | tunnel `sr-te` con tag `PCE` | tunnel IS-IS (`resolution-filter sr-isis`) | SDP `sr-isis`, `signaling off` |
| Etichetta di servizio | annunciata in BGP EVPN | annunciata in BGP EVPN | statica (`vc-label` in ingresso e uscita) |
| Siti | 2 o più | 2 o più | esattamente 2 (v1) |
| Funziona nel lab standard | no | sì | sì |

Il VPLS classico non può usare le LSP del PCE: lo SDP accetta solo LSP della configurazione.

## 11. Comandi utili

| Dove | Comando | Che cosa mostra |
|---|---|---|
| router | `show router mpls sr-te-lsp` | LSP del router, comprese quelle del PCE |
| router | `show router mpls sr-te-lsp "<nome>" detail` | tipo `pceInitP2PSrTe`, tag, TTM Tunnel Id |
| router | `show router tunnel-table protocol sr-te` | tunnel candidati verso l'altro PE |
| router | `show router bgp summary family evpn` | sessione EVPN e rotte ricevute/attive |
| router | `show router bgp next-hop evpn` | next-hop risolto (`FibProg Y`) o motivo (`LabelStackLimit`) |
| router | `show service id <id> evpn-mpls` | destinazioni EVPN e tunnel usato |
| router | `show service id <id> fdb detail` | MAC appresi (SAP o EVPN) |
| PCE | `curl --noproxy '*' http://192.168.30.41:8090/api/pce/policies` | LSP viste da Pola, con percorso |
| host | `docker exec RTU1 ping -I eth1.<vlan> <ip RTU2>` | traffico end-to-end |
| CLI | `node SmartGrid-Nokia-Dashboard/services.js check \| apply-all \| verify <nome>` | anteprima, riapplicazione, verifica |

## 12. Limiti e stato delle prove

- **Legame non esclusivo:** tutte le LSP create dal template hanno lo stesso tag, quindi un servizio può usare qualsiasi LSP del PCE verso quel PE (anche di un altro servizio o di uno scenario), non necessariamente le due create con lui.
- **Stack a 3 segmenti** per tutte le LSP del PCE sui router dove c'è un servizio su PCE.
- **Configurazione non salvata su flash:** il registro è la fonte di verità.
- **Provato:** il legame VPLS–LSP del PCE e il traffico tra gli RTU (servizio VLAN 200), l'anteprima e il `validate` di nuovi servizi EVPN e VPLS.
- **Non ancora provato dal vivo:** l'applicazione completa di un servizio nuovo creato dalla pagina, la cancellazione, il comportamento del servizio durante un PCUpdate, l'applicazione da zero su un router appena avviato (passaggio della porta a dot1q e servizio nello stesso commit).

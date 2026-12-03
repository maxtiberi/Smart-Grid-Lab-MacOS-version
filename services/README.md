# Servizi L2 (VPLS ed EVPN) tra i siti di accesso

Questa cartella è il **registro dei servizi**: un file JSON per servizio, che descrive la configurazione desiderata. La pagina **Servizi L2** della dashboard (`http://localhost:3000/services.html`) crea, verifica e cancella i servizi; `lab.sh` li riapplica dopo ogni avvio del laboratorio.

Il processo completo, con gli schemi (componenti, sequenza, PCEP, legame servizio–LSP, piano dati): [docs/pce/SERVIZI-E-LSP.md](../docs/pce/SERVIZI-E-LSP.md).

## Che cosa configura un servizio

| Livello | Cosa | Quando |
|---|---|---|
| Porta | `1/1/c3/1` in `dot1q`; il VPLS 100 (GOOSE) passa al SAP `:*` | solo se la porta non è già in dot1q (breve interruzione del GOOSE) |
| BGP | gruppo `evpn` (iBGP, `family evpn`) e vicini verso gli altri siti | servizi EVPN; condiviso, non viene tolto alla cancellazione |
| PCE | tag di tunnel `PCE`, policy `PCE-ONLY`, template `pce-init-sr` con stack 3 + 3 e metrica 100 | servizi EVPN su LSP del PCE; condiviso |
| Servizio | VPLS con SAP `1/1/c3/1:<vlan>`: **EVPN-MPLS** (RD, RT, EVI, `vsi-import` con la policy `SVC<id>-IMPORT`, `auto-bind-tunnel`) oppure **VPLS classico** (SDP `sr-isis` e spoke-SDP con etichette statiche) | sempre |
| LSP del PCE | una LSP per verso tra i siti, create dal pce-bridge | servizi EVPN su LSP del PCE |
| RTU | sotto-interfaccia `eth1.<vlan>` con l'indirizzo indicato | se si indica un indirizzo |

Il servizio usa la VLAN 802.1Q sulla porta verso l'RTU: il traffico che l'RTU manda su `eth1.<vlan>` entra nel servizio, quello senza tag resta al GOOSE.

## Tipi e trasporto

- **EVPN** (VPLS + BGP EVPN-MPLS): trasporto su **LSP del PCE** (il servizio usa solo tunnel col tag `PCE`, vedi [docs/pce/L2-VLAN200.md](../docs/pce/L2-VLAN200.md)) oppure su **SR-ISIS** (tunnel dell'IGP, funziona anche nel lab standard).
- **VPLS classico**: spoke-SDP con `signaling off` e etichette statiche su SDP `sr-isis`. Un SDP non può legarsi alle LSP create dal PCE (SR OS accetta solo LSP presenti in configurazione), quindi il VPLS classico usa solo l'IGP. Nella v1 collega esattamente due siti.

## Come si usa

**Dalla dashboard:** `services.html` → compila nome, tipo, VLAN, trasporto e i siti con gli indirizzi degli RTU → **Anteprima e verifica** (mostra i comandi per router e livello ed esegue `validate` e `compare` sui router senza applicare nulla) → **Applica ai router**. Il registro elenca i servizi con **Verifica**, **Riapplica** e **Cancella**.

**Da riga di comando:**
```bash
node SmartGrid-Nokia-Dashboard/services.js list          # registro
node SmartGrid-Nokia-Dashboard/services.js check         # anteprima e validate di tutti i servizi (make services-check)
node SmartGrid-Nokia-Dashboard/services.js apply-all     # riapplica tutto (make services-apply; lo fa anche lab.sh)
node SmartGrid-Nokia-Dashboard/services.js apply <nome> | verify <nome> | delete <nome>
```

**API** (backend della dashboard): `GET /api/services`, `GET /api/services/meta`, `POST /api/services/preview`, `POST /api/services` (crea o riapplica), `POST /api/services/<nome>/verify`, `DELETE /api/services/<nome>`, `POST /api/services/apply-all`, `GET /api/services/jobs/<id>` (log dell'operazione).

## Come applica

1. Legge la configurazione in esecuzione dei router coinvolti e genera solo ciò che serve (per esempio non ripete il passaggio a dot1q e non aggiunge `autonomous-system` dove c'è già `bgp local-as`).
2. Crea le LSP del PCE (se il trasporto è il PCE).
3. Applica i comandi router per router in una sessione privata (`validate`, `commit`). Se un router fallisce, toglie il servizio dai router già configurati.
4. Crea le sotto-interfacce degli RTU e salva il servizio nel registro.
5. Verifica: stato del servizio, destinazioni EVPN o SDP, ping tra gli RTU sulla VLAN. Se le destinazioni EVPN non si risolvono, resetta la sola sessione BGP EVPN tra i siti (dopo un cambio di policy il router non rivaluta i next-hop da solo).

La cancellazione toglie servizio, policy, SDP, sotto-interfacce e LSP del servizio; lascia i prerequisiti condivisi (porta dot1q, BGP EVPN, tag).

## Protezioni

- Solo i siti ACCESS1-1 (RTU1) e ACCESS1-3 (RTU2), porta `1/1/c3/1`.
- Non tocca mai `TELEPROTECTION` (VPLS 100), `RTU-SCADA`, `SCADA` né le LSP dell'Agentic IP Lab.
- Rifiuta service-id, nome o VLAN già usati da altri servizi (sul registro e sui router).
- Se su un router è aperta una sessione di configurazione **esclusiva** il commit viene rifiutato (`MGMT_CORE #2102`): chiuderla e riprovare.

## Limiti

- La configurazione è applicata ma **non salvata su flash** (`admin save`); lab.sh la riapplica dopo ogni avvio dal registro.
- Tutte le LSP del PCE hanno lo stesso tag: un servizio EVPN «su PCE» usa una LSP del PCE qualsiasi verso quel PE, non una sua.
- Lo stack a 3 segmenti del template vale per tutte le LSP del PCE sui router dove c'è un servizio su PCE.
- L'applicazione da zero su un router appena avviato (porta da null a dot1q e servizio nello stesso commit) non è stata provata.

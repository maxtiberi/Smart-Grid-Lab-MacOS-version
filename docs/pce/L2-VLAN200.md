# Servizio L2 della VLAN 200 su LSP del PCE

_1 dicembre 2026, aggiornato il 3 dicembre 2026._

> **3 dicembre 2026:** il servizio è stato migrato nel **registro dei servizi** ([`services/`](../../services/README.md)) e si gestisce dalla pagina **Servizi L2** della dashboard o con `node SmartGrid-Nokia-Dashboard/services.js`. La cartella `SMART-GRID-DEMO/pce/l2/` e le righe `eth1.200` di `network.yaml` non ci sono più: la configurazione dei router e le sotto-interfacce degli RTU le genera `services.js`. Le policy si chiamano ora `SVC300-RT` e `SVC300-IMPORT` (prima `EVPN200` e `EVPN200-IMPORT`).

Gli RTU inviano traffico con tag **802.1Q VLAN 200** su una sotto-interfaccia `eth1.200`. Sui router ACCESS1-1 e ACCESS1-3 il traffico entra in un **VPLS 300 in EVPN-MPLS** e attraversa la rete dentro **LSP SR-TE create dal PCE** (Pola), una per verso.

**Esito:** funziona. Il ping RTU1 ↔ RTU2 su `eth1.200` passa in entrambi i versi (0% di perdita, ~3 ms) e il GOOSE sulla stessa porta resta attivo. Il servizio è provato sul lab acceso; non è stato ricostruito da zero con un `pce-up.sh` (vedi «Limiti»).

## Schema

```
RTU1 eth1.200 ─(802.1Q 200)─ ACCESS1-1 1/1/c3/1:200 ─ VPLS 300 ═ EVPN-MPLS ═ VPLS 300 ─ ACCESS1-3 1/1/c3/1:200 ─(802.1Q 200)─ eth1.200 RTU2
 172.16.200.1/24                       └─ LSP del PCE «RTU-LSP»  (ACCESS1-1 → ACCESS1-3, te)      172.16.200.2/24
                                       └─ LSP del PCE «RTU-LSP-BACK» (ACCESS1-3 → ACCESS1-1, te)
La porta c3/1 porta anche il GOOSE (VLAN senza tag → VPLS 100, SAP 1/1/c3/1:*)
```

## Cosa c'è, dove

| Pezzo | Dove |
|---|---|
| Definizione del servizio (VLAN 200, VPLS 300, EVPN, LSP del PCE, indirizzi degli RTU) | `services/TELEPROTECTION-PCE-CONTROLLED.json` |
| Generazione e applicazione (porta dot1q, BGP EVPN, tag, policy, servizio, LSP, `eth1.200`) | `SmartGrid-Nokia-Dashboard/services.js` |
| Pagina | `http://localhost:3000/services.html` |

## Come si ricrea

```bash
./lab.sh pce-services            # lab con PCE + tutti i servizi del registro
# oppure, a lab con PCE acceso:
node SmartGrid-Nokia-Dashboard/services.js apply TELEPROTECTION-PCE-CONTROLLED
docker exec RTU1 ping -c 3 -I eth1.200 172.16.200.2
```

## Perché è fatto così (e cosa non funziona)

1. **Non si può legare un SDP a una LSP del PCE.** `sdp … lsp "nome"` richiede una LSP presente nella configurazione (`validate`: «Entry does not exist - mpls lsp»). Le LSP create dal PCE (`pceInitP2PSrTe`) sono dinamiche: compaiono solo nella tabella dei tunnel come `sr-te`. Quindi il servizio usa l'**EVPN-MPLS con `auto-bind-tunnel` e `resolution-filter sr-te`**, che consuma i tunnel `sr-te` della tabella.
2. **Il router non sceglie il tunnel dalla metrica.** Verso 100.10.0.3 c'erano più tunnel `sr-te` (quelli dell'Agentic IP Lab per la teleprotezione e quelli del PCE). Il template ha `metric 100`, ma la scelta resta sull'altro tunnel. Per orientarla si usano i **tag**: le LSP del PCE portano `admin-tag "PCE"` (dal template `pce-init-sr`), il VPLS ha `enforce-strict-tunnel-tagging true` e le rotte EVPN ricevono la policy `PCE-ONLY`, che accetta solo i tunnel col tag.
3. **La policy dei tag va nel `vsi-import` del servizio**, con una policy che riconosce il route-target (`community EVPN200`). Una policy generica (`default-action accept`) fa scartare tutte le rotte EVPN, e la stessa policy sull'import della sessione BGP non attacca il tag al next-hop. La policy `EVPN-PCE-TAG` applicata al gruppo BGP `evpn` è quindi ridondante (resta nella configurazione, può essere tolta).
4. **`LabelStackLimit`.** Con uno stack massimo di 5 + 3 etichette (come `to-ACCESS1-3`) il next-hop EVPN non viene programmato (`show router bgp next-hop evpn`: `FibProg N`). `TO-ACCESS1-1`, che funzionava, ha 5 + 2. Il template del PCE è stato portato a **`label-stack-size 3`** (3 + 3): le LSP del PCE accettano al massimo 3 segmenti.
5. **Le LSP già esistenti non ereditano le modifiche del template:** dopo aver cambiato tag o stack vanno cancellate e ricreate dal PCE. Dopo ogni cambio di policy o di tunnel il BGP non rivaluta il next-hop da solo: serve un `clear router bgp neighbor 100.10.0.x` (reset della sola sessione EVPN).
6. **Porta dot1q:** passando `1/1/c3/1` a `dot1q` il SAP del VPLS 100 (GOOSE) diventa `1/1/c3/1:*` e la VLAN 200 va nel SAP `:200` del VPLS 300. SR OS non permette di cambiare l'incapsulamento con un SAP presente: `ACCESS*.cli` toglie prima il SAP senza tag.

## Limiti e punti aperti

- **Ricostruzione da zero non provata.** Il file `*.cli` riproduce esattamente la configurazione in esecuzione (`apply.sh --check` non trova differenze), ma la sequenza «togli SAP, cambia incapsulamento, crea `:*`» in un solo commit su un router appena avviato non è stata eseguita. Se il commit fallisce, applicare prima il cambio di incapsulamento e poi il resto.
- **Non salvato sui router.** La configurazione è in esecuzione ma non su flash (`admin save`): un riavvio o un `pce-up.sh` la cancella. Dopo `pce-up.sh` rilanciare `apply.sh --commit` e ricreare le due LSP.
- **Il servizio dipende solo dalle LSP del PCE.** Con `enforce-strict-tunnel-tagging` non ripiega sulle LSP dell'Agentic IP Lab: se la LSP del PCE cade, il VPLS 300 è giù finché il PCE non la ricrea.
- **Stack a 3 segmenti** per tutte le LSP create dal template `pce-init-sr` sui router dove si applica `apply.sh` (gli scenari esistenti usano al massimo 3).
- **Route-distinguisher uguale (`64496:200`) sui due siti:** funziona, ma di norma si usa un RD per router.
- Il generatore (`pce/build.py`) non produce questa configurazione: è un livello applicato sopra la variante PCE.

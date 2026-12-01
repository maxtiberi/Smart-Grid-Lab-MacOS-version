# Servizio L2 della VLAN 200 su LSP del PCE

_1 dicembre 2026. Branch `feature/pce`._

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
| `eth1.200` sugli RTU (VLAN 200, 172.16.200.1 e .2 /24) | `SMART-GRID-DEMO/network.yaml` (righe `exec` di RTU1 e RTU2; `network.pce.yaml` è rigenerato) |
| Configurazione dei router (porta dot1q, VPLS 300, BGP EVPN, tag, policy) | `SMART-GRID-DEMO/pce/l2/ACCESS1-1.cli` e `ACCESS1-3.cli` |
| Applicazione ai router | `SMART-GRID-DEMO/pce/l2/apply.sh` (`make pce-l2-check`, `make pce-l2-apply`) |
| LSP del PCE (le due sotto) | create con l'API del pce-bridge o dalla vista PCE |

## Come si ricrea

```bash
# 1. lab con PCE acceso (make pce-up) e interfacce degli RTU: già nel network.yaml
# 2. LSP del PCE, una per verso (metrica te: stesso percorso, ACCESS1-2)
curl --noproxy '*' -X POST http://192.168.30.41:8090/api/pce/policies -d '{"name":"RTU-LSP","headend":"ACCESS1-1","endpoint":"ACCESS1-3","metric":"te","color":1000}'
curl --noproxy '*' -X POST http://192.168.30.41:8090/api/pce/policies -d '{"name":"RTU-LSP-BACK","headend":"ACCESS1-3","endpoint":"ACCESS1-1","metric":"te","color":1001}'
# 3. configurazione dei router
make pce-l2-check      # mostra le differenze senza modificare nulla
make pce-l2-apply      # commit (poi `admin save` su ogni router se si vuole conservarla)
# 4. verifica
docker exec RTU1 ping -c 3 -I eth1.200 172.16.200.2
ssh admin@192.168.30.13 'show service id 300 evpn-mpls'     # tunnel sr-te:<id della LSP del PCE>
```

Se la configurazione è già quella del file, `apply.sh` non trova differenze (idempotente). Se un router ha una **sessione di configurazione esclusiva** aperta, il commit viene rifiutato (`MGMT_CORE #2102`): chiudere la sessione e rilanciare.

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

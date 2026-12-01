# Fase 1 — Smoke test PCEP (Nokia SR OS 25.10 ↔ Pola)

_1 dicembre 2026. Branch `feature/pce`._

**Esito: GO.** Pola e SR OS 25.10.R1 interoperano su PCEP. Tre sessioni stabili, due SR-TE LSP **inizializzate dal PCE** oper-up e verificate con `lsp-ping` / `lsp-trace`, delega di una LSP del PCC verificata. Servono però **una versione di Pola più recente di quella pubblicata** e alcuni accorgimenti di configurazione, tutti documentati qui sotto.

## Cosa c'è ora nel lab (variante con PCE)

```
dc1 (c4/1, .1) ─┐                          192.168.90.0/24, IS-IS passivo sui due dc
dc2 (c4/1, .2) ─┼── pce-sw (bridge Linux) ─── pola (.10)   PCEP :4189, gRPC 127.0.0.1:50051
                 └
PCC (3 router): dc1 10.0.0.1 · SR1-ACC1 100.0.0.1 · ACCESS1-1 100.10.0.1   (sessione dal system IP)
```

- File: `SMART-GRID-DEMO/network.pce.yaml` e `pce/configs/*.cfg` **generati** da `pce/build.py` (da `network.yaml` e `saved-configs/`, che restano invariati).
- Avvio/arresto: `bash pce/pce-up.sh` / `bash pce/pce-down.sh`. Il lab senza PCE è `network.yaml` come prima.
- Pola: immagine `smartgrid/pola:local`, costruita da `pce/pola/build-image.sh` (vedi problema 1).
- Policy di prova: `pce/pola/policies/*.yaml`.
- Configurazione originale dei router salvata in `saved-configs/orig-pre-pce/` e in `~/backups/pre-pce-20261201-091759/`.

## Criteri di accettazione

| Criterio | Esito | Prova |
|---|---|---|
| Sessione PCEP stabile ≥ 10 minuti | ✅ 12 minuti | `pola session`, `Session Setup Count` |
| Una SR-TE LSP inizializzata dal PCE oper-up, con traffico sul percorso atteso | ✅ due | `lsp-ping`, `lsp-trace` sotto |
| Capture `tcpdump` della sessione in `docs/pce/captures/` | ✅ | `phase1-pcep-pce-initiated.pcap` |
| Le LSP della teleprotezione non toccate | ✅ | `PCE Control: Disabled` su `to-ACCESS1-3` |

## Prove

**Sessioni** (`docker exec pola pola session`): 3 sessioni `up`, `LSP-DB Sync: finished`, ruolo `active-stateful-pce`, capability comuni: Stateful/Update/Instantiation (RFC 8231/8281), SR (RFC 8664), PST SR-TE. Keepalive 30 s, dead timer 120 s. Sul router: `show router pcep pcc status` → peer `Up/Up 30/120`, indirizzo locale = system IP.

**LSP inizializzata dal PCE** (policy `pce-acc11-dc1`: ACCESS1-1 → SR1-ACC1 → dc1, segment list `20003, 20001`):
```
A:ACCESS1-1# show router mpls sr-te-lsp
pce-acc11-dc1                16386   N/A   Up   Up      To 10.0.0.1
A:ACCESS1-1# show router mpls sr-te-lsp "pce-acc11-dc1" path detail
PCE Control: Enabled   Oper PCE Control: Enabled   PCE Report: Enabled
Actual Hops: 100.0.0.1 (N-SID) Record Label 20003  ->  10.0.0.1 (N-SID) Record Label 20001
A:ACCESS1-1# oam lsp-ping sr-te lsp-name "pce-acc11-dc1"
Seq=1, send from intf TO-SR1-ACC1, reply from 10.0.0.1  rtt=3.10ms rc=3 (EgressRtr)
1 packet sent, 1 packet received, 0.00% packet loss
A:ACCESS1-1# oam lsp-trace sr-te lsp-name "pce-acc11-dc1"
1  100.0.0.1  rc=3(EgressRtr) ... 2  10.0.0.1  rc=3(EgressRtr)
```
Policy di ritorno `pce-dc1-acc11` (dc1 → SR1-ACC1 → ACCESS1-1): Up/Up, `lsp-trace` 100.0.0.1 → 100.10.0.1.

**Capture** (`phase1-pcep-pce-initiated.pcap`): 2 PCInitiate, 4 PCRpt, 21 Keepalive, nessun errore sulle LSP create (un PCReq/PCErr è il test del modello PCC-initiated, sotto).

## Modello di LSP: quale funziona con Pola

| Modello | Configurazione sul PCC | Risultato |
|---|---|---|
| **PCE-initiated** (PCInitiate) | `pce-init-lsp`, `lsp-template` `p2p-sr-te-pce-init` | ✅ funziona, LSP up, percorso esatto della segment list |
| PCC-initiated, **calcolo al PCE** | LSP con `path-computation-method pce` | ❌ il router invia un PCReq, Pola risponde PCErr: Pola è un PCE stateful e non risponde alle richieste. L'LSP resta down |
| PCC-initiated, **delega** | LSP con `path-computation-method local-cspf`, `pce-control true`, `pce-report true` | ✅ LSP up, `LSP Delegated: True` verso 192.168.90.10; Pola la vede `active`. Non ho ancora provato un PCUpdate (serve il TED, Fase 2) |

**Scelta:** PCE-initiated per le LSP del PCE; delega come seconda via per la Fase 2. Le LSP esistenti `to-ACCESS1-3` e `TO-ACCESS1-1` sono solo **riportate** a Pola (`mpls pce-report sr-te true`), con `PCE Control: Disabled`: il PCE le vede ma non le governa (resta all'Agentic IP Lab).

## Problemi trovati e come sono risolti

1. **L'immagine pubblicata di Pola non interopera con SR OS.** `ghcr.io/nttcom/pola:latest(-debug)` (9 ottobre 2026) allega al PCInitiate un oggetto ASSOCIATION di tipo 6 (SR Policy, RFC 9862) anche se il PCC non lo annuncia; SR OS 25.10 annuncia solo i tipi 2 (disjoint), 3 (policy) e 100, e risponde con **PCErr tipo 26, valore 1 «Association Type is not supported»** (capture `phase1-old-image-pcerr-26-1.pcap`). Il sorgente aggiornato (commit `9036708`, 1 dicembre) lo invia solo se negoziato. **Soluzione:** `pce/pola/build-image.sh` compila quel commit (scarica Go se manca) e crea `smartgrid/pola:local`. Motivo dello script invece del Dockerfile di Pola: Docker Hub limita i pull anonimi (HTTP 429) e il Dockerfile richiede l'immagine `golang`. Funziona su amd64 e arm64 (non provato su arm64).
2. **`route-preference` va impostato su `inband`.** Con il default `both` il PCC non apre nemmeno la connessione (`Session Setup Count 0`, nessun SYN) e mostra come indirizzo quello di management. Con `inband` parte subito dal system IP.
3. **`mpls pce-init-lsp sr-te` richiede un `lsp-template`.** `validate` segnala in sequenza: serve un template `type p2p-sr-te-pce-init` con `template-id default`, `default-path` (un `mpls path` vuoto) e `max-sr-labels` con `additional-frr-labels 3` (l'IGP ne richiede 3). Tutto in `pce/build.py`.
4. **containerlab non sovrascrive i `config.cfg` esistenti** in `clab-Smart-Grid/`: dopo il primo redeploy i router erano ripartiti con la configurazione vecchia. `pce-up.sh` ora copia gli startup-config nella cartella del lab dopo il `destroy` (salvando `config.cfg.before-pce-up`). Verificato al secondo redeploy: PCEP e porta `c4/1` presenti al boot senza interventi.
5. **Pola non ha un percorso di ritorno ridondante:** le sue rotte verso 10/8 e 100/8 passano da dc1 (192.168.90.1). Se dc1 cade le sessioni cadono. Da migliorare (VRRP o rotta via dc2) prima di presentare il lab.

## Limiti e punti aperti

- **Le policy di Pola sono in memoria:** se `polad` si riavvia vanno riaggiunte (`pola sr-policy add -f …`), e con la sessione persa il router rimuove le LSP PCE-initiated allo scadere dello `state-timer` (configurato a 180 s, `State Timer Action remove`; non l'ho provato). Per la Fase 3 il `pce-bridge` dovrà riapplicarle.
- **Pola senza TED** (Fase 1): solo percorsi espliciti, nessuna validazione dei SID (`--no-sid-validate`).
- **Redeploy eseguiti: 2** (il secondo per il problema 4 e per cambiare immagine). Pochi minuti ciascuno; GOOSE e telemetria si fermano e ripartono da soli, il carico di fondo non era attivo. In più il secondo tentativo è caduto dopo il `destroy` (la copia dei file in `clab-Smart-Grid/`, di proprietà di root, non usava `sudo`): corretto, e il lab è stato rilanciato subito.
- Solo 3 PCC; gli altri 4 router in Fase 2.
- Le credenziali restano in chiaro e il gRPC di Pola è solo su `127.0.0.1` del container: nessun peggioramento rispetto a prima.

## Stabilità

Osservazione dalle 09:46 alle 09:58 (CET, 1 dicembre 2026), con le due policy PCE-initiated attive:

| Sessione | Up Time | Session Setup Count | Setup falliti |
|---|---|---|---|
| dc1 (10.0.0.1) | 00:11:59 | 1 | 0 |
| SR1-ACC1 (100.0.0.1) | 00:11:57 | 1 | 0 |
| ACCESS1-1 (100.10.0.1) | 00:12:00 | 1 | 0 |

Nessun flap. L'unico `PC Error` ricevuto da ACCESS1-1 è la risposta di Pola al PCReq del test «calcolo al PCE» (non un errore di sessione). Dopo la prova Pola mostra ancora `pce-deleg-test::pce-default`, l'LSP di prova che ho cancellato dal router: è una voce rimasta nel suo database, da ripulire con un riavvio di `polad` (da tenere presente per il `pce-bridge`).
Durante l'osservazione: GOOSE `peer_alive: true`, `lab-config.js check` dell'Agentic IP Lab «allineato al piano», dashboard `health: ok`.

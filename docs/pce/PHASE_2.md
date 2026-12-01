# Fase 2 — TED via BGP-LS e percorsi dinamici

_1 dicembre 2026. Branch `feature/pce`._

**Esito: criteri soddisfatti, con tre patch locali a Pola e un limite noto sul numero di speaker BGP-LS.** Pola vede tutta la topologia (7 nodi, 16 link, SID, ritardo), calcola percorsi dinamici con metrica IGP, TE e delay, tutti e 7 i router sono PCC, e una policy dinamica **si ricalcola da sola** quando un link sul suo percorso cade.

## Architettura

```
7 router (PCC, PCEP :4189 dal system IP) ───────────────┐
dc1  ── BGP-LS (iBGP, famiglia link-state) ── GoBGP ── gRPC :50051 ── Pola (TED + PCE)
         192.168.90.11                          └─ stessa LAN 192.168.90.0/24 (bridge pce-sw)
```

- **GoBGP** (`smartgrid/gobgp:local`, v4.11.0, 192.168.90.11): un solo vicino, dc1. Compilato da `pce/gobgp/build-image.sh`.
- **dc1** esporta il database IS-IS TE in BGP-LS (`isis 1 database-export bgp-ls-identifier value 1`, `bgp link-state-route-export` e `link-state-route-import`, gruppo `PCE` con `family bgp-ls`).
- **PCC su tutti i 7 router** (`PCC_NODES` in `pce/build.py`), sessione dal system IP, `route-preference inband`, `lsp-template` PCE-initiated.
- `polad` e `gobgpd` girano dentro un ciclo di riavvio (`run.sh`): dopo una modifica a un file di configurazione basta terminare il processo, senza ricreare il container (ricrearlo farebbe perdere i collegamenti di containerlab).

## Criteri di accettazione

| Criterio | Esito | Prova |
|---|---|---|
| Pola vede 7 nodi, tutti i link, SID corretti | ✅ | `pola ted`: 7 nodi (dc1, dc2, SR1-ACC1/2, ACCESS1-1/2/3), SRGB 20000–40001, 16 link (8 × 2 direzioni), adj-SID e prefix-SID. SR1-ACC2 ha il SID 20004 |
| Policy dinamiche con metrica IGP e TE | ✅ | `dyn-a11-a13-igp` e `-te`: ACCESS1-1 → ACCESS1-3 = SID `20011, 20013` (via ACCESS1-2, L3+L4); `lsp-trace` conferma gli hop 100.10.0.2 → 100.10.0.3 |
| Policy dinamica con metrica delay | ✅ (con patch) | vedi problema 3 |
| 7 router come PCC | ✅ | `pola session`: 7 sessioni `up` |
| La policy si ricalcola da sola a link giù, sopra TI-LFA | ✅ (con patch) | timeline sotto |

### Timeline del guasto (L3, ACCESS1-1 ↔ ACCESS1-2, porta `1/1/c1/1` disabilitata)

| Tempo | Evento |
|---|---|
| t = 0 s | L3 giù. LSP `dyn-a11-a13-igp` su `20011 → 20013` (via ACCESS1-2) |
| t ≈ 2–23 s | TI-LFA e l'IGP proteggono il traffico: le node-SID seguono il percorso IGP (con L3 giù `lsp-trace` fa il giro lungo ACCESS1-1 → SR1-ACC1 → SR1-ACC2 → ACCESS1-3 → ACCESS1-2 → ACCESS1-3) |
| t ≈ 22 s | IS-IS a ACCESS1-2 scade (hold timer ~30 s: nel lab non c'è BFD e la veth non propaga la perdita di portante), dc1 ritira l'NLRI BGP-LS, GoBGP e Pola aggiornano il TED |
| t = 23 s | **Pola ricalcola: `20003 → 20004 → 20013`** (SR1-ACC1, SR1-ACC2, ACCESS1-3) e manda il PCUpdate. Il router mostra gli hop nuovi |
| t = 72 s | L3 di nuovo su |
| t = 84 s | Pola ricalcola e riporta l'LSP a `20011 → 20013` |

Il ricalcolo è sopra la protezione locale: TI-LFA (~35 ms) e l'IGP agiscono per primi; il PCE sostituisce poi il percorso con quello ottimo sulla topologia nuova. Il ritardo di ~22 s è quasi tutto il rilevamento IS-IS (senza BFD); Pola + GoBGP aggiungono circa 2–3 s (debounce di 2 s nella patch).

### Verifica da avvio pulito

Dopo il lavoro interattivo ho ricreato il lab con `bash pce/pce-up.sh` (nessun intervento manuale): 7 sessioni PCEP su, un solo peer BGP-LS (dc1, 53 NLRI), dc2 senza BGP-LS, TED di Pola con 7 nodi e 16 link (si completa circa 40 s dopo l'avvio dei router), le tre policy dinamiche create da zero sono Up (`20011 → 20013`, `lsp-trace` via ACCESS1-2), GOOSE `peer_alive: true`. Questo riavvio ha anche eliminato le LSP di prova rimaste sui router.

## Problemi trovati

1. **BGP-LS non partiva dal router.** Con `link-state-route-export true` e `database-export` la sessione era Established ma `0/0/0` NLRI. Serve **anche `link-state-route-import true`** (trovato da un esempio funzionante del blog di Karneliuk per SR OS, l'esportazione IS-IS passa dalla stessa funzione). Non servono policy di export né `igp-identifier`. Verificato togliendoli.
2. **Due speaker BGP-LS (dc1 e dc2) rompono il TED di Pola.** Ogni NLRI arriva in due copie e Pola scarta gli aggiornamenti: `invalid path length: expected 1 path`. Quindi **un solo speaker (dc1)**. dc2 non ha configurazione BGP-LS. Conseguenza: se dc1 cade, il TED non si aggiorna finché non si sposta lo speaker (da fare a mano; da risolvere in una fase successiva, per esempio con GoBGP che sceglie la path).
3. **La metrica `delay` non funzionava.** Pola legge `unidirectional_link_delay` (RFC 8571, TLV 1114, ritardo medio) mentre SR OS 25.10 con ritardo statico (`if-attribute delay static`) esporta solo min e max (TLV 1115, 300 µs per L1). Patch **0001**: se manca il medio usa la media di min e max. Con ritardo statico min = max.
4. **Pola non ricalcolava le policy dinamiche a ogni variazione di topologia.** Ricalcola solo alla prima sincronizzazione del TED e quando il PCC manda un report. Patch **0002**: dopo ogni aggiornamento del TED (accorpati in 2 s) ricalcola le policy dinamiche create dall'API e manda un PCUpdate solo se la segment list cambia. La patch **esclude** le LSP riportate dal PCC (per esempio quelle della teleprotezione, non delegate): il router le proteggerebbe con PCErr 19/1, ma non devono nemmeno essere toccate.
5. **Identificazione per colore.** SR OS non restituisce il colore nei report (Pola mostra `Color: 0`), quindi `pola sr-policy delete` (per colore e endpoint) non trova le policy e un nuovo `add` di una policy già esistente viene rifiutato dal router (PCErr 23/1). Per ripartire da zero serve cambiare nome o ricreare il lab. Il `pce-bridge` (Fase 3) dovrà tenere un suo registro delle policy per nome e PLSP-ID. Non ho provato `delete` con colore 0 perché potrebbe puntare a una LSP della teleprotezione.
6. **`state-timer` (180 s, `remove`).** Con la sessione PCEP di ACCESS1-1 giù per 200 s le tre LSP di prova sono rimaste. Non rimosse dal timer: da capire (o da accettare come stato da ripulire con un redeploy).
7. **Immagini senza `pkill`:** aggiunto `procps`.

## Patch a Pola

`pce/pola/patches/` (applicate da `pce/pola/build-image.sh` sul commit `9036708`, Pola MIT):

- `0001-delay-fallback-min-max.patch` — ritardo medio = media di min e max se manca il medio.
- `0002-recompute-dynamic-on-ted-change.patch` — ricalcolo delle policy dinamiche a ogni variazione del TED.

Sono candidate a una pull request verso `nttcom/pola`; fino ad allora il lab usa l'immagine locale `smartgrid/pola:local`. I test di Pola (`go test ./pkg/server/`) passano con le patch.

## Limiti e punti aperti

- Un solo speaker BGP-LS (problema 2).
- Il rilevamento di un guasto è lento (~22–30 s) perché mancano BFD e la propagazione della portante: per la demo conviene lanciare gli scenari con `admin-state disable` su **entrambi** i lati o aggiungere BFD (Fase 4).
- Pola raggiunge i router via dc1 (rotta statica): se dc1 cade cadono PCEP e BGP-LS.
- Le policy dinamiche create dall'API non sopravvivono a un riavvio di `polad`.
- La metrica `delay` usa la media di min e max: con ritardo dinamico (TWAMP-light) bisognerà verificare cosa annuncia SR-SIM.
- `link-state-route-import true` sul router fa anche importare NLRI link-state: con un solo vicino BGP-LS non ha effetto, ma andrà riconsiderato se si aggiungono altri speaker.

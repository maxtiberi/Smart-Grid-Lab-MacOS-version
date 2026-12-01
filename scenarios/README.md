# Scenari PCE

Quattro scenari che mostrano cosa aggiunge un PCE stateful a una rete già protetta da TI-LFA. Richiedono il lab avviato in variante PCE (`bash SMART-GRID-DEMO/pce/pce-up.sh`) e la dashboard in esecuzione.

| Scenario | Cosa mostra | Guasto |
|---|---|---|
| `low-latency` | Due LSP ACCESS1-1 → ACCESS1-3, una con metrica IGP e una con metrica di **ritardo**. Con il ritardo di L3 a 20 ms solo la seconda aggira il link | ritardo di L3 |
| `disjoint-1plus1` | Principale (via ACCESS1-2) e protezione (via SR1-ACC1 → SR1-ACC2) **senza link in comune** | link L3 giù |
| `symmetry` | Andata e ritorno sullo **stesso percorso** in senso opposto | nessuno |
| `failure-reopt` | LSP dinamica che viene **ricalcolata** al guasto di L3 e torna all'ottimo al ripristino, con la linea temporale | link L3 giù |

## Dalla dashboard

Apri `http://localhost:3000/pce.html`, sezione **Scenari**: scegli uno scenario, poi **1 · Applica**, **2 · Provoca il guasto**, **3 · Ripristina**. Le verifiche della fase si aggiornano da sole; la linea temporale mostra, in secondi dall'ultima azione, ogni cambio di LSP, link e nodo. **Reset** cancella le LSP dello scenario e toglie il guasto.

## Da riga di comando

```bash
python3 scenarios/run.py list
python3 scenarios/run.py run failure-reopt      # applica, guasto, ripristino, verifiche, pulizia
python3 scenarios/run.py run all
python3 scenarios/run.py run symmetry --keep    # lascia le LSP per guardarle nella dashboard
python3 scenarios/run.py reset all              # cancella le LSP degli scenari e toglie i guasti
```

Codice di uscita 0 solo se tutte le verifiche passano. `DASHBOARD_URL` cambia l'indirizzo del backend (default `http://localhost:3000`).

## Come sono fatti

- **`scenarios.json`**: definizioni. `policies` sono i corpi di `POST /api/pce/policies`; `faults` descrive come si provoca il guasto (porta giù su **entrambi** i lati con gNMI, oppure ritardo statico dell'interfaccia); `checks` sono verifiche dichiarative per fase (`path-via`, `disjoint`, `symmetric`, `state`). Per aggiungere uno scenario basta aggiungere una voce.
- **`SmartGrid-Nokia-Dashboard/scenarios.js`**: esegue passi e verifiche (`/api/pce/scenarios/...`), usa il pce-bridge per le LSP e gNMI per i guasti. Solo i guasti definiti nel JSON sono eseguibili.
- Le LSP degli scenari si chiamano `sc-*`; il reset non tocca altro (le LSP della teleprotezione restano fuori dal controllo del PCE).

## Cose da sapere

- I tempi di rilevamento dipendono da IS-IS (nel lab non c'è BFD): 11–30 s per il guasto con porta giù su entrambi i lati, a seconda del backoff dello SPF; il ritardo impiega 15–40 s a propagarsi via IS-IS e BGP-LS. Le verifiche attendono fino a 60–120 s.
- Durante il guasto l'IGP e TI-LFA proteggono per primi il traffico; il percorso «giro lungo» che compare per qualche secondo nella linea temporale è il percorso dell'IGP, prima che Pola ricalcoli. Per questo le verifiche chiedono anche che l'LSP **esca** dal nodo del vecchio percorso.
- Il guasto è una modifica di configurazione dei router (porta o ritardo): se si interrompe uno scenario a metà, usare **Reset** (o `run.py reset all`) per rimettere tutto a posto.

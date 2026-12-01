# Fase 4 — Scenari smart-grid

_1 dicembre 2026. Branch `feature/pce`._

**Esito: completata.** Quattro scenari eseguibili dalla dashboard (sezione «Scenari» di `pce.html`) e da riga di comando (`scenarios/run.py`), con verifiche automatiche, linea temporale e reset. Tutti passano sul lab da avvio pulito. Per farli funzionare in modo ripetibile è servita una quinta patch a Pola.

Guida d'uso: [scenarios/README.md](../../scenarios/README.md).

## Scenari

| Scenario | Policy | Guasto | Cosa si verifica |
|---|---|---|---|
| `low-latency` | ACCESS1-1 → ACCESS1-3 con metrica IGP e con metrica **delay** | ritardo di L3 da 600 µs a 20 ms (su entrambi i lati) | la LSP delay lascia ACCESS1-2 (passa da SR1-ACC1 → SR1-ACC2), quella IGP resta; al ripristino la delay torna |
| `disjoint-1plus1` | principale con waypoint ACCESS1-2, protezione con waypoint SR1-ACC1 e SR1-ACC2 | L3 giù | i due percorsi non hanno link in comune; al guasto la protezione non cambia; a guasto rientrato sono di nuovo disgiunti |
| `symmetry` | andata e ritorno con waypoint in ordine inverso | nessuno | il percorso di ritorno è l'inverso esatto di quello di andata |
| `failure-reopt` | una LSP dinamica IGP | L3 giù | la LSP esce da ACCESS1-2 e passa da SR1-ACC1 → SR1-ACC2; torna via ACCESS1-2 al ripristino; la linea temporale distingue il giro lungo dell'IGP dal ricalcolo di Pola |

La disgiunzione e la simmetria sono ottenute **per costruzione** con i waypoint (Pola non ha un vincolo di disgiunzione), e verificate sul percorso risultante.

## Come funziona

- `scenarios/scenarios.json`: definizioni dichiarative (policy, guasti, verifiche per fase).
- `SmartGrid-Nokia-Dashboard/scenarios.js` (nuovo, senza dipendenze): rotte `/api/pce/scenarios`, `.../{id}/apply|fault|restore|reset|status`. Applica le policy tramite il pce-bridge, provoca i guasti con gNMI (porta `admin-state` su **entrambi** i lati, oppure `if-attribute/delay/static` delle due interfacce) e valuta le verifiche. Solo i guasti presenti nel JSON sono eseguibili.
- `scenarios/run.py`: CLI che usa le stesse rotte. Stampa la linea temporale (ogni cambio di percorso o stato) e termina con codice 0 solo se tutte le verifiche passano.
- `pce.html`: schede degli scenari, pulsanti «1 · Applica», «2 · Provoca il guasto», «3 · Ripristina», «Reset», verifiche aggiornate ogni 1,5 s e linea temporale con gli eventi del bridge.

## Risultati misurati

| Misura | Valore |
|---|---|
| Guasto L3 (porta giù su entrambi i lati) → LSP ricalcolata | 11–30 s a seconda del backoff dello SPF di IS-IS (in sequenza di prove ravvicinate è più alto) |
| Ricalcolo di Pola dopo che il TED si aggiorna | ~2 s (debounce della patch 0002) |
| Ritardo di L3 a 20 ms → LSP delay spostata | 15–40 s (propagazione IS-IS + BGP-LS) |
| Ritardo ripristinato → LSP delay di ritorno | ~20 s |
| Ripristino della porta → LSP di ritorno | ~12–30 s |

Nella linea temporale del guasto si vedono due passi distinti: prima il giro lungo transitorio dell'IGP (`… → ACCESS1-3 → ACCESS1-2 → ACCESS1-3`, la segment list vecchia `20011 → 20013` instradata dal router), poi, ~2 s dopo, il percorso ricalcolato da Pola (`20003 → 20004 → 20013`). Per questo le verifiche chiedono anche che la LSP **esca** dal nodo del vecchio percorso: «passa da SR1-ACC1» da sola sarebbe soddisfatta già dal giro lungo.

## Problemi trovati

1. **Pola non toglieva dall'elenco le LSP cancellate.** SR OS conferma una rimozione con un report che ha LSP-ID 0; Pola scartava il report perché il suo LSP-ID memorizzato è più alto (`v.LSPID <= lspID`). Il router rimuoveva l'LSP, ma Pola la teneva «active» all'infinito e, peggio, il registro del bridge non corrispondeva più alla realtà. Patch **0005**: un report di rimozione con LSP-ID 0 è accettato. Visto solo ora perché finora avevo verificato la cancellazione soltanto sull'esito della chiamata, non sull'elenco dopo. (Le cancellazioni già provate in Fase 3 avevano lasciato voci fantasma in Pola; `pce-up.sh` le azzera.)
2. **Verifiche che passano troppo presto**: una verifica «passa da X» si soddisfa anche con il percorso transitorio dell'IGP; e una verifica «non cambia» si soddisfa subito, prima che il guasto abbia effetto. Corrette aggiungendo verifiche di esclusione («non passa più da Y») e, nel 1+1, la condizione che la principale sia stata colpita prima di controllare la protezione.
3. **Ritardo statico**: cambia l'attributo `if-attribute/delay/static` dell'interfaccia; SR OS lo ri-annuncia in IS-IS e arriva al TED di Pola come `delay` (la metrica si legge come media di min e max, patch 0001).
4. Il reset aspetta che le LSP spariscano dal router (richiede alcuni secondi): senza l'attesa lo scenario successivo trovava le LSP del precedente.

## Limiti

- Verifica visiva di `pce.html` non fatta (nessun browser nell'ambiente): provata la logica con un DOM simulato e le rotte reali.
- Il guasto è una modifica di configurazione dei router: se uno scenario si interrompe a metà serve «Reset» (o `run.py reset all`). Reset è idempotente.
- I tempi di rilevamento sono quelli di IS-IS senza BFD. Per una demo più rapida si può aggiungere BFD sui link (non fatto: tocca la configurazione dei router oltre il perimetro del PCE).
- Gli scenari presuppongono il lab in variante PCE con LSP `sc-*` non esistenti.
- La disgiunzione dipende dai waypoint scelti a mano: non è un vincolo del PCE.

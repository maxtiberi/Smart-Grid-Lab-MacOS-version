# Fase 5 — Documentazione, comandi rapidi, Codespaces

_1 dicembre 2026. Branch `feature/pce`._

**Esito: completata**, con una parte non verificabile da qui (Codespaces).

## Consegnato

| Cosa | Dove |
|---|---|
| Guida PCE (architettura, requisiti, avvio, uso, API, patch, limiti, problemi frequenti) e **sezione per gli studenti** con sei esercizi e le risposte attese | [README.md](README.md) |
| `Makefile` con `help`, `pce-images`, `pce-up`, `pce-down`, `pce-status`, `pce-test`, `pce-scenarios`, `pce-reset`, `dashboard` | `Makefile` |
| `pce/status.sh` (container, sessioni PCEP, TED, LSP; codice di uscita) e `pce/test.sh` (stato + protezione delle LSP dei router + uno scenario) | `SMART-GRID-DEMO/pce/` |
| Devcontainer: Node 20, Go, strumenti del lab (`setup.sh`), porte 3000 e 3100 inoltrate | `.devcontainer/` |
| Sezione 14 e albero delle cartelle nel README principale | `README.md` |

`make pce-status` e `make pce-test` provati sul lab acceso (7/7 sessioni, TED 7 nodi / 8 link, prova superata).

## Non verificato

- **Codespaces**: la configurazione è scritta ma non l'ho provata in un vero Codespace. Mancano per costruzione l'immagine dei router (`localhost/nokia/srsim:25.10.R1`) e la licenza Nokia, che vanno caricate a mano; la macchina da 4 CPU / 16 GB potrebbe essere stretta per 7 router. `setup.sh` installa gnmic con lo script ufficiale e `npm install` della dashboard: non provato.
- **arm64**: `build-image.sh` lo prevede, mai eseguito.
- **Vista nel browser**: come nelle fasi 3 e 4, provata la logica, non il rendering.
- Gli esercizi per gli studenti: i comandi sono quelli provati nelle fasi precedenti, ma gli esercizi non sono stati svolti da uno studente; le «risposte attese» vengono dalle misure delle fasi 2–4.

## Chiusura del progetto

Fasi 0–5 completate. Punti aperti da valutare (riassunti in [README.md §8](README.md#8-limiti-noti)): BFD per ridurre il tempo di rilevamento, un secondo speaker BGP-LS e una rotta ridondante verso Pola, pull request delle cinque patch a Pola, vincoli di disgiunzione e simmetria nel PCE.

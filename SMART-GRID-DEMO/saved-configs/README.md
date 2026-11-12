# Configurazioni salvate dei router

Copia dei `config.cfg` dei sette router SR-SIM del lab `Smart-Grid`, presa da
`clab-Smart-Grid/<router>/A/config/cf3/config.cfg` (cartella rigenerata da containerlab, non versionata).
Stato del 12 novembre 2026 (dc1 e dc2: ultimo salvataggio del 6 novembre).

Contengono solo credenziali di laboratorio in forma di hash (bcrypt / hash2). Non rendere pubblico il repository
senza averle riviste.

## Avvio su un altro server
`network.yaml` indica per ogni router `startup-config: saved-configs/<router>.cfg`: containerlab copia il file come
`config.cfg` del router e questo parte con la configurazione salvata (verificato: configurazione identica al lab in funzione).
Dopo ogni modifica che vuoi conservare, salva sul router e ricopia
`clab-Smart-Grid/<router>/A/config/cf3/config.cfg` in questa cartella prima del commit.

# Makefile — comandi di uso comune del laboratorio (variante con PCE).  `make` o `make help` per l'elenco.
SHELL := /bin/bash
DEMO  := SMART-GRID-DEMO

.DEFAULT_GOAL := help
.PHONY: help lab pce-images pce-up pce-down pce-status pce-test pce-scenarios pce-reset services-check services-apply dashboard test

help: ## elenco dei comandi
	@grep -E '^[a-zA-Z0-9_-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  make %-18s %s\n", $$1, $$2}'

lab: ## menu interattivo: sceglie e avvia il lab (standard, con PCE, con PCE + VLAN 200)
	@./lab.sh

pce-images: ## compila le immagini locali di Pola (con le patch e il pce-bridge) e di GoBGP
	bash $(DEMO)/pce/pola/build-image.sh
	bash $(DEMO)/pce/gobgp/build-image.sh

pce-up: ## ricrea il lab nella variante con PCE (distrugge e riavvia i router: alcuni minuti)
	bash $(DEMO)/pce/pce-up.sh

pce-down: ## torna al lab senza PCE (network.yaml)
	bash $(DEMO)/pce/pce-down.sh

pce-status: ## stato di container, sessioni PCEP, TED e LSP
	@bash $(DEMO)/pce/status.sh

pce-test: ## prova di fumo: stato + protezione delle LSP dei router + scenario "symmetry"
	@bash $(DEMO)/pce/test.sh

pce-scenarios: ## esegue i quattro scenari con le verifiche (circa 6 minuti)
	python3 scenarios/run.py run all

pce-reset: ## cancella le LSP degli scenari e toglie i guasti iniettati
	python3 scenarios/run.py reset all

services-check: ## servizi L2 del registro (services/): anteprima e validate sui router, senza modificarli
	node SmartGrid-Nokia-Dashboard/services.js check

services-apply: ## riapplica ai router e agli RTU tutti i servizi L2 del registro (services/)
	node SmartGrid-Nokia-Dashboard/services.js apply-all

dashboard: ## avvia dashboard (3000) e Agentic IP Lab (3100) in primo piano
	bash start-all.sh

test: ## test e controlli che non richiedono il lab (gli stessi della CI su GitHub)
	node --test SmartGrid-Nokia-Dashboard/test/*.test.js
	for f in SmartGrid-Nokia-Dashboard/*.js SmartGrid-Nokia-Dashboard/lib/*.js; do node --check "$$f" || exit 1; done
	git ls-files '*.py' | xargs python3 -c 'import sys; [compile(open(f).read(), f, "exec") for f in sys.argv[1:]]'

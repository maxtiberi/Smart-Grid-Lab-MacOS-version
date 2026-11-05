#!/usr/bin/env node
'use strict';
// Confronta config.json con la topologia reale del lab (network.yaml): nodi, IP di management, link, attacchi degli host.
//   node bin/check-lab.js [network.yaml]     esce con 1 se ci sono differenze
//   node bin/check-lab.js --snapshot         aggiorna tests/fixtures/smart-grid.topology.json (usato dai test se il lab non c'è)
const fs = require('fs'), path = require('path');
const cfg = require('../config.json'), T = require('../lib/labtopology');
const arg = process.argv[2];
const file = arg && arg !== '--snapshot' ? arg : process.env.LAB_TOPOLOGY || T.resolveFile(cfg.lab.topologyFile);
if (!fs.existsSync(file)) { console.error(`network.yaml non trovato: ${file}`); process.exit(2); }
const lab = T.load(file);
if (arg === '--snapshot') { fs.writeFileSync(T.fixture, JSON.stringify(lab, null, 1) + '\n'); console.log(`Snapshot scritto: ${T.fixture}`); process.exit(0); }
const d = require('../lib/labdiff').diff(cfg, lab);
console.log(`Lab: ${file}\n  router ${lab.routers.length}, link router-router ${lab.links.length}, attacchi host ${lab.hostLinks.length}`);
if (!d.length) console.log('✔ config.json è allineato alla topologia del lab'); else { d.forEach((x) => console.log('✘', x)); process.exit(1); }

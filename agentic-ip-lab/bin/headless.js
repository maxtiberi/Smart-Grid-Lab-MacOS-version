#!/usr/bin/env node
'use strict';
// Esegue uno scenario senza server e stampa il ragionamento dell'agente: node bin/headless.js <scenario> [observe|propose|auto]
// Gli scenari sono quelli di config.json (sezione "scenarios"): degrade, cut, bad_change, burst, node.
const { Lab } = require('../lib/lab'); const cfg = require('../config.json');
const name = process.argv[2] || 'degrade', lvl = process.argv[3] || 'auto';
const sc = cfg.scenarios.find((x) => x.id === name);
if (!sc) { console.error(`Scenario sconosciuto «${name}». Disponibili: ${cfg.scenarios.map((x) => x.id).join(', ')}`); process.exit(1); }
(async () => {
  const lab = new Lab(cfg); lab.agent.setAutonomy(lvl); lab.inject(sc.type, sc.target, sc.params); let shown = 0;
  console.log(`# ${sc.name} (${sc.type} ${sc.target}) — autonomia «${lvl}»`);
  for (let i = 0; i < 120; i++) {
    lab.tick(); let g = 0; while (await lab.agent.advance() && g++ < 30);
    const inc = lab.agent.incidents[0];
    if (inc) { for (; shown < inc.steps.length; shown++) { const s = inc.steps[shown]; console.log(`[t=${String(s.t).padStart(3)}s] ${s.title}: ${s.detail}`); } if (inc.status === 'awaiting_approval') { console.log('→ (headless) approvo automaticamente'); lab.agent.approve('cli'); } if (['resolved', 'escalated'].includes(inc.status)) { console.log(`\nEsito: ${inc.status}`); break; } }
  }
})();

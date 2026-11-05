#!/usr/bin/env node
'use strict';
// Riporta il lab Smart-Grid a come era prima dei guasti iniettati dall'Agentic IP Lab (porte, metriche IS-IS, perdite netem, iperf).
//   node bin/restore-lab.js           annulla ciò che il driver ha registrato in .lab-state.json
//   node bin/restore-lab.js --force   riporta a default TUTTE le porte/metriche/interfacce della config (ignora il file di stato)
const cfg = require('../config.json'), drv = require('../lib/drivers/clab').create(cfg);
(async () => {
  await drv.init();
  if (process.argv.includes('--force')) await drv.forceClean(); else await drv.shutdown();
  const st = drv.status();
  for (const e of st.log.slice().reverse()) console.log(`${e.ok ? '✔' : '✘'} ${e.what}${e.ok ? '' : ' — ' + e.detail}`);
  console.log(st.errors ? `\n${st.errors} errori: ${st.lastError}` : '\nLab ripristinato.'); process.exit(st.errors ? 1 : 0);
})();

'use strict';
// Carica agentic-ip-lab/.env (righe CHIAVE=valore, # per i commenti) nell'ambiente, senza sovrascrivere le variabili già impostate
// nella shell. Così indirizzi, porte, proxy e chiavi restano fuori dal codice (il file .env non va su GitHub: vedi .env.example).
const fs = require('fs'), path = require('path');
try {
  for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !/^\s*#/.test(line) && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch (e) { /* nessun .env: si usano le variabili della shell e i default */ }

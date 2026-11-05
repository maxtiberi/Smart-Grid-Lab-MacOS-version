#!/usr/bin/env node
'use strict';
// CLI: controlla il lab via REST. Esempi:
//   node bin/lab.js status | inject link_degrade L3 | clear link_degrade L3 | autonomy auto | approve | reject | reset | watch | tools | mcp get_alarms
require('../lib/env');
const base = process.env.LAB_URL || `http://${process.env.HOST || '127.0.0.1'}:${process.env.PORT || 3100}`; // stesso default di server.js
const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return r.json(); };
const [cmd, a, b] = process.argv.slice(2);
const icon = { running: '⏳', awaiting_approval: '✋', resolved: '✅', escalated: '⚠️' };
function printAgent(ag) { for (const i of ag.incidents.slice(0, 3).reverse()) { console.log(`\n${icon[i.status] || ''} ${i.id} ${i.title} [${i.status}] ticket ${i.ticket}`); for (const s of i.steps) console.log(`  ${String(s.n).padStart(2)}. [t=${s.t}s] ${s.title}: ${s.detail}`); } }
(async () => {
  try {
    if (cmd === 'status') { const s = await call('GET', '/api/state'); console.log(`t=${s.t}s  allarmi attivi: ${s.activeAlarms}  guasti: ${s.faults.map((f) => f.type + ':' + f.target).join(', ') || 'nessuno'}`); for (const v of s.services) console.log(`${v.up ? (v.violations.length ? '🟠' : '🟢') : '🔴'} ${v.id.padEnd(8)} ${String(v.latency).padStart(6)} ms (SLA ${v.sla})  ${v.protected ? 'protetto' : 'NON protetto'}  disruption ${v.disruptionMs} ms  ${v.path ? v.path.join('>') : '-'}`); }
    else if (cmd === 'inject') console.log(await call('POST', '/api/inject', { type: a, target: b }));
    else if (cmd === 'clear') console.log(await call('POST', '/api/clear', { type: a, target: b }));
    else if (cmd === 'autonomy') console.log(await call('POST', '/api/autonomy', { level: a }));
    else if (cmd === 'approve') console.log(await call('POST', '/api/approve', {}));
    else if (cmd === 'reject') console.log(await call('POST', '/api/reject', {}));
    else if (cmd === 'reset') console.log(await call('POST', '/api/reset', {}));
    else if (cmd === 'agent') printAgent(await call('GET', '/api/agent'));
    else if (cmd === 'tools') for (const t of await call('GET', '/api/tools')) console.log(`${t.write ? '✎' : '👁'} ${t.name.padEnd(18)} ${t.description}`);
    else if (cmd === 'mcp') console.log(JSON.stringify(await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: a, arguments: b ? JSON.parse(b) : {} } }), null, 1));
    else if (cmd === 'watch') { let last = ''; setInterval(async () => { const ag = await call('GET', '/api/agent'); const out = JSON.stringify(ag.incidents.map((i) => [i.id, i.status, i.steps.length])); if (out !== last) { last = out; console.clear(); printAgent(ag); } }, 800); return; }
    else console.log('uso: status | inject <tipo> <target> | clear <tipo> <target> | autonomy observe|propose|auto | approve | reject | reset | agent | watch | tools | mcp <tool> [json]\ntipi guasto: link_down, link_degrade, node_down, congestion, bad_change');
  } catch (e) { console.error('Server non raggiungibile (avvia: node server.js):', e.message); process.exit(1); }
})();

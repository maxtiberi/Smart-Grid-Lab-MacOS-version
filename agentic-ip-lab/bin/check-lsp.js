#!/usr/bin/env node
'use strict';
// Controllo in SOLA LETTURA: confronta gli LSP pre-configurati assunti dal simulatore (config.json → lsps) con la configurazione viva
// dei router (gNMI get). Non modifica nulla. Segnala ciò che manca e stampa i comandi MD-CLI per crearlo.
const { execFile } = require('child_process');
const cfg = require('../config.json'), env = process.env;
const gnmic = env.GNMIC_BIN || '/usr/local/bin/gnmic', user = env.SROS_USER || 'admin', pass = env.SROS_PASS || 'NokiaSros1!';
const node = (id) => cfg.nodes.find((n) => n.id === id);
const get = (n, path) => new Promise((ok) => execFile(gnmic, ['-a', `${node(n).mgmt}:57400`, '-u', user, '-p', pass, '--insecure', '-e', 'json_ietf', 'get', '--path', path, '--format', 'flat'],
  { timeout: 20000, maxBuffer: 1 << 20 }, (e, out) => ok(e ? null : String(out))));
const leaf = (txt, re) => { const m = (txt || '').match(re); return m ? m[1].trim() : null; };

(async () => {
  let bad = 0; const fix = [];
  for (const l of cfg.lsps || []) for (const e of l.ends) {
    const peer = l.ends.find((x) => x !== e), n = e.node;
    const say = (ok, msg) => { console.log(`${ok ? '  ok ' : ' !!  '} ${n}: ${msg}`); if (!ok) bad++; };
    const sdp = await get(n, `/configure/service/sdp[sdp-id=${l.sdp}]`);
    if (sdp === null) { say(false, 'router non raggiungibile via gNMI'); continue; }
    const sr = leaf(sdp, /sr-isis:\s*(\w+)/), bound = [...sdp.matchAll(/lsp\[lsp-name=([^\]]+)\]/g)].map((m) => m[1]);
    console.log(`     ${n}: SDP ${l.sdp} sr-isis=${sr}, lsp legati: ${bound.length ? [...new Set(bound)].join(', ') : 'nessuno'}`);
    const lsp = await get(n, `/configure/router[router-name=Base]/mpls/lsp[lsp-name=${e.lsp}]`);
    say(!!lsp && /lsp-name:\s*\S/.test(lsp), `LSP «${e.lsp}» ${lsp && /lsp-name:\s*\S/.test(lsp) ? 'presente' : 'ASSENTE'}`);
    for (const role of ['primary', 'secondary']) {
      const sp = e[role]; if (!sp) continue;
      const path = await get(n, `/configure/router[router-name=Base]/mpls/path[path-name=${sp.name}]`), has = !!path && /path-name:\s*\S/.test(path);
      const hops = [...(path || '').matchAll(/hop\.\d+\/ip-address:\s*([\d.]+)/g)].map((m) => m[1]), want = (sp.via || []).map((v) => node(v).sys);
      const same = has && hops.join() === want.join();
      say(same, `${role} «${sp.name}»: ${has ? `hop [${hops.join(', ') || 'nessuno (CSPF libero)'}]` : 'ASSENTE'}, atteso [${want.join(', ') || 'nessuno'}]${sp.planned ? ' (da creare)' : ''}${lsp && new RegExp(`${role}[^\\n]*path-name:\\s*${sp.name}`).test(lsp) ? '' : ' — non collegato all\'LSP'}`);
      if (!same && want.length) fix.push(`# ${n}: ${role} ${sp.name}\n${[`/configure router "Base" mpls path "${sp.name}" admin-state enable`, ...want.map((ip, i) => `/configure router "Base" mpls path "${sp.name}" hop ${i + 1} ip-address ${ip} type strict`),
        `/configure router "Base" mpls lsp "${e.lsp}" ${role} "${sp.name}" admin-state enable`, ...(role === 'secondary' ? [`/configure router "Base" mpls lsp "${e.lsp}" secondary "${sp.name}" standby true`] : []), '/commit'].join('\n')}`);
    }
  }
  console.log(bad ? `\n${bad} differenze. Comandi MD-CLI (da eseguire nella sessione del router, poi «commit»):\n\n${fix.join('\n\n')}` : '\nLSP coerenti con il simulatore.');
  process.exit(bad ? 1 : 0);
})();

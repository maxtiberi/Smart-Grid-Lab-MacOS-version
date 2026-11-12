#!/usr/bin/env node
'use strict';
// Configurazione del lab Smart-Grid per Flex-Algo, LSP SR-TE e SDP 100, generata da config.json (unica fonte di verità).
//
//   node bin/lab-config.js plan [--only ROUTER]         # mostra cosa verrebbe configurato (gNMI) — non tocca nulla
//   node bin/lab-config.js mdcli [--only ROUTER]        # stesso piano come comandi MD-CLI da incollare (poi «commit»)
//   node bin/lab-config.js check                        # confronta il lab vivo con il piano (SOLA LETTURA)
//   node bin/lab-config.js apply --phase foundation|lsp|sdp [--only ROUTER] --yes
//   node bin/lab-config.js rollback --phase sdp|lsp|foundation --yes
//
// Fasi, da applicare nell'ordine:
//   foundation  Flex-Algo 128 su TUTTI i router (+ IS-IS TE: advertise-delay, senza cui il CSPF a ritardo non trova percorsi): admin-group high-jitter, definizione (metrica delay, esclude high-jitter), partecipazione IS-IS,
//               SID Flex-Algo di nodo e ritardo statico (µs) di ogni interfaccia di link.
//   lsp         ACCESS1-1 e ACCESS1-3: LSP SR-TE con percorso primario dinamico (path senza hop, metric-type delay, CSPF sul ritardo) e standby statico.
//   sdp         SDP 100 legato all'LSP su entrambi i PE (sr-isis false + lsp in UNA richiesta atomica). Solo se l'LSP è operativo (oper-state up).
// Le cancellazioni si applicano solo se l'elemento esiste (idempotente). Senza --yes nessuna fase viene applicata. Tutto si annulla con «rollback» (l'SDP torna su sr-isis). Non si esegue mai «admin save».
const { execFile } = require('child_process');
const cfg = require('../config.json'), env = process.env;
const gnmic = env.GNMIC_BIN || '/usr/local/bin/gnmic', user = env.SROS_USER || 'admin', pass = env.SROS_PASS || 'NokiaSros1!';
const fa = cfg.flexalgo, node = (id) => cfg.nodes.find((n) => n.id === id), BASE = '/configure/router[router-name=Base]';
const lsp = (cfg.lsps || [])[0];

// ---- piano: per ogni fase e router, aggiornamenti [percorso, valore] e cancellazioni -------------------------------------------------
function foundation(n) {
  const u = [], d = [], ro = '/configure/routing-options', isis = `${BASE}/isis[isis-instance=1]`;
  u.push([`${ro}/if-attribute/admin-group[group-name=${fa.excludeAdminGroup}]/value`, 1]);
  const fad = `${ro}/flexible-algorithm-definitions/flex-algo[flex-algo-name=${fa.name}]`;
  u.push([`${fad}/admin-state`, 'enable'], [`${fad}/metric-type`, fa.metric], [`${fad}/exclude/admin-group[group-name=${fa.excludeAdminGroup}]/group-name`, fa.excludeAdminGroup]);
  // IS-IS deve ANNUNCIARE il ritardo dei link nel database TE, su tutti i router: il CSPF a ritardo minimo scarta i link senza ritardo annunciato
  u.push([`${isis}/traffic-engineering`, true], [`${isis}/traffic-engineering-options/advertise-delay`, true], [`${isis}/traffic-engineering-options/application-link-attributes/legacy`, true]);
  u.push([`${isis}/flexible-algorithms/admin-state`, 'enable'], [`${isis}/flexible-algorithms/flex-algo[flex-algo-id=${fa.id}]/participate`, true], [`${isis}/flexible-algorithms/flex-algo[flex-algo-id=${fa.id}]/advertise`, fa.name]);
  u.push([`${isis}/interface[interface-name=system]/flex-algo[flex-algo-id=${fa.id}]/ipv4-node-sid/label`, J(node(n).fasid)]);
  for (const l of cfg.links) for (const [r, i] of [[l.a, l.ifA], [l.b, l.ifB]]) if (r === n) {
    u.push([`${BASE}/interface[interface-name=${i}]/if-attribute/delay/static`, Math.round(l.delay * 1000)]);
    // il CSPF degli LSP SR-TE usa SOLO i link abilitati sia in mpls sia in rsvp: senza, l'alternativa via SR1-ACC1/2 non è calcolabile (no-cspf-route)
    u.push([`${BASE}/mpls/interface[interface-name=${i}]/admin-state`, 'enable'], [`${BASE}/rsvp/interface[interface-name=${i}]/admin-state`, 'enable']);
    d.push(`${isis}/interface[interface-name=${i}]/level[level-number=2]/metric`);   // metriche IS-IS residue (es. 500 lasciate da un drenaggio): con metric-type igp falserebbero il percorso dell'LSP
  }
  return { u, d };
}
function lspPhase(n) {
  const e = lsp && lsp.ends.find((x) => x.node === n); if (!e) return null;
  const L = `${BASE}/mpls/lsp[lsp-name=${e.lsp}]`, u = [], d = [], pn = e.primary.name;
  u.push([`${BASE}/mpls/path[path-name=${pn}]/admin-state`, 'enable'], [`${L}/metric-type`, 'delay'], [`${L}/path-computation-method`, 'local-cspf']);
  if (e.legacyPrimary && e.legacyPrimary !== pn) d.push(`${L}/primary[path-name=${e.legacyPrimary}]`);
  u.push([`${L}/primary[path-name=${pn}]/admin-state`, 'enable']);
  const s = e.secondary;
  if (s) {
    u.push([`${BASE}/mpls/path[path-name=${s.name}]/admin-state`, 'enable']);
    (s.via || []).forEach((v, i) => u.push([`${BASE}/mpls/path[path-name=${s.name}]/hop[hop-index=${i + 1}]/ip-address`, node(v).sys], [`${BASE}/mpls/path[path-name=${s.name}]/hop[hop-index=${i + 1}]/type`, s.hopType || 'strict']));
    u.push([`${L}/secondary[path-name=${s.name}]/admin-state`, 'enable'], [`${L}/secondary[path-name=${s.name}]/standby`, true]);
  }
  return { u, d };
}
// p2p: le interfacce IS-IS di link Ethernet nascono «broadcast» (pseudonodi/DIS): nel database TE il ritardo c'è solo sul tratto router→pseudonodo, quindi il
// CSPF a ritardo (e il Flex-Algo delay) non somma un percorso valido (metrica 16777215). Con point-to-point ogni link router→router porta il suo ritardo.
// ATTENZIONE: le due estremità di un link devono avere lo stesso tipo, altrimenti l'adiacenza cade: applicare a tutti i router di seguito.
function p2pPhase(n) {
  const isis = `${BASE}/isis[isis-instance=1]`, u = [];
  for (const l of cfg.links) for (const [r, i] of [[l.a, l.ifA], [l.b, l.ifB]]) if (r === n) u.push([`${isis}/interface[interface-name=${i}]/interface-type`, 'point-to-point']);
  return { u, d: [] };
}
// trigger: un LSP SR-TE su SR OS non si ricalcola da solo quando cambia il ritardo. Limite di ritardo sul primario (µs): se il percorso lo supera viene invalidato e
// ricalcolato; resignal-on-igp-event ricalcola sugli eventi IGP. SOLO dopo p2p + foundation: senza ritardi validi il limite fa cadere l'LSP (delayMetricLimitExceeded).
function triggerPhase(n) {
  const e = lsp && lsp.ends.find((x) => x.node === n); if (!e) return null; const u = [];
  if (e.primary.delayLimitMs) u.push([`${BASE}/mpls/lsp[lsp-name=${e.lsp}]/primary[path-name=${e.primary.name}]/delay-metric-limit`, Math.round(e.primary.delayLimitMs * 1000)]);
  if (lsp.resignalOnIgpEvent) u.push([`${BASE}/mpls/sr-te-resignal/resignal-on-igp-event`, true]);
  return { u, d: [] };
}
function sdpPhase(n) {
  const e = lsp && lsp.ends.find((x) => x.node === n); if (!e) return null;
  return { u: [[`/configure/service/sdp[sdp-id=${lsp.sdp}]/sr-isis`, false], [`/configure/service/sdp[sdp-id=${lsp.sdp}]/lsp[lsp-name=${e.lsp}]/lsp-name`, e.lsp]], d: [] };
}
const PHASES = { p2p: p2pPhase, foundation, lsp: lspPhase, sdp: sdpPhase, trigger: triggerPhase };
// Annullamento: dalla fase più esterna. L'SDP torna su sr-isis, l'LSP al percorso precedente; della base si tolgono SID, ritardi e admin-group
// (la definizione del Flex-Algo e la partecipazione IS-IS, già presenti sui router di accesso, restano).
function undo(phase, n) {
  if (phase === 'trigger') { const e = lsp && lsp.ends.find((x) => x.node === n); return e ? { u: [], d: [`${BASE}/mpls/lsp[lsp-name=${e.lsp}]/primary[path-name=${e.primary.name}]/delay-metric-limit`, `${BASE}/mpls/sr-te-resignal/resignal-on-igp-event`] } : null; }
  if (phase === 'p2p') return { u: [], d: cfg.links.flatMap((l) => [[l.a, l.ifA], [l.b, l.ifB]]).filter(([r]) => r === n).map(([, i]) => `${BASE}/isis[isis-instance=1]/interface[interface-name=${i}]/interface-type`) };
  if (phase === 'sdp') { const e = lsp && lsp.ends.find((x) => x.node === n); return e ? { u: [[`/configure/service/sdp[sdp-id=${lsp.sdp}]/sr-isis`, true]], d: [`/configure/service/sdp[sdp-id=${lsp.sdp}]/lsp[lsp-name=${e.lsp}]`] } : null; }
  if (phase === 'lsp') {
    const e = lsp && lsp.ends.find((x) => x.node === n); if (!e) return null; const L = `${BASE}/mpls/lsp[lsp-name=${e.lsp}]`, u = [], d = [`${L}/primary[path-name=${e.primary.name}]`, `${L}/metric-type`, `${L}/primary[path-name=${e.primary.name}]/delay-metric-limit`, `${BASE}/mpls/path[path-name=${e.primary.name}]`];
    if (e.legacyPrimary) u.push([`${L}/primary[path-name=${e.legacyPrimary}]/admin-state`, 'enable']);
    if (e.secondary && e.secondary.created) d.push(`${L}/secondary[path-name=${e.secondary.name}]`, `${BASE}/mpls/path[path-name=${e.secondary.name}]`);
    return { u, d };
  }
  const f = foundation(n), isis = `${BASE}/isis[isis-instance=1]`;
  return { u: [], d: [`${isis}/interface[interface-name=system]/flex-algo[flex-algo-id=${fa.id}]`, ...f.u.filter(([p]) => /if-attribute\/delay\/static$/.test(p)).map(([p]) => p.replace(/\/delay\/static$/, '/delay')), '/configure/routing-options/if-attribute/admin-group[group-name=' + fa.excludeAdminGroup + ']'] };
}

// ---- esecuzione ----------------------------------------------------------------------------------------------------------------------
const args = process.argv.slice(2), cmd = args[0] || 'plan', opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const only = opt('--only'), yes = args.includes('--yes'), phaseArg = opt('--phase');
const routers = () => cfg.nodes.map((n) => n.id).filter((id) => !only || id === only);
const G = (n, ...rest) => ['-a', `${node(n).mgmt}:57400`, '-u', user, '-p', pass, '--insecure', '-e', 'json_ietf', ...rest];
// Accesso ai router: dall'host o con docker exec (macOS/OrbStack) — vedi lib/netaccess.js
const NET = require('../lib/netaccess').create({ gnmic, pass, env, conf: (cfg.lab || {}).networkAccess || {} });
const rawExec = (cmd2, a) => new Promise((ok) => execFile(cmd2, a, { timeout: 30000, maxBuffer: 1 << 20 }, (e, out, err) => ok({ ok: !e, out: String(out || ''), err: e ? String(err || e.message).trim() : '' })));
const run = (cmd2, a) => { const t = NET.translate(cmd2, a); return rawExec(t[0], t[1]); };
// In JSON IETF i tipi int64/uint64 viaggiano come STRINGA (es. l'etichetta del SID, int64): { j: '"21001"' } la invia tra virgolette; gli altri numeri restano numeri.
const J = (x) => ({ j: JSON.stringify(String(x)) });
const val = (v) => (v && v.j ? v.j : typeof v === 'string' ? v : JSON.stringify(v));
const disp = (v) => (v && v.j ? JSON.parse(v.j) : val(v));
const setArgs = (n, p) => G(n, 'set', ...p.u.flatMap(([k, v]) => ['--update-path', k, '--update-value', val(v)]), ...p.d.flatMap((k) => ['--delete', k]));
// percorso gNMI → MD-CLI: /a/b[k=v]/c  →  a b "v" c
const md = (path, v) => '/configure ' + path.replace(/^\/configure\//, '').split('/').map((seg) => { const m = seg.match(/^([^[]+)\[([^=]+)=(.+)\]$/); if (!m) return seg; return /^\d+$/.test(m[3]) ? `${m[1]} ${m[3]}` : `${m[1]} "${m[3]}"`; }).join(' ') + (v === undefined ? '' : ` ${typeof v === 'string' && !/^[a-z0-9-]+$/.test(v) ? `"${v}"` : v}`);
const phaseList = () => (phaseArg ? [phaseArg] : Object.keys(PHASES));

async function main() {
  if (['check', 'apply', 'rollback'].includes(cmd)) await NET.detect(rawExec, G(cfg.nodes[0].id, 'get', '--path', '/state/system/oper-name', '--format', 'flat'));
  if (!['plan', 'mdcli', 'check', 'apply', 'rollback'].includes(cmd)) { console.error('uso: plan | mdcli | check | apply --phase … --yes | rollback --phase … --yes'); process.exit(2); }
  if ((cmd === 'apply' || cmd === 'rollback') && !PHASES[phaseArg]) { console.error('indica --phase foundation|lsp|sdp'); process.exit(2); }
  if (cmd === 'plan' || cmd === 'mdcli') {
    for (const ph of phaseList()) for (const n of routers()) {
      const p = PHASES[ph](n); if (!p) continue;
      console.log(`\n# fase ${ph} — ${n} (${node(n).mgmt})`);
      if (cmd === 'plan') { for (const [k, v] of p.u) console.log(`  set    ${k} = ${disp(v)}`); for (const k of p.d) console.log(`  delete ${k}`); }
      else { for (const k of p.d) console.log(`delete ${md(k)}`); for (const [k, v] of p.u) console.log(md(k, v && v.j ? disp(v) : v)); console.log('commit'); }
    }
    console.log('\nNessuna modifica eseguita. Per applicare: node bin/lab-config.js apply --phase <fase> --yes (nell\'ordine foundation → lsp → sdp).'); return;
  }
  if (cmd === 'check') {
    let diff = 0;
    for (const ph of phaseList()) for (const n of routers()) {
      const p = PHASES[ph](n); if (!p) continue; let miss = 0;
      for (const [k, v] of p.u) { const r = await run(gnmic, G(n, 'get', '--path', k, '--format', 'flat')); const m = r.out.match(/:\s*([^\n]+)\n/); const got = r.ok && m ? m[1].trim() : null; if (got === null || got === '{}' || got !== disp(v)) { miss++; console.log(`  ${ph.padEnd(10)} ${n.padEnd(10)} ${got === null || got === '{}' ? 'MANCA ' : 'DIVERSO'} ${k.replace(/^\/configure\//, '')} (atteso ${disp(v)}${got && got !== '{}' ? `, trovato ${got}` : ''})`); } }
      for (const k of p.d) { const r = await run(gnmic, G(n, 'get', '--path', k, '--format', 'flat')); if (r.ok && /:\s*\S/.test(r.out) && !/:\s*\{\}\s*$/m.test(r.out)) { miss++; console.log(`  ${ph.padEnd(10)} ${n.padEnd(10)} DA TOGLIERE ${k.replace(/^\/configure\//, '')}`); } }
      if (!miss) console.log(`  ${ph.padEnd(10)} ${n.padEnd(10)} ok`); diff += miss;
    }
    console.log(diff ? `\n${diff} differenze rispetto al piano (sola lettura: nulla è stato modificato).` : '\nIl lab è allineato al piano.'); process.exit(diff ? 1 : 0);
  }
  // apply / rollback
  if (cmd === 'apply' && yes && ['lsp', 'sdp', 'trigger'].includes(phaseArg)) {            // un LSP a ritardo minimo senza ritardi statici non ha percorso: l'SDP andrebbe giù
    const miss = [];
    for (const n of cfg.nodes.map((x) => x.id)) for (const [k] of p2pPhase(n).u) { const r = await run(gnmic, G(n, 'get', '--path', k, '--format', 'flat')); if (!/point-to-point/.test(r.out)) miss.push(`${n}: ${k.replace(/^.*interface-name=/, '').replace(']/interface-type', '')} non è point-to-point`); }
    if (miss.length) { console.error(`STOP: le interfacce IS-IS dei link sono ancora «broadcast» (${miss.length}, es. ${miss.slice(0, 2).join('; ')}). Con i pseudonodi il ritardo nel database TE è incompleto e il CSPF a ritardo non trova percorsi validi (oper-metric 16777215). Applica prima: node bin/lab-config.js apply --phase p2p --yes (su tutti i router di seguito)`); process.exit(1); }
    for (const n of cfg.nodes.map((x) => x.id)) for (const [k] of foundation(n).u.filter(([p]) => /if-attribute\/delay\/static$|(?:mpls|rsvp)\/interface\[[^\]]+\]\/admin-state$|traffic-engineering-options\/advertise-delay$|flexible-algorithms\/flex-algo\[flex-algo-id=\d+\]\/participate$/.test(p))) {
      const r = await run(gnmic, G(n, 'get', '--path', k, '--format', 'flat')); if (!(r.ok && /:\s*[^\s{]/.test(r.out))) miss.push(`${n}: ${k.replace(/^.*\//, '')}`);
    }
    if (miss.length) { console.error(`STOP: la fase foundation non è completa (${miss.length} elementi mancanti, es. ${miss.slice(0, 3).join('; ')}). Con metric-type delay l'LSP non avrebbe percorso e l'SDP 100 andrebbe giù. Applica prima: node bin/lab-config.js apply --phase foundation --yes`); process.exit(1); }
  }
  const ph = phaseArg; console.log(`${cmd === 'apply' ? 'Applico' : 'Annullo'} la fase «${ph}»${yes ? '' : ' (prova: aggiungi --yes per eseguire)'}`);
  if (ph === 'sdp' && cmd === 'apply' && yes) {                                          // l'SDP si lega solo a un LSP operativo
    for (const n of routers()) { const e = lsp.ends.find((x) => x.node === n); if (!e) continue; const r = await run(gnmic, G(n, 'get', '--path', `${BASE}/mpls/lsp[lsp-name=${e.lsp}]`.replace('/configure/', '/state/'), '--format', 'flat'));
      if (!/oper-state:\s*up/.test(r.out) || /oper-metric:\s*1\.6777215e\+07|oper-metric:\s*16777215/.test(r.out)) { console.error(`STOP: l'LSP ${e.lsp} su ${n} non è operativo o non ha un percorso (oper-state non up / metrica irraggiungibile): SDP non modificato. Applica prima la fase lsp e attendi.`); process.exit(1); } }
  }
  for (const n of routers()) {
    const p = cmd === 'apply' ? PHASES[ph](n) : undo(ph, n); if (!p) continue;
    if (!yes) { console.log(`\n[${n}] gnmic ${setArgs(n, p).filter((x) => x !== pass).join(' ')}`); continue; }
    const exist = []; for (const k of p.d) { const g = await run(gnmic, G(n, 'get', '--path', k, '--format', 'flat')); if (g.ok && /:\s*\S/.test(g.out) && !/:\s*\{\}\s*$/m.test(g.out)) exist.push(k); }
    const r = await run(gnmic, setArgs(n, { u: p.u, d: exist })); console.log(`${r.ok ? 'ok    ' : 'ERRORE'} ${n}${r.ok ? '' : ': ' + r.err.split('\n')[0]}`);
    if (!r.ok) { console.error(`Interrotto su ${n}: i router successivi non sono stati toccati. Controlla (es. sessione MD-CLI esclusiva aperta) e riesegui: i comandi sono idempotenti.`); process.exit(1); }
  }
  if (yes) console.log('\nFatto. Verifica con: node bin/lab-config.js check   (la configurazione NON è salvata su disco: nessun «admin save»).');
}
main().catch((e) => { console.error(e.message); process.exit(1); });

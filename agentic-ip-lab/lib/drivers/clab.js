'use strict';
// Driver REALE per il lab containerlab «Smart-Grid» (Nokia SR-SIM). Il simulatore resta il modello e la fonte della
// telemetria; il driver RICONCILIA i router veri con lo stato del simulatore: ad ogni cambiamento calcola lo stato
// desiderato (porte spente, metriche IS-IS, degrado, traffico) e applica solo la differenza. Così segue anche i cambi
// che il simulatore fa da solo (il degrado che diventa LOS) e le azioni dell'agente (metrica, rate-limit, rollback).
//
//   guasto simulato          ->  effetto reale sul lab
//   link_down / bad_change   ->  gNMI admin-state disable delle due porte del link
//   node_down                ->  disable di tutte le porte del nodo (link + SAP verso gli host): il management resta su
//   link_degrade             ->  perdita di pacchetti crescente (tc netem) sulle interfacce dei due router, poi LOS
//   latency_up               ->  ritardo aggiunto (tc netem delay) in uscita su entrambe le porte: +X ms in ciascun verso
//   congestion / rate-limit  ->  traffico iperf3 UDP tra gli host del servizio, scalato (la capacità reale è di pochi Mbps)
//   set_sdp_transport        ->  SDP 100 legato all'LSP SR-TE pre-configurato su entrambi i PE (sr-isis false + lsp); con path «secondary»
//                                il percorso principale dell'LSP è spento (admin-state) e subentra lo standby; il rollback ripristina sr-isis
//   set_isis_metric          ->  gNMI set della metrica IS-IS livello 2 sulle due interfacce; il rollback la cancella
//
// Sicurezza: tutto è reversibile e tracciato in un file di stato (.lab-state.json); reset, clear, uscita del server e
// `node bin/restore-lab.js` riportano il lab com'era. Non si fa mai docker stop né `admin save`. Si toccano solo porte,
// metriche e interfacce che il driver stesso ha cambiato (una porta già spenta dall'operatore resta com'è).
// CLAB_EXEC=0 = prova a secco (non esegue nulla).
const { execFile } = require('child_process');
const fs = require('fs'), path = require('path');
const { prepareConfig } = require('../sim');

const IPERF_PORT = 5301;
const blank = () => ({ ports: {}, metrics: {}, netem: {}, traffic: {}, sdp: {} });
const eth = (port) => 'e' + port.replace(/\//g, '-');          // 1/1/c1/1 -> e1-1-c1-1 (interfaccia nel container del router)
const defaultRun = (cmd, args) => new Promise((ok) => {
  execFile(cmd, args, { timeout: 20000, maxBuffer: 1 << 20 }, (e, out, err) => ok({ ok: !e, out: String(out || ''), err: e ? String(err || e.message).trim() : '' }));
});

function create(rawCfg, opts = {}) {
  const cfg = prepareConfig(rawCfg), L = cfg.lab || {};
  const env = process.env;
  const execute = opts.execute !== undefined ? opts.execute : (env.CLAB_EXEC !== undefined ? env.CLAB_EXEC === '1' : L.execute !== false);
  const user = env.SROS_USER || 'admin', pass = env.SROS_PASS || 'NokiaSros1!', isis = L.isisInstance;
  const gnmic = env.GNMIC_BIN || '/usr/local/bin/gnmic';
  const stateFile = opts.stateFile || path.join(__dirname, '..', '..', '.lab-state.json');
  const maxLoss = L.degradeMaxLossPct || 20, scale = L.trafficScale || 0.01, maxReal = L.maxRealMbps || 30;
  const rawRun = opts.run || defaultRun;
  const node = (n) => cfg.nodes.find((x) => x.id === n);
  const links = Object.fromEntries(cfg.links.map((l) => [l.id, l]));

  let applied = blank();      // ciò che il driver ha cambiato sul lab
  const unreachable = new Set(), pids = {}, log = [];
  let lastSig = null, pending = null, running = false, errors = 0, ready = null, lastError = '';
  const note = (ok, what, detail) => { log.push({ ts: Date.now(), ok, what, detail: String(detail || '').slice(0, 160) }); if (log.length > 80) log.shift(); if (!ok) { errors++; lastError = `${what}: ${detail}`; } };
  // tol = true: se il comando fallisce perché non c'è nulla da togliere (pkill senza processi, qdisc già assente) è un successo.
  const run = async (what, cmd, args, tol) => {
    if (!execute) { note(true, what, 'prova a secco: non eseguito'); return { ok: true, out: '', dry: true }; }
    const r = await rawRun(cmd, args);
    if (!r.ok && tol) { note(true, what, 'già assente'); return { ok: true, out: '' }; }
    note(r.ok, what, r.ok ? 'ok' : r.err); return r;
  };
  const save = () => { try { fs.writeFileSync(stateFile, JSON.stringify(applied)); } catch (e) { note(false, 'stato', e.message); } };
  const empty = () => !Object.values(applied).some((o) => Object.keys(o).length);

  // ---- primitive sul lab -----------------------------------------------------------------------------------------
  const G = (n, ...rest) => ['-a', `${node(n).mgmt}:57400`, '-u', user, '-p', pass, '--insecure', '-e', 'json_ietf', ...rest];
  const live = (n) => !unreachable.has(n) || (note(false, 'salto', `${n} non raggiungibile`), false);
  async function adminState(n, port) {                                   // legge lo stato attuale: si spegne solo ciò che è acceso
    if (!execute) return 'enable';
    const r = await rawRun(gnmic, G(n, 'get', '--path', `/configure/port[port-id=${port}]/admin-state`, '--format', 'flat'));
    const m = r.out.match(/admin-state:\s*(\w+)/); return r.ok && m ? m[1] : null;
  }
  const setPort = (n, port, v) => run(`${n} porta ${port} ${v}`, gnmic, G(n, 'set', '--update-path', `/configure/port[port-id=${port}]/admin-state`, '--update-value', v));
  const metricPath = (iface) => `/configure/router[router-name=Base]/isis[isis-instance=${isis}]/interface[interface-name=${iface}]/level[level-number=2]/metric`;
  const setMetric = (n, iface, m) => run(`${n} ${iface} metrica ${m}`, gnmic, G(n, 'set', '--update-path', metricPath(iface), '--update-value', String(m)));
  const delMetric = (n, iface) => run(`${n} ${iface} metrica di default`, gnmic, G(n, 'set', '--delete', metricPath(iface)));
  const sdpP = (id) => `/configure/service/sdp[sdp-id=${id}]`;
  const lspP = (name) => `/configure/router[router-name=Base]/mpls/lsp[lsp-name=${name}]`;
  // Su SR OS un SDP non può avere insieme `sr-isis true` e un `lsp` (SVCMGR #7720): legame e spegnimento di sr-isis vanno in UNA sola richiesta
  // gNMI (transazione atomica, nessuno stato intermedio). Se fallisce non resta nulla a metà; il percorso principale si spegne solo dopo.
  const sdpSet = (n, sdp, lsp, on) => run(`${n} sdp ${sdp} ${on ? 'legato a lsp ' + lsp + ', sr-isis false' : 'sr-isis true'}`, gnmic,
    G(n, 'set', '--update-path', `${sdpP(sdp)}/sr-isis`, '--update-value', on ? 'false' : 'true', ...(on ? ['--update-path', `${sdpP(sdp)}/lsp[lsp-name=${lsp}]/lsp-name`, '--update-value', lsp] : ['--delete', `${sdpP(sdp)}/lsp[lsp-name=${lsp}]`])));
  const primary = (n, x, v) => run(`${n} lsp ${x.lsp}: percorso ${x.off} ${v === 'disable' ? 'spento' : 'riacceso'}`, gnmic, G(n, 'set', '--update-path', `${lspP(x.lsp)}/primary[path-name=${x.off}]/admin-state`, '--update-value', v));
  async function sdpBind(n, sdp, x) {                                    // SDP -> LSP; con x.off il percorso principale si spegne e subentra lo standby
    const r = await sdpSet(n, sdp, x.lsp, true);
    if (!r.ok) {                                                         // nulla a metà: si verifica/ripristina sr-isis e non si tocca il principale
      await run(`${n} sdp ${sdp} sr-isis true (ripristino dopo errore)`, gnmic, G(n, 'set', '--update-path', `${sdpP(sdp)}/sr-isis`, '--update-value', 'true'));
      return { ok: false };
    }
    if (x.off) await primary(n, x, 'disable');
    else if (x.planned) note(false, `${n} lsp ${x.lsp}`, 'percorso di backup non configurato sul lab: il principale resta attivo (vedi bin/check-lsp.js)');
    return { ok: true };
  }
  async function sdpRestore(n, sdp, x) {
    let r = await sdpSet(n, sdp, x.lsp, false);
    if (!r.ok) { await run(`${n} sdp ${sdp} toglie lsp ${x.lsp}`, gnmic, G(n, 'set', '--delete', `${sdpP(sdp)}/lsp[lsp-name=${x.lsp}]`), true); r = await run(`${n} sdp ${sdp} sr-isis true`, gnmic, G(n, 'set', '--update-path', `${sdpP(sdp)}/sr-isis`, '--update-value', 'true')); }
    const pr = x.off ? await primary(n, x, 'enable') : { ok: true };
    return { ok: r.ok && pr.ok };
  }
  async function pidOf(c) {
    if (!execute) return 0; if (pids[c] && Date.now() - pids[c].t < 30000) return pids[c].pid;
    const r = await rawRun('docker', ['inspect', '-f', '{{.State.Pid}}', c]); const pid = +r.out.trim(); if (!r.ok || !pid) { note(false, `docker inspect ${c}`, r.err || 'pid non trovato'); return 0; }
    pids[c] = { pid, t: Date.now() }; return pid;
  }
  // spec = { loss (%), delay (ms) } oppure null per togliere il netem. Nel file di stato i vecchi residui sono numeri (solo perdita).
  const spec = (v) => (typeof v === 'number' ? { loss: v } : v);
  async function tc(n, port, v) {
    const pid = await pidOf(n); if (execute && !pid) return;
    const sp = spec(v) || {}, dev = eth(port), base = ['-n', 'nsenter', '-t', String(pid), '-n', 'tc', 'qdisc'];
    const what = [sp.delay ? `ritardo +${sp.delay} ms` : '', sp.loss ? `perdita ${sp.loss}%` : ''].filter(Boolean).join(' ');
    return what ? run(`${n} ${dev} ${what}`, 'sudo', [...base, 'replace', 'dev', dev, 'root', 'netem', ...(sp.delay ? ['delay', `${sp.delay}ms`] : []), ...(sp.loss ? ['loss', `${sp.loss}%`] : [])])
      : run(`${n} ${dev} netem rimosso`, 'sudo', [...base, 'del', 'dev', dev, 'root'], true);
  }
  const hostIp = (h, svc) => { const a = ((cfg.hosts || []).find((x) => x.id === h) || { attach: [] }).attach.find((x) => x.ip && x.service === svc); return a ? a.ip.split('/')[0] : null; };
  async function traffic(svcId, mbps) {                                  // mbps = 0 -> ferma
    const sv = cfg.services.find((s) => s.id === svcId), [h1, h2] = sv.hosts || [], ip2 = hostIp(h2, svcId);
    if (!mbps) { await run(`traffico ${svcId} fermato`, 'docker', ['exec', h1, 'pkill', '-x', 'iperf3'], true); return run(`server iperf ${h2} fermato`, 'docker', ['exec', h2, 'pkill', '-x', 'iperf3'], true); }
    if (!ip2) return note(false, `traffico ${svcId}`, 'indirizzo dell\'host di destinazione sconosciuto');
    if (!applied.traffic[svcId]) { await run(`server iperf su ${h2}`, 'docker', ['exec', '-d', h2, 'iperf3', '-s', '-p', String(IPERF_PORT)]); }
    else await run(`traffico ${svcId} riavviato`, 'docker', ['exec', h1, 'pkill', '-x', 'iperf3'], true);
    return run(`traffico ${svcId} ${h1}->${h2} ${mbps} Mbps`, 'docker', ['exec', '-d', h1, 'iperf3', '-c', ip2, '-p', String(IPERF_PORT), '-u', '-b', `${mbps}M`, '-t', '3600']);
  }

  // ---- stato desiderato, calcolato dal simulatore -------------------------------------------------------------------
  function nodePorts(n) {
    const p = []; for (const l of cfg.links) { if (l.a === n) p.push([n, l.portA]); if (l.b === n) p.push([n, l.portB]); }
    for (const h of cfg.hosts || []) for (const a of h.attach) if (a.node === n) p.push([n, a.port]);
    return p;
  }
  function desired(sim) {
    const s = sim.s, d = blank();
    for (const l of cfg.links) if (s.linkDown[l.id]) { d.ports[`${l.a}|${l.portA}`] = 1; d.ports[`${l.b}|${l.portB}`] = 1; }
    for (const n of Object.keys(s.nodeDown)) for (const [nn, p] of nodePorts(n)) d.ports[`${nn}|${p}`] = 1;
    for (const [lid, m] of Object.entries(s.metricOv)) { const l = links[lid]; if (l) { d.metrics[`${l.a}|${l.ifA}`] = m; d.metrics[`${l.b}|${l.ifB}`] = m; } }
    const ne = (l, sp) => { for (const k of [`${l.a}|${l.portA}`, `${l.b}|${l.portB}`]) d.netem[k] = { ...d.netem[k], ...sp }; };
    for (const [lid, g] of Object.entries(s.degr)) {
      const l = links[lid]; if (!l || s.linkDown[lid]) continue;
      ne(l, { loss: Math.max(1, Math.round(g.sev * maxLoss)) });
    }
    for (const [lid, ms] of Object.entries(s.lat || {})) { const l = links[lid]; if (l && !s.linkDown[lid]) ne(l, { delay: ms }); }
    for (const sv of cfg.services) {
      if (!(s.demand[sv.id] > sv.demand)) continue;                      // c'è traffico reale solo durante un picco
      const eff = Math.min(s.demand[sv.id], s.rateLimit[sv.id] !== undefined ? s.rateLimit[sv.id] : Infinity);
      const real = Math.min(maxReal, +(eff * scale).toFixed(1)); if (real > 0) d.traffic[sv.id] = real;
    }
    for (const sv of cfg.services) {                                     // SDP legato a un LSP pre-configurato
      const b = (s.sdp || {})[sv.id], l = (cfg.lsps || []).find((x) => x.service === sv.id); if (!b || b.transport !== 'lsp' || !l) continue;
      for (const e of l.ends) { const sec = b.path === 'secondary'; d.sdp[`${e.node}|${l.sdp}`] = { lsp: e.lsp, off: sec && e.secondary && !e.secondary.planned ? e.primary.name : null, planned: !!(sec && e.secondary && e.secondary.planned) }; }
    }
    return d;
  }

  // ---- applicazione della differenza ------------------------------------------------------------------------------
  async function apply(d) {
    for (const [k, v] of Object.entries(d.ports)) {                      // porte da spegnere
      if (applied.ports[k]) continue; const [n, p] = k.split('|'); if (!live(n)) continue;
      const prev = await adminState(n, p);
      if (prev === 'enable') { const r = await setPort(n, p, 'disable'); if (r.ok) applied.ports[k] = { restore: 'enable' }; }
      else note(prev === null ? false : true, `${n} porta ${p}`, prev === null ? 'stato non leggibile: non toccata' : `già ${prev}: non toccata`);
      save();
    }
    for (const [k, a] of Object.entries(applied.ports)) {                // porte da riaccendere
      if (d.ports[k]) continue; const [n, p] = k.split('|'); if (!live(n)) continue;
      const r = await setPort(n, p, a.restore); if (r.ok) { delete applied.ports[k]; save(); }
    }
    for (const [k, m] of Object.entries(d.metrics)) {
      if (applied.metrics[k] === m) continue; const [n, i] = k.split('|'); if (!live(n)) continue;
      const r = await setMetric(n, i, m); if (r.ok) { applied.metrics[k] = m; save(); }
    }
    for (const k of Object.keys(applied.metrics)) {
      if (k in d.metrics) continue; const [n, i] = k.split('|'); if (!live(n)) continue;
      const r = await delMetric(n, i); if (r.ok) { delete applied.metrics[k]; save(); }
    }
    for (const [k, loss] of Object.entries(d.netem)) {
      if (JSON.stringify(spec(applied.netem[k])) === JSON.stringify(loss)) continue; const [n, p] = k.split('|'); if (!live(n)) continue;
      await tc(n, p, loss); applied.netem[k] = loss; save();
    }
    for (const k of Object.keys(applied.netem)) {
      if (k in d.netem) continue; const [n, p] = k.split('|'); await tc(n, p, 0); delete applied.netem[k]; save();
    }
    for (const k of Object.keys(applied.sdp)) {                          // SDP da riportare su sr-isis (o da riconfigurare)
      if (JSON.stringify(applied.sdp[k]) === JSON.stringify(d.sdp[k])) continue; const [n, id] = k.split('|'); if (!live(n)) continue;
      const r = await sdpRestore(n, id, applied.sdp[k]); if (r.ok) { delete applied.sdp[k]; save(); }
    }
    for (const [k, x] of Object.entries(d.sdp)) {
      if (applied.sdp[k]) continue; const [n, id] = k.split('|'); if (!live(n)) continue;
      const r = await sdpBind(n, id, x); if (r.ok) { applied.sdp[k] = x; save(); } else note(false, `${n} sdp ${id}`, 'legame all\'LSP non riuscito: sr-isis ripristinato, SDP invariato');
    }
    for (const [sv, mbps] of Object.entries(d.traffic)) {
      if (applied.traffic[sv] === mbps) continue; await traffic(sv, mbps); applied.traffic[sv] = mbps; save();
    }
    for (const sv of Object.keys(applied.traffic)) {
      if (sv in d.traffic) continue; await traffic(sv, 0); delete applied.traffic[sv]; save();
    }
  }
  async function loop() {
    if (running) return; running = true;
    try { await ready; while (pending) { const d = pending; pending = null; await apply(d); } }
    catch (e) { note(false, 'riconciliazione', e.message); }
    finally { running = false; }
  }

  return {
    name: execute ? 'lab reale (containerlab)' : 'lab reale (prova a secco)', real: execute,
    // Chiamato a ogni tick e dopo ogni inject/clear/change: costa poco se lo stato desiderato non è cambiato.
    reconcile(sim) {
      const d = desired(sim), sig = JSON.stringify(d); if (sig === lastSig) return; lastSig = sig; pending = d; return loop();
    },
    // All'avvio: verifica i router e ripristina eventuali residui di un'esecuzione interrotta.
    init() {
      ready = (async () => {
        if (execute) for (const n of cfg.nodes) {
          const r = await rawRun(gnmic, G(n.id, 'get', '--path', '/state/system/oper-name', '--format', 'flat'));
          if (!r.ok) { unreachable.add(n.id); note(false, `${n.id} gNMI`, r.err || 'non raggiungibile'); }
        }
        try { applied = { ...blank(), ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch (e) { /* nessun residuo */ }
        if (!empty()) { note(true, 'ripristino', 'residui di un\'esecuzione precedente: li annullo'); await apply(blank()); }
      })();
      return ready;
    },
    // Annulla tutto ciò che il driver ha cambiato (uscita del server, reset, restore-lab).
    async idle() { await ready; await waitIdle(); },
    async shutdown() { await ready; lastSig = null; pending = blank(); await loop(); await waitIdle(); return empty(); },
    // Pulizia forzata: ignora il file di stato e riporta a default TUTTE le porte, metriche e interfacce della config.
    async forceClean() {
      await ready;
      for (const l of cfg.links) {
        for (const [n, p, i] of [[l.a, l.portA, l.ifA], [l.b, l.portB, l.ifB]]) { if (!live(n)) continue; await setPort(n, p, 'enable'); await delMetric(n, i); await tc(n, p, 0); }
      }
      for (const h of cfg.hosts || []) for (const a of h.attach) await setPort(a.node, a.port, 'enable');
      for (const sv of cfg.services) if (sv.hosts) await traffic(sv.id, 0);
      for (const l of cfg.lsps || []) for (const e of l.ends) { if (live(e.node)) await sdpRestore(e.node, l.sdp, { lsp: e.lsp, off: e.secondary && !e.secondary.planned ? e.primary.name : null }); }
      applied = blank(); save(); lastSig = null;
    },
    status() {
      return { mode: execute ? 'reale' : 'prova a secco', ok: errors === 0 || log.slice(-12).every((x) => x.ok), errors, lastError, unreachable: [...unreachable],
        active: { ports: Object.keys(applied.ports).length, metrics: Object.keys(applied.metrics).length, netem: Object.keys(applied.netem).length, traffic: Object.keys(applied.traffic).length, sdp: Object.keys(applied.sdp).length },
        log: log.slice(-30).reverse() };
    }
  };
  function waitIdle() { return new Promise((ok) => { const t = setInterval(() => { if (!running && !pending) { clearInterval(t); ok(); } }, 20); }); }
}
module.exports = { create, eth };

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
//   latency_up               ->  ritardo aggiunto (tc netem delay) in uscita su entrambe le porte: +X ms in ciascun verso; in più il ritardo
//                                statico dell'interfaccia (if-attribute delay static, µs) si aggiorna: IS-IS TE lo diffonde, Flex-Algo e CSPF degli LSP lo vedono
//   jitter_up                ->  jitter (tc netem delay 0ms Xms); oltre maxJitterMs l'interfaccia riceve l'admin-group high-jitter (escluso dal Flex-Algo)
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
const NETEM_LIMIT = 100000;   // coda netem (pacchetti): con ritardi di secondi la coda di default (1000) si riempie e perde pacchetti
const blank = () => ({ ports: {}, metrics: {}, netem: {}, traffic: {}, sdp: {}, delay: {}, agroup: {} });
const eth = (port) => 'e' + port.replace(/\//g, '-');          // 1/1/c1/1 -> e1-1-c1-1 (interfaccia nel container del router)
const defaultRun = (cmd, args, input) => new Promise((ok) => {
  const p = execFile(cmd, args, { timeout: 30000, maxBuffer: 1 << 20 }, (e, out, err) => ok({ ok: !e, out: String(out || ''), err: e ? String(err || e.message).trim() : '' }));
  if (input !== undefined && p.stdin) { p.stdin.on('error', () => {}); p.stdin.end(input); }
});

function create(rawCfg, opts = {}) {
  const cfg = prepareConfig(rawCfg), L = cfg.lab || {};
  const env = process.env;
  const execute = opts.execute !== undefined ? opts.execute : (env.CLAB_EXEC !== undefined ? env.CLAB_EXEC === '1' : L.execute !== false);
  const user = env.SROS_USER || 'admin', pass = env.SROS_PASS || 'NokiaSros1!', isis = L.isisInstance;
  const gnmic = env.GNMIC_BIN || '/usr/local/bin/gnmic';
  const stateFile = opts.stateFile || path.join(__dirname, '..', '..', '.lab-state.json');
  const maxLoss = L.degradeMaxLossPct || 20, scale = L.trafficScale || 0.01, maxReal = L.maxRealMbps || 30;
  const baseRun = opts.run || defaultRun;
  // Accesso ai router: dall'host (Linux) o con docker exec (macOS/OrbStack) — vedi lib/netaccess.js. Con un esecutore iniettato (test) resta «host».
  const NET = require('../netaccess').create({ gnmic, sshpass: env.SSHPASS_BIN || 'sshpass', pass, env, conf: L.networkAccess || {}, mode: opts.net || (opts.run ? 'host' : undefined) });
  const rawRun = (c, a, i) => { const t = NET.translate(c, a, i); return baseRun(t[0], t[1], t[2]); };
  const pollMs = opts.pollMs !== undefined ? opts.pollMs : 5000;
  const resignalWait = opts.resignalWaitMs !== undefined ? opts.resignalWaitMs : 4000, resignalOn = opts.resignal !== undefined ? opts.resignal : L.resignalOnDelayChange !== false;
  const retryMs = opts.retryMs !== undefined ? opts.retryMs : 8000, MAX_RETRY = 40;   // dopo un errore (lock MD-CLI, router occupato) si riprova da soli
  const node = (n) => cfg.nodes.find((x) => x.id === n);
  const links = Object.fromEntries(cfg.links.map((l) => [l.id, l]));

  let applied = blank();      // ciò che il driver ha cambiato sul lab
  const unreachable = new Set(), pids = {}, log = [], locked = new Set();
  let retryAt = 0, retries = 0;
  let lastSig = null, pending = null, running = false, errors = 0, ready = null, lastError = '';
  const note = (ok, what, detail) => { log.push({ ts: Date.now(), ok, what, detail: String(detail || '').slice(0, 160) }); if (log.length > 80) log.shift(); if (!ok) { errors++; lastError = `${what}: ${detail}`; } };
  // tol = true: se il comando fallisce perché non c'è nulla da togliere (pkill senza processi, qdisc già assente) è un successo.
  const run = async (what, cmd, args, tol, input) => {
    if (!execute) { note(true, what, 'prova a secco: non eseguito'); return { ok: true, out: '', dry: true }; }
    const r = await rawRun(cmd, args, input);
    const ai = args.indexOf('-a'), host = ai >= 0 ? String(args[ai + 1]).split(':')[0] : null, rn = (cfg.nodes.find((x) => x.mgmt === host) || {}).id;
    if (r.ok && rn) locked.delete(rn);
    if (!r.ok && /exclusive lock|Exclusive datastore access/i.test(r.err)) {   // sessione MD-CLI esclusiva aperta: gNMI non può scrivere finché non la chiudi
      if (rn) locked.add(rn); note(false, what, `lock esclusivo MD-CLI su ${rn || 'un router'}: chiudi la sessione (discard / quit-config), riprovo da solo`); return r;
    }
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
    else if (x.planned) note(false, `${n} lsp ${x.lsp}`, 'percorso di backup non configurato sul lab: il principale resta attivo (vedi bin/lab-config.js check)');
    return { ok: true };
  }
  async function sdpRestore(n, sdp, x) {
    let r = await sdpSet(n, sdp, x.lsp, false);
    if (!r.ok) { await run(`${n} sdp ${sdp} toglie lsp ${x.lsp}`, gnmic, G(n, 'set', '--delete', `${sdpP(sdp)}/lsp[lsp-name=${x.lsp}]`), true); r = await run(`${n} sdp ${sdp} sr-isis true`, gnmic, G(n, 'set', '--update-path', `${sdpP(sdp)}/sr-isis`, '--update-value', 'true')); }
    const pr = x.off ? await primary(n, x, 'enable') : { ok: true };
    return { ok: r.ok && pr.ok };
  }
  // Configurazione di base (lsps[].bind): SDP già legato all'LSP sui router. Il driver applica solo le DEVIAZIONI da quella base
  // (SDP riportato su sr-isis, percorso principale spento) e le annulla; con base su sr-isis fa il contrario (legame all'LSP).
  async function sdpApply(n, id, x) {
    if (!x.base) return sdpBind(n, id, x);
    if (x.mode === 'igp') return sdpSet(n, id, x.lsp, false);
    return primary(n, x, 'disable');
  }
  async function sdpUndo(n, id, x) {
    if (!x.base) return sdpRestore(n, id, x);
    if (x.mode === 'igp') return sdpSet(n, id, x.lsp, true);
    return primary(n, x, 'enable');
  }
  async function pidOf(c) {
    if (!execute) return 0; if (NET.mode === 'docker') return 1;   // in modalità docker il netem si applica con «docker exec», senza PID
    if (pids[c] && Date.now() - pids[c].t < 30000) return pids[c].pid;
    const r = await rawRun('docker', ['inspect', '-f', '{{.State.Pid}}', c]); const pid = +r.out.trim(); if (!r.ok || !pid) { note(false, `docker inspect ${c}`, r.err || 'pid non trovato'); return 0; }
    pids[c] = { pid, t: Date.now() }; return pid;
  }
  // spec = { loss (%), delay (ms) } oppure null per togliere il netem. Nel file di stato i vecchi residui sono numeri (solo perdita).
  const spec = (v) => (typeof v === 'number' ? { loss: v } : v);
  async function tc(n, port, v) {
    const pid = await pidOf(n); if (execute && !pid) return;
    const sp = spec(v) || {}, dev = eth(port), viaDocker = NET.mode === 'docker', tcBin = viaDocker ? 'docker' : 'sudo', base = viaDocker ? ['exec', n, 'tc', 'qdisc'] : ['-n', 'nsenter', '-t', String(pid), '-n', 'tc', 'qdisc'];
    const what = [sp.delay ? `ritardo +${sp.delay} ms` : '', sp.jitter ? `jitter ${sp.jitter} ms` : '', sp.loss ? `perdita ${sp.loss}%` : ''].filter(Boolean).join(' ');
    return what ? run(`${n} ${dev} ${what}`, tcBin, [...base, 'replace', 'dev', dev, 'root', 'netem', ...(sp.delay >= 500 ? ['limit', String(NETEM_LIMIT)] : []), ...(sp.delay || sp.jitter ? ['delay', `${sp.delay || 0}ms`, ...(sp.jitter ? [`${sp.jitter}ms`] : [])] : []), ...(sp.loss ? ['loss', `${sp.loss}%`] : [])])
      : run(`${n} ${dev} netem rimosso`, tcBin, [...base, 'del', 'dev', dev, 'root'], true);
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

  // ---- lettura degli LSP veri (sola lettura): hop effettivi dal router -------------------------------------------------------------------
  const sysToNode = Object.fromEntries(cfg.nodes.map((n) => [n.sys, n.id])), obs = {};
  const adj = (a, b) => cfg.links.some((l) => (l.a === a && l.b === b) || (l.b === a && l.a === b));
  const bridge = (a, b) => {                                              // hop ravvicinati con label stack ridotto: si completa col percorso a meno hop
    if (adj(a, b)) return [a, b]; const q = [[a]], seen = new Set([a]);
    while (q.length) { const p = q.shift(), last = p[p.length - 1]; for (const l of cfg.links) { const nx = l.a === last ? l.b : l.b === last ? l.a : null; if (nx && !seen.has(nx)) { const np = [...p, nx]; if (nx === b) return np; seen.add(nx); q.push(np); } } }
    return [a, b];
  };
  async function pollLsps() {
    if (!execute) return;
    for (const l of cfg.lsps || []) for (let i = 0; i < l.ends.length; i++) {
      const e = l.ends[i]; if (unreachable.has(e.node)) continue;
      const st = await rawRun(gnmic, G(e.node, 'get', '--path', `/state/router[router-name=Base]/mpls/lsp[lsp-name=${e.lsp}]`, '--format', 'flat'));
      if (!st.ok) continue;
      const lv = (re) => (st.out.match(re) || [])[1], oper = lv(/lsp\[lsp-name=[^\]]+\]\/(?:nokia-state:)?oper-state:\s*(\w+)/), act = lv(/\/(?:nokia-state:)?active-path:\s*(\S+)/);
      const pn = lv(/primary\.0\/path-name:\s*(\S+)/), which = act && pn && act !== pn ? 'secondary' : 'primary';
      const idx = lv(new RegExp(`${which}\\.0\\/ar-hop-list-index:\\s*(\\d+)`));
      const key = `${l.id}:${i}`;
      if (!oper) continue;                                              // risposta senza stato valido: non si deduce nulla
      if (oper !== 'up') { obs[key] = { oper: 'down', which, nodes: null, t: Date.now() }; continue; }
      const hl = await rawRun(gnmic, G(e.node, 'get', '--path', '/state/router[router-name=Base]/mpls/actual-route-hop-list', '--format', 'flat'));
      if (!hl.ok || !idx) continue;
      const rows = {};   // due forme di output gNMI: ...hop-list[hop-index=1][hop-list-index=1]/campo oppure ...hop-list.0/campo
      for (const m of hl.out.matchAll(/actual-route-hop-list(?:\[hop-index=(\d+)\]\[hop-list-index=(\d+)\]|\.(\d+))\/(?:nokia-state:)?([\w-]+):\s*([^\n]*)/g)) { const k = m[3] !== undefined ? `i${m[3]}` : `k${m[1]}_${m[2]}`, r = (rows[k] = rows[k] || {}); if (m[1] !== undefined) { r['hop-index'] = m[1]; r['hop-list-index'] = m[2]; } r[m[4]] = m[5].trim(); }
      const hops = Object.values(rows).filter((r) => r['hop-list-index'] === idx).sort((a, b) => +a['hop-index'] - +b['hop-index']).map((r) => sysToNode[r['router-id']]).filter(Boolean);
      if (!hops.length) continue;
      const full = [e.node]; for (const h of hops) { if (h === full[full.length - 1]) continue; full.push(...bridge(full[full.length - 1], h).slice(1)); }
      obs[key] = { oper: 'up', which, nodes: full, t: Date.now() };
    }
  }

  // ---- ricalcolo esplicito degli LSP ---------------------------------------------------------------------------------------------
  // Un LSP SR-TE non si riottimizza da solo quando cambia il ritardo di un link (verificato sul lab: né delay-metric-limit né resignal-on-igp-event lo
  // innescano). Dopo aver aggiornato il ritardo il driver attende che IS-IS lo diffonda e fa eseguire a ogni PE «tools perform router mpls resignal
  // sr-te-lsp» (comando operativo, raggiungibile solo da MD-CLI/SSH, non da gNMI). Non modifica la configurazione.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function resignalLsps(why) {
    if (execute && NET.mode === 'docker') await NET.prepareSsh(baseRun);
    for (const l of cfg.lsps || []) for (const e of l.ends) {
      if (!live(e.node)) continue;
      const cmd = `tools perform router "Base" mpls resignal sr-te-lsp "${e.lsp}" path "${e.primary.name}"`;
      const r = await run(`${e.node} ricalcolo LSP ${e.lsp} (${why})`, env.SSHPASS_BIN || 'sshpass', ['-p', pass, 'ssh', '-tt', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=8', `${user}@${node(e.node).mgmt}`], false, `environment more false\n${cmd}\nlogout\n`);
      if (r.ok && /MINOR:|Invalid element|Unknown element|missing required/i.test(r.out)) note(false, `${e.node} ricalcolo LSP ${e.lsp}`, 'il router ha rifiutato il comando: ' + (r.out.match(/(MINOR:[^\n]*|Invalid element[^\n]*)/) || [''])[0].slice(0, 100));
    }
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
    for (const [lid, ms] of Object.entries(s.jit || {})) { const l = links[lid]; if (l && !s.linkDown[lid]) ne(l, { jitter: ms }); }
    // Flex-Algo/CSPF: il ritardo statico dell'interfaccia (µs) segue il ritardo misurato; i link con jitter oltre soglia prendono l'admin-group di esclusione
    for (const [lid, ms] of Object.entries(s.lat || {})) { const l = links[lid]; if (!l || s.linkDown[lid]) continue; const us = Math.round((l.delay + ms) * 1000); d.delay[`${l.a}|${l.ifA}`] = us; d.delay[`${l.b}|${l.ifB}`] = us; }
    const fa = cfg.flexalgo || {};
    if (fa.excludeAdminGroup) for (const lid of sim.jitExcluded()) { const l = links[lid]; if (!l || s.linkDown[lid]) continue; d.agroup[`${l.a}|${l.ifA}`] = fa.excludeAdminGroup; d.agroup[`${l.b}|${l.ifB}`] = fa.excludeAdminGroup; }
    for (const sv of cfg.services) {
      if (!(s.demand[sv.id] > sv.demand)) continue;                      // c'è traffico reale solo durante un picco
      const eff = Math.min(s.demand[sv.id], s.rateLimit[sv.id] !== undefined ? s.rateLimit[sv.id] : Infinity);
      const real = Math.min(maxReal, +(eff * scale).toFixed(1)); if (real > 0) d.traffic[sv.id] = real;
    }
    for (const sv of cfg.services) {                                     // SDP rispetto alla configurazione di base degli LSP
      const l = (cfg.lsps || []).find((x) => x.service === sv.id); if (!l) continue;
      const b = (s.sdp || {})[sv.id], bound = !!(b && b.transport === 'lsp'), base = !!l.bind;
      for (const e of l.ends) {
        const k = `${e.node}|${l.sdp}`, sec = bound && b.path === 'secondary';
        if (base) { if (!bound) d.sdp[k] = { base, mode: 'igp', lsp: e.lsp }; else if (sec && e.secondary && !e.secondary.planned) d.sdp[k] = { base, mode: 'lsp', lsp: e.lsp, off: e.primary.name }; }
        else if (bound) d.sdp[k] = { base, mode: 'lsp', lsp: e.lsp, off: sec && e.secondary && !e.secondary.planned ? e.primary.name : null, planned: !!(sec && e.secondary && e.secondary.planned) };
      }
    }
    return d;
  }

  // ---- applicazione della differenza ------------------------------------------------------------------------------
  let needResignal = false;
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
    const ifP = (i) => `/configure/router[router-name=Base]/interface[interface-name=${i}]/if-attribute`;
    const baseUs = (k) => { const [n, i] = k.split('|'), l = cfg.links.find((x) => (x.a === n && x.ifA === i) || (x.b === n && x.ifB === i)); return l ? Math.round(l.delay * 1000) : null; };
    for (const [k, us] of Object.entries(d.delay)) {                     // ritardo statico dell'interfaccia (Flex-Algo / CSPF)
      if (applied.delay[k] === us) continue; const [n, i] = k.split('|'); if (!live(n)) continue;
      const r = await run(`${n} ${i} ritardo statico ${us} us`, gnmic, G(n, 'set', '--update-path', `${ifP(i)}/delay/static`, '--update-value', String(us))); if (r.ok) { applied.delay[k] = us; needResignal = true; save(); }
    }
    for (const k of Object.keys(applied.delay)) {
      if (k in d.delay) continue; const [n, i] = k.split('|'); if (!live(n)) continue; const b = baseUs(k);
      const r = b ? await run(`${n} ${i} ritardo statico ${b} us (base)`, gnmic, G(n, 'set', '--update-path', `${ifP(i)}/delay/static`, '--update-value', String(b))) : { ok: true }; if (r.ok) { delete applied.delay[k]; needResignal = true; save(); }
    }
    for (const [k, g] of Object.entries(d.agroup)) {                     // admin-group high-jitter
      if (applied.agroup[k] === g) continue; const [n, i] = k.split('|'); if (!live(n)) continue;
      const r = await run(`${n} ${i} admin-group ${g}`, gnmic, G(n, 'set', '--update-path', ifP(i), '--update-value', JSON.stringify({ 'admin-group': [g] }))); if (r.ok) { applied.agroup[k] = g; needResignal = true; save(); }
    }
    for (const k of Object.keys(applied.agroup)) {
      if (k in d.agroup) continue; const [n, i] = k.split('|'); if (!live(n)) continue;
      const r = await run(`${n} ${i} admin-group tolto`, gnmic, G(n, 'set', '--delete', `${ifP(i)}/admin-group`), true); if (r.ok) { delete applied.agroup[k]; needResignal = true; save(); }
    }
    for (const k of Object.keys(applied.sdp)) {                          // SDP da riportare su sr-isis (o da riconfigurare)
      if (JSON.stringify(applied.sdp[k]) === JSON.stringify(d.sdp[k])) continue; const [n, id] = k.split('|'); if (!live(n)) continue;
      const r = await sdpUndo(n, id, applied.sdp[k]); if (r.ok) { delete applied.sdp[k]; save(); }
    }
    for (const [k, x] of Object.entries(d.sdp)) {
      if (applied.sdp[k]) continue; const [n, id] = k.split('|'); if (!live(n)) continue;
      const r = await sdpApply(n, id, x); if (r.ok) { applied.sdp[k] = x; save(); } else note(false, `${n} sdp ${id}`, 'modifica dell\'SDP non riuscita: SDP invariato');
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
    try { await ready; while (pending) { const d = pending; pending = null; const e0 = errors; await apply(d); if (needResignal && resignalOn && execute) { needResignal = false; await sleep(resignalWait); await resignalLsps('ritardo cambiato'); } needResignal = false; if (errors > e0 && retries < MAX_RETRY) { retries++; retryAt = Date.now() + retryMs; } else if (errors === e0) { retries = 0; retryAt = 0; } } }
    catch (e) { note(false, 'riconciliazione', e.message); }
    finally { running = false; }
  }

  return {
    name: execute ? 'lab reale (containerlab)' : 'lab reale (prova a secco)', real: execute,
    // Chiamato a ogni tick e dopo ogni inject/clear/change: costa poco se lo stato desiderato non è cambiato.
    reconcile(sim) {
      if (retryAt && Date.now() >= retryAt) { retryAt = 0; lastSig = null; }              // ripete ciò che non è riuscito (apply scrive solo la differenza)
      const d = desired(sim), sig = JSON.stringify(d); if (sig === lastSig) return; lastSig = sig; pending = d; return loop();
    },
    // Percorsi reali degli LSP letti dai router (aggiornati ogni pollMs): il Lab li passa al simulatore.
    observations() { return execute ? { ...obs } : {}; },
    poll: pollLsps,
    // All'avvio: verifica i router e ripristina eventuali residui di un'esecuzione interrotta.
    init() {
      ready = (async () => {
        if (execute && cfg.nodes.length) { const m = await NET.detect(baseRun, G(cfg.nodes[0].id, 'get', '--path', '/state/system/oper-name', '--format', 'flat')); note(true, 'accesso ai router', m === 'docker' ? `via docker exec (container ${NET.gnmicContainer}/${NET.sshContainer}/router): l'host non raggiunge la rete di management` : 'diretto dall\'host'); }
        if (execute) for (const n of cfg.nodes) {
          const r = await rawRun(gnmic, G(n.id, 'get', '--path', '/state/system/oper-name', '--format', 'flat'));
          if (!r.ok) { unreachable.add(n.id); note(false, `${n.id} gNMI`, r.err || 'non raggiungibile'); }
        }
        try { applied = { ...blank(), ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch (e) { /* nessun residuo */ }
        if (!empty()) { note(true, 'ripristino', 'residui di un\'esecuzione precedente: li annullo'); await apply(blank()); }
        if (execute && pollMs > 0) { await pollLsps().catch(() => {}); const t = setInterval(() => pollLsps().catch(() => {}), pollMs); if (t.unref) t.unref(); }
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
      for (const l of cfg.links) for (const [n, i] of [[l.a, l.ifA], [l.b, l.ifB]]) { if (live(n)) await run(`${n} ${i} admin-group tolto`, gnmic, G(n, 'set', '--delete', `/configure/router[router-name=Base]/interface[interface-name=${i}]/if-attribute/admin-group`), true); }   // il ritardo statico di base lo scrive la configurazione del lab, non forceClean
      for (const l of cfg.lsps || []) for (const e of l.ends) {   // riporta ai valori di base: percorso principale acceso; il binding SDP→LSP di base non si tocca
        if (!live(e.node)) continue;
        if (l.bind) { if (e.secondary && !e.secondary.planned) await primary(e.node, { lsp: e.lsp, off: e.primary.name }, 'enable'); }
        else await sdpRestore(e.node, l.sdp, { lsp: e.lsp, off: e.secondary && !e.secondary.planned ? e.primary.name : null });
      }
      applied = blank(); save(); lastSig = null;
    },
    // Lettura di sola lettura dello stato di un router (gNMI Get su /state/…), per le domande a Claude.
    async query(nodeId, spec) {
      const RS = require('../routerstate');
      if (!execute) return { error: 'lab reale non attivo (prova a secco): nessuna lettura dai router' };
      if (!node(nodeId)) return { error: `router sconosciuto «${nodeId}»: ${cfg.nodes.map((n) => n.id).join(', ')}` };
      if (unreachable.has(nodeId)) return { error: `${nodeId} non raggiungibile via gNMI` };
      const rs = RS.resolve(spec, isis); if (rs.error) return { error: rs.error };
      const pa = []; for (const p of rs.paths) pa.push('--path', p);
      const r = await rawRun(gnmic, G(nodeId, 'get', ...pa, '--format', 'flat'));
      if (!r.ok) return { error: (r.err || 'lettura fallita').split('\n')[0].slice(0, 200) };
      const c = RS.compactOut(r.out, rs.keep);
      return { node: nodeId, query: rs.label, lines: c.lines, total: c.total, ...(c.truncated ? { truncated: `mostrate ${c.lines.length} righe su ${c.total}: restringi con un percorso /state/… più preciso` } : {}) };
    },
    status() {
      return { mode: execute ? 'reale' : 'prova a secco', access: NET.mode, ok: errors === 0 || log.slice(-12).every((x) => x.ok), errors, lastError, unreachable: [...unreachable], locked: [...locked], retrying: retryAt > 0,
        active: { ports: Object.keys(applied.ports).length, metrics: Object.keys(applied.metrics).length, netem: Object.keys(applied.netem).length, traffic: Object.keys(applied.traffic).length, sdp: Object.keys(applied.sdp).length, delay: Object.keys(applied.delay).length, agroup: Object.keys(applied.agroup).length },
        log: log.slice(-30).reverse() };
    }
  };
  function waitIdle() { return new Promise((ok) => { const t = setInterval(() => { if (!running && !pending) { clearInterval(t); ok(); } }, 20); }); }
}
module.exports = { create, eth };

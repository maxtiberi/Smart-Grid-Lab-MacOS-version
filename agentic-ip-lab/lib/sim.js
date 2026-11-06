'use strict';
// Motore di rete simulato: IS-IS (SPF), protezione TI-LFA (post-convergenza), telemetria, allarmi a soglia.
// L'interfaccia pubblica è la stessa che un driver Containerlab/SR OS dovrebbe esporre (vedi lib/drivers/clab.js).
const { mulberry32 } = require('./rng');
const clone = (o) => JSON.parse(JSON.stringify(o));

function prepareConfig(cfg) {
  const c = clone(cfg);
  c.defaults = c.defaults || {};
  const cnt = {};
  const port = (n) => { cnt[n] = (cnt[n] || 0) + 1; return `1/1/c${cnt[n]}/1`; };
  for (const l of c.links) { l.portA = l.portA || port(l.a); l.portB = l.portB || port(l.b); l.baseMetric = l.metric; }
  return c;
}

// Livello della pila a cui appartiene ogni tipo di allarme; `root` = segnale di partenza (gli altri sono sintomi a cascata).
const ALARM_LAYER = {
  LINK_DOWN: 'fisico', LOS: 'fisico', RX_POWER_LOW: 'fisico', ERRORS_HIGH: 'fisico', DELAY_HIGH: 'capacità', JITTER_HIGH: 'capacità', NODE_UNREACHABLE: 'fisico', UTIL_HIGH: 'capacità',
  SNMP_TIMEOUT: 'gestione', GNMI_STREAM_LOST: 'gestione', BFD_DOWN: 'bfd', ISIS_ADJ_DOWN: 'igp', FRR_ACTIVE: 'mpls', SR_TE_LSP_DOWN: 'mpls',
  PROTECTION_LOST: 'mpls', BGP_SESSION_DOWN: 'bgp', SERVICE_DOWN: 'servizio', SERVICE_INSTANCE_DOWN: 'servizio', SLA_BREACH: 'servizio',
  SERVICE_REROUTED: 'servizio', APP_PEER_LOST: 'applicazione', HOST_UNREACHABLE: 'applicazione'
};
const ALARM_ROOTS = new Set(['LINK_DOWN', 'LOS', 'NODE_UNREACHABLE', 'RX_POWER_LOW', 'ERRORS_HIGH', 'DELAY_HIGH', 'JITTER_HIGH', 'UTIL_HIGH']);

class Sim {
  constructor(cfg, snap, opts = {}) {
    this.cfg = cfg;
    this.noise = opts.noise !== false;
    this.rand = mulberry32(opts.seed || 7);
    this.nodes = Object.fromEntries(cfg.nodes.map((n) => [n.id, n]));
    this.links = Object.fromEntries(cfg.links.map((l) => [l.id, l]));
    this.services = Object.fromEntries(cfg.services.map((s) => [s.id, s]));
    this.hist = Object.fromEntries(cfg.links.map((l) => [l.id, []]));
    this.s = snap ? clone(snap) : this.initialState();
    if (!this.s.lat) this.s.lat = {};
    if (!this.s.sdp) this.s.sdp = {};
    for (const k of ['jit', 'lspCur', 'lspPend', 'lspObs']) if (!this.s[k]) this.s[k] = {};
    if (!snap) {   // SDP già legato agli LSP pre-configurati (bind) e primo percorso a ritardo minimo
      for (const l of cfg.lsps || []) if (l.bind) this.s.sdp[l.service] = { transport: 'lsp', path: 'primary', lsp: l.id };
      this.reoptLsps(true);
    }
    if (!this.s.pathLog) { this.s.pathLog = []; this.s.pathDesc = {}; this.s.lastLat = {}; }
    this.cur = this.evaluate();
    if (!snap) {
      this.s.basePath = {};
      for (const sv of cfg.services) this.s.basePath[sv.id] = this.cur.svc[sv.id].path ? this.cur.svc[sv.id].path.links : null;
      this.s.svcLinks = clone(this.s.basePath);
      this.s.pathDesc = {}; for (const sv of cfg.services) this.s.pathDesc[sv.id] = this.pathDesc(sv, this.cur.svc[sv.id]);
      // link usati come backup dalla protezione di ogni servizio: servono a stimare chi perde protezione se un elemento sparisce
      this.s.baseBackup = {};
      for (const sv of cfg.services) {
        const d = (this.cur.svc[sv.id].prot || {}).details || [];
        this.s.baseBackup[sv.id] = [...new Set(d.flatMap((x) => (x.backup ? x.backup.links : [])))];
      }
    }
    this.tel = this.computeTelemetry(false);
  }

  initialState() {
    return {
      t: 0, nodeDown: {}, linkDown: {}, degr: {}, lat: {}, jit: {}, lspCur: {}, lspPend: {}, lspObs: {}, sdp: {}, pathLog: [], pathDesc: {}, lastLat: {}, metricOv: {}, rateLimit: {},
      demand: Object.fromEntries(this.cfg.services.map((s) => [s.id, s.demand])),
      changes: [], alarms: [], alarmSeq: 0, chgSeq: 0, disr: {}, breachSec: {}, outage: {},
      svcLinks: {}, basePath: {}, baseBackup: {}, events: []
    };
  }

  log(text) { this.s.events.push({ t: this.s.t, text }); if (this.s.events.length > 200) this.s.events.shift(); }
  metric(l) { const o = this.s.metricOv[l.id]; return o !== undefined ? o : l.baseMetric; }
  linkUp(l) { return !this.s.linkDown[l.id] && !this.s.nodeDown[l.a] && !this.s.nodeDown[l.b]; }

  spf(src, dst, opt = {}) {
    const exL = opt.exL || new Set(), exN = opt.exN || new Set();
    if (exN.has(src) || exN.has(dst)) return null;
    const ids = Object.keys(this.nodes).sort();
    const dist = {}, prev = {}, done = {};
    ids.forEach((i) => (dist[i] = Infinity)); dist[src] = 0;
    for (;;) {
      let u = null;
      for (const i of ids) if (!done[i] && dist[i] < Infinity && (u === null || dist[i] < dist[u])) u = i;
      if (u === null) break;
      done[u] = true; if (u === dst) break;
      for (const l of this.cfg.links) {
        if (exL.has(l.id) || !this.linkUp(l)) continue;
        let v = null; if (l.a === u) v = l.b; else if (l.b === u) v = l.a; else continue;
        if (exN.has(v) || done[v]) continue;
        const nd = dist[u] + (opt.cost ? opt.cost(l) : this.metric(l));
        if (nd < dist[v] || (nd === dist[v] && prev[v] && u < prev[v].u)) { dist[v] = nd; prev[v] = { u, link: l.id }; }
      }
    }
    if (dist[dst] === Infinity) return null;
    const nodes = [dst], links = []; let c = dst;
    while (c !== src) { const p = prev[c]; links.unshift(p.link); c = p.u; nodes.unshift(c); }
    return { nodes, links, cost: dist[dst] };
  }

  // Percorso di un servizio. `b` può essere una lista ordinata di terminazioni (es. SCADA dual-homed su dc2 poi dc1):
  // si usa la prima raggiungibile, le altre sono il failover.
  svcPath(sv, opt = {}) {
    if (!opt.exL && !opt.exN && this.lspMode(sv)) { const a = this.lspActive(sv, 0), r = this.lspActive(sv, 1); return a && r ? a.route : null; }
    for (const b of [].concat(sv.b)) { const p = this.spf(sv.a, b, opt); if (p) return p; }
    return null;
  }

  // ---- SDP su LSP pre-configurato -----------------------------------------------------------------------------------
  // Per ogni servizio con LSP (cfg.lsps) l'SDP può seguire l'IGP (sr-isis true, il default) oppure essere legato a un LSP SR-TE
  // pre-configurato su ciascuna estremità. In quel caso il percorso è quello dell'LSP: «primary» (con lo standby che subentra se cade)
  // oppure «secondary» (primary spento: lo standby diventa il percorso attivo). Un LSP senza percorso utilizzabile = SDP giù.
  lspOf(sv) { return (this.cfg.lsps || []).find((l) => l.service === sv.id) || null; }
  lspMode(sv) { const b = this.s.sdp[sv.id]; return !!(b && b.transport === 'lsp' && this.lspOf(sv)); }
  // ---- Flex-Algo / CSPF a ritardo minimo -------------------------------------------------------------------------------
  // Il percorso «dinamico» di un LSP (primary.metric = delay) è quello a ritardo one-way minimo, calcolato sulla topologia del Flex-Algo
  // (cfg.flexalgo): i link con jitter sopra la soglia sono esclusi (admin-group high-jitter). Dopo una variazione di ritardo o jitter il
  // percorso si ricalcola con un ritardo di riconvergenza (flexalgo.reoptS) e solo se il guadagno supera l'isteresi; se un link del
  // percorso cade o viene escluso il cambio è immediato.
  fa() { return this.cfg.flexalgo || {}; }
  owdOf(l) { return l.delay + (this.s.lat[l.id] || 0); }
  jitOf(l) { return (l.jitter || 0.05) + (this.s.jit[l.id] || 0); }
  jitExcluded() { const m = this.fa().maxJitterMs, ex = new Set(); if (m) for (const l of this.cfg.links) if (this.jitOf(l) > m) ex.add(l.id); return ex; }
  cspf(src, dst) { return this.spf(src, dst, { cost: (l) => this.owdOf(l), exL: this.jitExcluded() }); }
  dynRoute(l, end) {
    const cur = this.s.lspCur[`${l.id}:${end}`];
    if (cur && cur.links.every((id) => this.linkUp(this.links[id]))) return cur;   // un link giù cambia subito il percorso; ritardo e jitter solo dopo reoptS
    return this.cspf(l.ends[end].node, l.ends[1 - end].node);
  }
  reoptLsps(init) {
    const s = this.s;
    for (const l of this.cfg.lsps || []) l.ends.forEach((e, i) => {
      if (!(e.primary && e.primary.metric === 'delay')) return;
      if (s.lspObs[`${l.id}:${i}`]) return;   // percorso letto dal router: non si inventa un ricalcolo che il router non fa
      const key = `${l.id}:${i}`, opt = this.cspf(e.node, l.ends[1 - i].node), cur = s.lspCur[key], ex = this.jitExcluded();
      if (!opt) return;
      if (!cur || init) { s.lspCur[key] = { nodes: opt.nodes, links: opt.links, cost: opt.cost }; delete s.lspPend[key]; return; }
      const curCost = cur.links.reduce((a, id) => a + this.owdOf(this.links[id]), 0);
      if (!cur.links.every((id) => this.linkUp(this.links[id]))) { s.lspCur[key] = { nodes: opt.nodes, links: opt.links, cost: opt.cost }; delete s.lspPend[key]; return; }
      const excluded = cur.links.some((id) => ex.has(id));
      if (cur.links.join() !== opt.links.join() && (excluded || curCost - opt.cost > (this.fa().hysteresisMs || 0.2))) {
        const p = s.lspPend[key], tgt = opt.links.join(); if (!p || p.target !== tgt) s.lspPend[key] = { target: tgt, at: s.t + (this.fa().reoptS || 4) - 1 };
        if (s.t >= s.lspPend[key].at) { s.lspCur[key] = { nodes: opt.nodes, links: opt.links, cost: opt.cost }; delete s.lspPend[key]; }
      } else delete s.lspPend[key];
    });
  }
  // ---- percorso OSSERVATO sui router veri ------------------------------------------------------------------------------------------
  // Con il lab reale il driver legge via gNMI gli hop effettivi di ogni LSP: da quel momento il percorso dell'LSP è quello del router, non quello che il
  // simulatore calcolerebbe (un LSP SR-TE non si ricalcola da solo senza innesco). obs = { oper: 'up'|'down', which: 'primary'|'secondary', nodes }.
  setObserved(key, obs) { if (obs) this.s.lspObs[key] = { oper: obs.oper, which: obs.which, nodes: obs.nodes }; else delete this.s.lspObs[key]; }
  routeFromNodes(nodes) {
    const links = []; let cost = 0;
    for (let i = 0; i < nodes.length - 1; i++) {
      const l = this.cfg.links.find((x) => (x.a === nodes[i] && x.b === nodes[i + 1]) || (x.b === nodes[i] && x.a === nodes[i + 1]));
      if (l) { links.push(l.id); cost += this.owdOf(l); } else { const p = this.spf(nodes[i], nodes[i + 1]); if (!p) return null; links.push(...p.links); cost += p.cost; }
    }
    return { nodes, links, cost };
  }
  lspRoute(l, end, which, opt = {}) {
    const e = l.ends[end], spec = e[which]; if (!spec) return null;
    const ob = this.s.lspObs[`${l.id}:${end}`];
    if (ob) { if (ob.oper === 'down') return null; if (which === ob.which) return this.routeFromNodes(ob.nodes); if (which === 'primary') return null; }
    if (spec.metric === 'delay') return this.dynRoute(l, end);
    const seq = [e.node, ...(spec.via || []), l.ends[1 - end].node], nodes = [seq[0]], links = []; let cost = 0;
    for (let i = 0; i < seq.length - 1; i++) {
      const p = this.spf(seq[i], seq[i + 1], opt); if (!p) return null;
      nodes.push(...p.nodes.slice(1)); links.push(...p.links); cost += p.cost;
    }
    return { nodes, links, cost };
  }
  lspActive(sv, end) {
    const l = this.lspOf(sv), pref = (this.s.sdp[sv.id] || {}).path === 'secondary' ? ['secondary'] : ['primary', 'secondary'];
    for (const which of pref) { const route = this.lspRoute(l, end, which); if (route) return { which, route, name: l.ends[end][which].name }; }
    return null;
  }
  lspTable(sv) {   // per gli strumenti: ogni percorso di ogni estremità con la latenza calcolata
    const l = this.lspOf(sv); if (!l) return null;
    const lat = (r) => (r ? +r.links.reduce((a, id) => a + this.cur.link[id].delayMs, 0).toFixed(2) : null);
    return {
      id: l.id, service: sv.id, sdp: l.sdp, metric: l.ends[0].primary.metric || 'igp', binding: this.lspMode(sv) ? { transport: 'lsp', path: this.s.sdp[sv.id].path } : { transport: 'sr-isis' },
      ends: l.ends.map((e, i) => ({
        node: e.node, lsp: e.lsp,
        paths: ['primary', 'secondary'].filter((w) => e[w]).map((w) => { const r = this.lspRoute(l, i, w); return { role: w, name: e[w].name, via: e[w].via || [], metric: e[w].metric || 'igp', configured: !e[w].planned, up: !!r, nodes: r ? r.nodes : null, latency_ms: lat(r) }; })
      }))
    };
  }

  // Descrizione del tunnel in uso da un servizio: serve a riconoscere (e registrare) un cambio di percorso, anche a parità di link
  // (es. SDP che passa da sr-isis al principale dell'LSP, che oggi coincide con il percorso IGP).
  pathDesc(sv, e) {
    const lsp = e.path && this.lspMode(sv) ? [0, 1].map((i) => { const a = this.lspActive(sv, i); return a ? { lsp: this.lspOf(sv).ends[i].lsp, path: a.name, role: a.which } : null; }) : null;
    return { nodes: e.path ? e.path.nodes : null, rev: e.rev ? e.rev.nodes : null, transport: this.lspMode(sv) ? 'lsp' : 'sr-isis', lsp };
  }
  pathCause(prev, sv) {
    const s = this.s, ch = s.changes[s.changes.length - 1];
    if (prev && prev.some((lid) => !this.linkUp(this.links[lid]))) return { kind: 'guasto', text: 'link del percorso caduto: protezione TI-LFA' };
    if (ch && ch.t === s.t) {
      const what = ch.type === 'set_sdp_transport' ? `SDP → ${ch.to}` : ch.type === 'set_isis_metric' ? `metrica ${ch.link} ${ch.from} → ${ch.to}` : ch.type === 'rollback_change' ? `rollback di ${ch.of}` : ch.type;
      return { kind: 'change', text: `${ch.id} (${ch.by}): ${what}` };
    }
    if (sv && this.lspMode(sv) && this.lspOf(sv).ends.some((_, i) => s.lspObs[`${this.lspOf(sv).id}:${i}`])) return { kind: 'router', text: 'il router ha cambiato il percorso dell\'LSP (hop letti via gNMI)' };
    if (sv && this.lspMode(sv) && this.lspOf(sv).ends[0].primary.metric === 'delay' && this.lspActive(sv, 0).which === 'primary') {
      const fa = this.fa(), why = [], ex = this.jitExcluded();
      for (const id of prev || []) { if (s.lat[id]) why.push(`ritardo +${s.lat[id]} ms su ${id}`); if (ex.has(id)) why.push(`jitter ${this.jitOf(this.links[id]).toFixed(2)} ms su ${id}: link escluso (admin-group ${fa.excludeAdminGroup})`); }
      return { kind: 'flexalgo', text: `Flex-Algo ${fa.id} (delay): LSP ricalcolato dal CSPF — ${why.join('; ') || 'ritorno al percorso a ritardo minimo'}` };
    }
    return { kind: 'igp', text: 'riconvergenza IGP' };
  }
  tunnelInfo(sv) {
    const e = this.cur.svc[sv.id], lat = (r) => (r ? +r.links.reduce((a, id) => a + this.cur.link[id].delayMs, 0).toFixed(2) : null), l = this.lspOf(sv);
    if (this.lspMode(sv)) {
      const fa = this.fa(), dyn = l.ends[0].primary.metric === 'delay';
      return { type: 'lsp', binding: sv.binding || `SDP ${l.sdp}`, lsp: l.id, metric: dyn ? 'delay' : 'igp', flexalgo: dyn ? { id: fa.id, name: fa.name, exclude: fa.excludeAdminGroup, maxJitterMs: fa.maxJitterMs, reoptS: fa.reoptS } : null,
        ends: [0, 1].map((i) => { const a = this.lspActive(sv, i), pend = this.s.lspPend[`${l.id}:${i}`], ob = this.s.lspObs[`${l.id}:${i}`], pred = dyn ? this.cspf(l.ends[i].node, l.ends[1 - i].node) : null; return { source: ob ? 'router' : 'simulato', predicted: pred ? pred.nodes : null, mismatch: !!(ob && pred && a && a.route && a.route.nodes.join() !== pred.nodes.join()), node: l.ends[i].node, lsp: l.ends[i].lsp, path: a ? a.name : null, role: a ? a.which : null, nodes: a ? a.route.nodes : null, latency: a ? lat(a.route) : null, reopt: pend && a && a.which === 'primary' ? { in: Math.max(0, pend.at - this.s.t), target: pend.target } : null }; }) };
    }
    return { type: 'sr-isis', binding: sv.binding || (l ? `SDP ${l.sdp}` : 'auto-bind'), lsp: l ? l.id : null, spare: l ? l.ends.map((x) => x.lsp) : [], ends: e.path ? [{ node: e.path.nodes[0], lsp: null, path: 'SR-ISIS (IGP)', role: null, nodes: e.path.nodes, latency: lat(e.path) }] : [] };
  }

  isDynLsp(sv) { const l = this.lspOf(sv); return !!(l && this.lspMode(sv) && l.ends[0].primary.metric === 'delay' && (this.lspActive(sv, 0) || {}).which === 'primary'); }

  protection(sv, path) {
    const det = [];
    const pack = (b) => (b ? { links: b.links, nodes: b.nodes, cost: b.cost } : null);
    for (const lid of path.links) det.push({ element: lid, type: 'link', backup: pack(this.svcPath(sv, { exL: new Set([lid]) })) });
    for (const nid of path.nodes.slice(1, -1)) det.push({ element: nid, type: 'node', backup: pack(this.svcPath(sv, { exN: new Set([nid]) })) });
    return { protected: det.every((d) => d.backup), details: det };
  }

  evaluate() {
    const svc = {}, load = {};
    for (const l of this.cfg.links) load[l.id] = 0;
    for (const sv of this.cfg.services) {
      const p = this.svcPath(sv);
      svc[sv.id] = { id: sv.id, up: !!p, path: p };
      if (p && this.lspMode(sv)) svc[sv.id].rev = this.lspActive(sv, 1).route;
      if (p) {
        const eff = Math.min(this.s.demand[sv.id], this.s.rateLimit[sv.id] !== undefined ? this.s.rateLimit[sv.id] : Infinity);
        svc[sv.id].eff = eff;
        for (const lid of p.links) load[lid] += eff;
      }
    }
    const link = {};
    for (const l of this.cfg.links) {
      const util = load[l.id] / l.bw, sev = (this.s.degr[l.id] || {}).sev || 0;
      const q = util > 0.8 ? (util - 0.8) * 40 : 0.05;
      link[l.id] = { load: load[l.id], util, queueMs: q, delayMs: l.delay + q + 1.5 * sev + (this.s.lat[l.id] || 0) };
    }
    const violations = [];
    for (const sv of this.cfg.services) {
      const e = svc[sv.id];
      if (!e.up) { e.latency = null; e.protected = false; e.prot = { protected: false, details: [] }; violations.push({ svc: sv.id, type: 'DOWN' }); continue; }
      const sum = (r) => r.links.reduce((a, lid) => a + link[lid].delayMs, 0);
      e.latency = e.rev ? Math.max(sum(e.path), sum(e.rev)) : sum(e.path);   // con LSP diversi per verso conta il peggiore
      const jsum = (r) => r.links.reduce((a, lid) => a + this.jitOf(this.links[lid]), 0);
      e.jitter = e.rev ? Math.max(jsum(e.path), jsum(e.rev)) : jsum(e.path);
      e.prot = this.protection(sv, e.path); e.protected = e.prot.protected;
      e.violations = [];
      if (sv.critical && !e.protected) { const v = { svc: sv.id, type: 'UNPROTECTED' }; e.violations.push(v); violations.push(v); }
      if (e.latency > sv.sla) { const v = { svc: sv.id, type: 'LATENCY', value: +e.latency.toFixed(2), sla: sv.sla }; e.violations.push(v); violations.push(v); }
      if (sv.jitterSla && e.jitter > sv.jitterSla) { const v = { svc: sv.id, type: 'JITTER', value: +e.jitter.toFixed(2), sla: sv.jitterSla }; e.violations.push(v); violations.push(v); }
    }
    return { svc, link, violations, maxUtil: Math.max(...Object.values(link).map((x) => x.util)) };
  }

  computeTelemetry(push) {
    const out = {};
    for (const l of this.cfg.links) {
      const up = this.linkUp(l), sev = (this.s.degr[l.id] || {}).sev || 0, n = this.noise;
      const rx = !up ? -40 : -9 - 10 * sev + (n ? (this.rand() - 0.5) * 0.3 : 0);
      const err = !up ? 0 : (n ? Math.floor(this.rand() * 3) : 0) + Math.round(600 * sev * sev);
      const e = this.cur.link[l.id];
      out[l.id] = { up, rx: +rx.toFixed(2), err, util: up ? e.util : 0, delayMs: +e.delayMs.toFixed(2), owd: up ? +(l.delay + (this.s.lat[l.id] || 0)).toFixed(2) : null, jit: up ? +this.jitOf(l).toFixed(2) : null, bfd: up ? 'up' : 'down' };
      if (push) { const h = this.hist[l.id]; h.push({ t: this.s.t, ...out[l.id] }); if (h.length > 150) h.shift(); }
    }
    return out;
  }

  account(advance) {
    const s = this.s;
    for (const sv of this.cfg.services) {
      const e = this.cur.svc[sv.id], prev = s.svcLinks[sv.id], nl = e.path ? e.path.links : null;
      if (prev && nl && prev.join() !== nl.join()) {
        if (prev.some((lid) => !this.linkUp(this.links[lid]))) {
          s.disr[sv.id] = (s.disr[sv.id] || 0) + this.cfg.frrMs;
          this.log(`${sv.id}: commutazione TI-LFA su percorso di backup (~${this.cfg.frrMs} ms)`);
        } else this.log(`${sv.id}: percorso cambiato (riconvergenza pianificata, make-before-break)`);
      }
      if (prev && !nl) { s.outage[sv.id] = true; this.log(`${sv.id}: SERVIZIO FUORI (nessun percorso alternativo)`); }
      if (!prev && nl && s.outage[sv.id]) { s.outage[sv.id] = false; this.log(`${sv.id}: servizio ripristinato`); }
      s.svcLinks[sv.id] = nl;
      const desc = this.pathDesc(sv, e), old = s.pathDesc[sv.id];
      if (old && JSON.stringify(old) !== JSON.stringify(desc)) {
        s.pathLog.push({ t: s.t, svc: sv.id, from: old, to: desc, latencyBefore: s.lastLat[sv.id] == null ? null : +s.lastLat[sv.id].toFixed(2), latency: e.latency == null ? null : +e.latency.toFixed(2),
          cause: !nl ? { kind: 'guasto', text: 'nessun percorso: servizio fuori' } : this.pathCause(prev, sv) });
        if (s.pathLog.length > 60) s.pathLog.shift();
      }
      s.pathDesc[sv.id] = desc; s.lastLat[sv.id] = e.latency;
      if (advance) {
        if (s.outage[sv.id]) s.disr[sv.id] = (s.disr[sv.id] || 0) + 1000;
        if (e.violations && e.violations.some((v) => v.type === 'LATENCY')) s.breachSec[sv.id] = (s.breachSec[sv.id] || 0) + 1;
      }
    }
  }

  updateAlarms() {
    const s = this.s, th = this.cfg.thresholds, want = new Map();
    const add = (key, sev, type, src, text, extra) => want.set(key, { sev, type, src, text, layer: ALARM_LAYER[type] || 'altro', root: ALARM_ROOTS.has(type), ...extra });
    for (const l of this.cfg.links) {
      if (!this.linkUp(l)) {
        for (const [n, p] of [[l.a, l.portA], [l.b, l.portB]]) {
          if (s.nodeDown[n]) continue;
          add(`LD:${l.id}:${n}`, 'critical', 'LINK_DOWN', `${n}:${p}`, `Porta ${p} down (link ${l.id})`, { link: l.id, node: n });
          add(`LS:${l.id}:${n}`, 'critical', 'LOS', `${n}:${p}`, `Perdita di segnale ottico (LOS) su ${p}`, { link: l.id, node: n });
          add(`BF:${l.id}:${n}`, 'major', 'BFD_DOWN', `${n}:${p}`, `Sessione BFD down su ${p}`, { link: l.id, node: n });
          add(`IS:${l.id}:${n}`, 'major', 'ISIS_ADJ_DOWN', `${n}:${p}`, `Adiacenza IS-IS persa su ${p}`, { link: l.id, node: n });
        }
      } else {
        const t = this.tel[l.id];
        if (t.rx < th.rxLow) add(`RX:${l.id}`, 'minor', 'RX_POWER_LOW', l.id, `Potenza ottica RX bassa su ${l.id}: ${t.rx} dBm`, { link: l.id });
        if (t.err > th.errors) add(`ER:${l.id}`, 'minor', 'ERRORS_HIGH', l.id, `Errori FCS elevati su ${l.id}: ${t.err}/s`, { link: l.id });
        const dly = th.latencyMs || 2;
        if (t.jit - (l.jitter || 0.05) > (th.jitterMs || 1)) add(`JT:${l.id}`, 'major', 'JITTER_HIGH', l.id, `Jitter elevato su ${l.id}: ${t.jit} ms (baseline ${l.jitter || 0.05} ms)`, { link: l.id });
        if (t.owd - l.delay > dly) add(`DL:${l.id}`, 'major', 'DELAY_HIGH', l.id, `Ritardo one-way elevato su ${l.id}: ${t.owd} ms (baseline ${l.delay} ms)`, { link: l.id });
        if (t.util > th.util) add(`UT:${l.id}`, 'major', 'UTIL_HIGH', l.id, `Utilizzo ${Math.round(t.util * 100)}% su ${l.id}`, { link: l.id });
      }
    }
    for (const n of this.cfg.nodes) if (s.nodeDown[n.id]) {
      add(`ND:${n.id}`, 'critical', 'NODE_UNREACHABLE', n.id, `Nodo ${n.id} non raggiungibile`, { node: n.id });
      add(`SN:${n.id}`, 'major', 'SNMP_TIMEOUT', n.id, `Nessuna risposta SNMP da ${n.id} (${n.mgmt || n.sys})`, { node: n.id });
      add(`GN:${n.id}`, 'major', 'GNMI_STREAM_LOST', n.id, `Stream gNMI di telemetria perso da ${n.id}`, { node: n.id });
    }
    // sessioni iBGP VPN-IPv4 tra i PE (estremi dei servizi): cadono quando il peer non è più raggiungibile via IGP
    const pes = [...new Set(this.cfg.services.flatMap((sv) => [sv.a, ...[].concat(sv.b)]))].sort();
    for (const x of pes) for (const y of pes) {
      if (x === y || s.nodeDown[x] || this.spf(x, y)) continue;
      add(`BG:${x}>${y}`, 'major', 'BGP_SESSION_DOWN', `${x}→${y}`, `Sessione iBGP VPN-IPv4 ${x} → ${y} caduta (peer non raggiungibile)`, { node: x });
    }
    // protezione e tunnel: link del percorso base caduti
    for (const sv of this.cfg.services) {
      const e = this.cur.svc[sv.id], base = s.basePath[sv.id] || [], broken = base.filter((id) => !this.linkUp(this.links[id]));
      if (!broken.length) continue;
      for (const lid of broken) {
        const l = this.links[lid], plr = [l.a, l.b].find((n) => !s.nodeDown[n]);
        if (plr && e.up) add(`FR:${sv.id}:${lid}`, 'warning', 'FRR_ACTIVE', `${plr}`, `TI-LFA attiva su ${plr}: traffico di ${sv.id} deviato dal link ${lid}`, { link: lid, node: plr, svc: sv.id });
      }
      if (!e.up) for (const n of [sv.a, ...[].concat(sv.b)]) if (!s.nodeDown[n]) add(`LP:${sv.id}:${n}`, 'critical', 'SR_TE_LSP_DOWN', n, `LSP SR-TE del servizio ${sv.id} non operativo su ${n}`, { node: n, svc: sv.id });
    }
    // istanze di servizio e applicazioni sugli host
    for (const sv of this.cfg.services) {
      const e = this.cur.svc[sv.id];
      if (e.up) continue;
      for (const n of [sv.a, ...[].concat(sv.b)]) if (!s.nodeDown[n]) add(`SI:${sv.id}:${n}`, 'major', 'SERVICE_INSTANCE_DOWN', n, `Istanza di servizio ${sv.id} non operativa su ${n}`, { node: n, svc: sv.id });
      for (const hid of sv.hosts || []) add(`AP:${sv.id}:${hid}`, 'major', 'APP_PEER_LOST', hid, `${hid}: ${sv.kind} senza comunicazione con il peer`, { svc: sv.id, host: hid });
    }
    for (const h of this.cfg.hosts || []) if (h.attach.every((a) => s.nodeDown[a.node])) add(`HU:${h.id}`, 'major', 'HOST_UNREACHABLE', h.id, `Host ${h.id} non raggiungibile: tutti gli apparati di accesso sono giù`, { host: h.id });
    for (const sv of this.cfg.services) {
      const e = this.cur.svc[sv.id];
      if (!e.up) add(`SD:${sv.id}`, 'critical', 'SERVICE_DOWN', sv.id, `Servizio ${sv.id} fuori`, { svc: sv.id });
      else {
        if (e.violations.some((v) => v.type === 'UNPROTECTED')) add(`PL:${sv.id}`, 'major', 'PROTECTION_LOST', sv.id, `Servizio critico ${sv.id} senza protezione TI-LFA completa`, { svc: sv.id });
        if (e.violations.some((v) => v.type === 'JITTER')) add(`SJ:${sv.id}`, 'major', 'SLA_BREACH', sv.id, `Jitter ${e.jitter.toFixed(2)} ms oltre SLA ${sv.jitterSla} ms su ${sv.id}`, { svc: sv.id });
        if (e.violations.some((v) => v.type === 'LATENCY')) add(`SB:${sv.id}`, 'major', 'SLA_BREACH', sv.id, `Latenza ${e.latency.toFixed(1)} ms oltre SLA ${sv.sla} ms su ${sv.id}`, { svc: sv.id });
        if (s.basePath[sv.id] && e.path.links.join() !== s.basePath[sv.id].join() && [...e.path.links, ...s.basePath[sv.id]].some((id) => !this.linkUp(this.links[id])))
          add(`SR:${sv.id}`, 'warning', 'SERVICE_REROUTED', sv.id, `Servizio ${sv.id} instradato su percorso di backup`, { svc: sv.id });
      }
    }
    const active = new Map(s.alarms.filter((a) => a.state === 'active').map((a) => [a.key, a]));
    for (const [key, w] of want) if (!active.has(key)) s.alarms.push({ id: `A-${String(++s.alarmSeq).padStart(4, '0')}`, key, t: s.t, state: 'active', ...w });
    for (const [key, a] of active) if (!want.has(key)) { a.state = 'cleared'; a.clearedAt = s.t; }
    if (s.alarms.length > 600) s.alarms = s.alarms.slice(-600);
  }

  recompute(advance) {
    this.cur = this.evaluate();
    this.account(advance);
    this.tel = this.computeTelemetry(advance);
    this.updateAlarms();
  }

  step() {
    const s = this.s; s.t += 1;
    for (const [lid, d] of Object.entries(s.degr)) {
      if (d.sev < 1) {
        d.sev = Math.min(1, d.sev + d.rate);
        if (d.sev >= 1 && !s.linkDown[lid]) { s.linkDown[lid] = true; this.log(`Link ${lid}: degrado oltre soglia, perdita di segnale (LOS)`); }
      }
    }
    this.reoptLsps(false);
    this.recompute(true);
  }

  // ---- guasti ed azioni -------------------------------------------------
  inject(type, target, params = {}) {
    const s = this.s;
    if (type === 'link_down') { this.must(this.links[target], 'link'); s.linkDown[target] = true; this.log(`GUASTO: taglio fibra su ${target}`); }
    else if (type === 'link_degrade') { this.must(this.links[target], 'link'); s.degr[target] = { sev: 0.02, rate: params.rate || this.cfg.degradeRate || 0.02 }; this.log(`GUASTO (silenzioso): degrado ottico su ${target}`); }
    else if (type === 'latency_up') { this.must(this.links[target], 'link'); s.lat[target] = params.ms || 12; this.log(`GUASTO (prestazioni): +${s.lat[target]} ms di ritardo su ${target}`); }
    else if (type === 'jitter_up') { this.must(this.links[target], 'link'); s.jit[target] = params.ms || 3; this.log(`GUASTO (prestazioni): +${s.jit[target]} ms di jitter su ${target}`); }
    else if (type === 'node_down') { this.must(this.nodes[target], 'nodo'); s.nodeDown[target] = true; this.log(`GUASTO: nodo ${target} spento`); }
    else if (type === 'congestion') { const id = target || this.cfg.defaults.congestion; this.must(this.services[id], 'servizio'); s.demand[id] = params.mbps || 960; this.log(`EVENTO: picco di traffico su ${id} (${s.demand[id]} Mbps)`); }
    else if (type === 'bad_change') {
      return this.applyChange({ type: 'admin_down_link', link: target || this.cfg.defaults.bad_change, note: 'manutenzione programmata: uplink di backup spento e dimenticato' }, 'operator');
    } else throw new Error(`tipo di guasto sconosciuto: ${type}`);
    this.recompute(false);
    return { ok: true };
  }
  must(x, what) { if (!x) throw new Error(`${what} inesistente`); }

  clear(type, target) {
    const s = this.s;
    if (type === 'link_down') delete s.linkDown[target];
    else if (type === 'link_degrade') { delete s.degr[target]; delete s.linkDown[target]; }
    else if (type === 'latency_up') delete s.lat[target];
    else if (type === 'jitter_up') delete s.jit[target];
    else if (type === 'node_down') delete s.nodeDown[target];
    else if (type === 'congestion') { const id = target || this.cfg.defaults.congestion; s.demand[id] = this.services[id].demand; }
    this.log(`RIPARAZIONE: ${type} ${target || ''}`); this.recompute(false);
  }

  applyChange(a, by) {
    const s = this.s; let rec;
    if (a.type === 'set_isis_metric') {
      const l = this.links[a.link]; this.must(l, 'link');
      rec = { id: `CHG-${String(++s.chgSeq).padStart(3, '0')}`, t: s.t, type: a.type, link: a.link, from: this.metric(l), to: a.to, by, note: a.note || '' };
      s.metricOv[a.link] = a.to;
    } else if (a.type === 'apply_rate_limit') {
      this.must(this.services[a.service], 'servizio');
      rec = { id: `CHG-${String(++s.chgSeq).padStart(3, '0')}`, t: s.t, type: a.type, service: a.service, from: s.rateLimit[a.service] !== undefined ? s.rateLimit[a.service] : null, to: a.mbps, by, note: a.note || '' };
      s.rateLimit[a.service] = a.mbps;
    } else if (a.type === 'set_sdp_transport') {
      const sv = this.services[a.service]; this.must(sv, 'servizio'); const l = this.lspOf(sv), prev = this.s.sdp[a.service] || null;
      if (a.transport === 'lsp') {
        const path = a.path || 'primary'; if (!l) throw new Error('nessun LSP pre-configurato per il servizio');
        if (!['primary', 'secondary'].includes(path) || !l.ends.every((e) => e[path])) throw new Error(`percorso LSP «${path}» inesistente`);
        s.sdp[a.service] = { transport: 'lsp', path, lsp: l.id };
      } else if (a.transport === 'sr-isis') delete s.sdp[a.service];
      else throw new Error('transport non valido');
      const d = (b) => (b ? `lsp ${l.id} (${b.path})` : 'sr-isis');
      rec = { id: `CHG-${String(++s.chgSeq).padStart(3, '0')}`, t: s.t, type: a.type, service: a.service, from: d(prev), to: d(s.sdp[a.service]), prev, by, note: a.note || '' };
    } else if (a.type === 'admin_down_link') {
      const l = this.links[a.link]; this.must(l, 'link');
      rec = { id: `CHG-${String(++s.chgSeq).padStart(3, '0')}`, t: s.t, type: a.type, link: a.link, from: 'up', to: 'admin-down', by, note: a.note || '' };
      s.linkDown[a.link] = true;
    } else if (a.type === 'rollback_change') {
      const c = s.changes.find((x) => x.id === a.change_id); if (!c) throw new Error('change inesistente');
      if (c.type === 'set_isis_metric') { if (c.from === this.links[c.link].baseMetric) delete s.metricOv[c.link]; else s.metricOv[c.link] = c.from; }
      else if (c.type === 'admin_down_link') delete s.linkDown[c.link];
      else if (c.type === 'set_sdp_transport') { if (c.prev) s.sdp[c.service] = c.prev; else delete s.sdp[c.service]; }
      else if (c.type === 'apply_rate_limit') { if (c.from === null) delete s.rateLimit[c.service]; else s.rateLimit[c.service] = c.from; }
      c.rolledBack = true;
      rec = { id: `CHG-${String(++s.chgSeq).padStart(3, '0')}`, t: s.t, type: 'rollback_change', of: c.id, by, note: `rollback di ${c.id}` };
    } else throw new Error(`azione sconosciuta: ${a.type}`);
    s.changes.push(rec);
    this.log(`CHANGE ${rec.id} (${by}): ${rec.type} ${rec.link || rec.service || rec.of} ${rec.from !== undefined ? rec.from + ' → ' + rec.to : ''}`);
    this.recompute(false);
    return rec;
  }

  faults() {
    const s = this.s, f = [];
    for (const k of Object.keys(s.linkDown)) f.push({ type: s.degr[k] ? 'link_degrade (LOS)' : 'link_down', target: k });
    for (const [k, d] of Object.entries(s.degr)) if (!s.linkDown[k]) f.push({ type: 'link_degrade', target: k, severity: +d.sev.toFixed(2) });
    for (const [k, ms] of Object.entries(s.lat)) f.push({ type: 'latency_up', target: k, ms });
    for (const [k, ms] of Object.entries(s.jit)) f.push({ type: 'jitter_up', target: k, ms });
    for (const k of Object.keys(s.nodeDown)) f.push({ type: 'node_down', target: k });
    for (const sv of this.cfg.services) if (s.demand[sv.id] !== sv.demand) f.push({ type: 'congestion', target: sv.id, mbps: s.demand[sv.id] });
    return f;
  }

  view() {
    const s = this.s, cur = this.cur;
    return {
      t: s.t,
      nodes: this.cfg.nodes.map((n) => ({ ...n, up: !s.nodeDown[n.id] })),
      hosts: (this.cfg.hosts || []).map((h) => ({ ...h, up: h.attach.some((a) => !s.nodeDown[a.node]) })),
      links: this.cfg.links.map((l) => ({
        id: l.id, a: l.a, b: l.b, portA: l.portA, portB: l.portB, bw: l.bw, baseMetric: l.baseMetric, metric: this.metric(l),
        up: this.linkUp(l), util: +this.tel[l.id].util.toFixed(3), rx: this.tel[l.id].rx, err: this.tel[l.id].err,
        delayMs: this.tel[l.id].delayMs, owdMs: this.tel[l.id].owd, baseDelayMs: l.delay, jitterMs: this.tel[l.id].jit, baseJitterMs: l.jitter || 0.05, bfd: this.tel[l.id].bfd, load: cur.link[l.id].load
      })),
      services: this.cfg.services.map((sv) => {
        const e = cur.svc[sv.id];
        return {
          id: sv.id, name: sv.name, kind: sv.kind, a: sv.a, b: sv.b, critical: sv.critical, sla: sv.sla, up: e.up,
          path: e.path ? e.path.nodes : null, links: e.path ? e.path.links : null,
          latency: e.latency === null || e.latency === undefined ? null : +e.latency.toFixed(2), jitter: e.jitter === undefined ? null : +e.jitter.toFixed(2), jitterSla: sv.jitterSla || null, protected: e.protected,
          violations: e.violations || [], demand: s.demand[sv.id], rateLimit: s.rateLimit[sv.id] !== undefined ? s.rateLimit[sv.id] : null,
          tunnel: this.tunnelInfo(sv), hasLsp: !!this.lspOf(sv), transport: this.lspMode(sv) ? 'lsp' : 'sr-isis', lspPath: this.lspMode(sv) ? s.sdp[sv.id].path : null, lspName: this.lspMode(sv) ? [0, 1].map((i) => this.lspActive(sv, i)).map((x, i) => `${this.lspOf(sv).ends[i].lsp} (${x ? (x.which === 'primary' ? 'principale' : 'backup') : 'giù'})`) : null,
          disruptionMs: s.disr[sv.id] || 0, breachSec: s.breachSec[sv.id] || 0
        };
      }),
      pathChanges: s.pathLog.slice(-30).reverse(),
      alarms: s.alarms.slice(-200).reverse(),
      activeAlarms: s.alarms.filter((a) => a.state === 'active').length,
      rawAlarmsTotal: s.alarmSeq,
      events: s.events.slice(-25).reverse(),
      changes: s.changes.slice(-20).reverse(),
      faults: this.faults()
    };
  }
}

module.exports = { Sim, prepareConfig, clone };

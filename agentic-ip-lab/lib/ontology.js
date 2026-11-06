'use strict';
// Ontologia di dominio: entità (Nodo, Porta, Link, Servizio, Intento, Change) e relazioni tipizzate,
// ricavate dalla configurazione e dallo stato corrente della rete.
function build(sim) {
  const { cfg, s, cur } = sim, E = {}, add = (id, type, attrs) => (E[id] = { id, type, attrs, rel: [] });
  const rel = (a, r, b) => { E[a].rel.push({ rel: r, to: b }); };
  for (const n of cfg.nodes) add(n.id, 'Node', { role: n.role, up: !s.nodeDown[n.id] });
  for (const l of cfg.links) {
    add(l.id, 'Link', { a: l.a, b: l.b, metric: sim.metric(l), baseMetric: l.baseMetric, bwMbps: l.bw, up: sim.linkUp(l), delayMs: l.delay });
    for (const [n, p] of [[l.a, l.portA], [l.b, l.portB]]) {
      const pid = `${n}:${p}`; add(pid, 'Port', { node: n, name: p });
      rel(pid, 'belongs_to', n); rel(l.id, 'terminates_on', pid); rel(n, 'has_port', pid);
    }
    rel(l.id, 'connects', l.a); rel(l.id, 'connects', l.b); rel(l.a, 'adjacent_via', l.id); rel(l.b, 'adjacent_via', l.id);
  }
  for (const h of cfg.hosts || []) {
    add(h.id, 'Host', { up: h.attach.some((a) => !s.nodeDown[a.node]), nics: h.attach.map((a) => `${a.nic}${a.ip ? ' ' + a.ip : ''} ↔ ${a.node}:${a.port}`) });
    for (const n of new Set(h.attach.map((a) => a.node))) { rel(h.id, 'attached_to', n); rel(n, 'hosts', h.id); }
  }
  for (const sv of cfg.services) {
    const e = cur.svc[sv.id];
    add(sv.id, 'Service', { name: sv.name, kind: sv.kind, critical: sv.critical, up: e.up, latencyMs: e.latency, protected: e.protected });
    rel(sv.id, 'from', sv.a); for (const b of [].concat(sv.b)) rel(sv.id, 'to', b);
    const iid = `INTENT:${sv.id}`;
    add(iid, 'Intent', { text: `latenza ≤ ${sv.sla} ms${sv.jitterSla ? ` e jitter ≤ ${sv.jitterSla} ms` : ''}${sv.critical ? ' e percorso protetto (TI-LFA)' : ''}`, slaMs: sv.sla, jitterSlaMs: sv.jitterSla || null, requireProtection: sv.critical });
    for (const h of sv.hosts || []) rel(h, 'terminates', sv.id);
    rel(sv.id, 'has_intent', iid); rel(iid, 'applies_to', sv.id);
    if (e.path) for (const lid of e.path.links) { rel(sv.id, 'carried_by', lid); rel(lid, 'carries', sv.id); }
  }
  for (const c of s.changes) {
    add(c.id, 'Change', { type: c.type, by: c.by, from: c.from, to: c.to, t: c.t, rolledBack: !!c.rolledBack });
    if (c.link) { rel(c.id, 'modified', c.link); rel(c.link, 'modified_by', c.id); }
    if (c.service) { rel(c.id, 'modified', c.service); rel(c.service, 'modified_by', c.id); }
  }
  return E;
}
function entity(sim, id) { const E = build(sim); return E[id] || null; }
function impactOf(sim, elements) {
  const E = build(sim), svcs = new Set(), links = new Set();
  for (const el of elements) {
    if (!E[el]) continue;
    if (E[el].type === 'Link') links.add(el);
    if (E[el].type === 'Node') E[el].rel.filter((r) => r.rel === 'adjacent_via').forEach((r) => links.add(r.to));
    if (E[el].type === 'Service') svcs.add(el);
    if (E[el].type === 'Host') E[el].rel.filter((r) => r.rel === 'terminates').forEach((r) => svcs.add(r.to));
  }
  const role = {};
  for (const l of links) E[l].rel.filter((r) => r.rel === 'carries').forEach((r) => { svcs.add(r.to); role[r.to] = 'primario'; });
  // dopo un guasto i servizi sono già stati reinstradati: conta anche chi usava questi link nel percorso normale...
  for (const [id, base] of Object.entries(sim.s.basePath || {})) if (base && base.some((l) => links.has(l))) { svcs.add(id); role[id] = 'primario'; }
  // ...e chi li usa come percorso di backup (non li attraversa, ma perde la protezione se spariscono)
  for (const [id, bk] of Object.entries(sim.s.baseBackup || {})) if (bk.some((l) => links.has(l)) && !role[id]) { svcs.add(id); role[id] = 'backup'; }
  return { links: [...links], services: [...svcs].map((id) => ({ id, role: role[id] || 'diretto', ...E[id].attrs, intent: E[E[id].rel.find((r) => r.rel === 'has_intent').to].attrs })) };
}
module.exports = { build, entity, impactOf };

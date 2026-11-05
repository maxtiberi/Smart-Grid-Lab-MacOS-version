'use strict';
// Digital twin: copia isolata della rete (stesso modello, stesso stato) su cui provare le modifiche PRIMA di applicarle.
const { Sim, clone } = require('./sim');

function simulate(sim, actions) {
  const twin = new Sim(sim.cfg, sim.s, { noise: false });
  const before = snapshot(twin);
  const applied = [];
  for (const a of actions) {
    try { twin.applyChange(a, 'twin'); applied.push({ ...a, ok: true }); }
    catch (e) { applied.push({ ...a, ok: false, error: e.message }); }
  }
  const after = snapshot(twin);
  const key = (v) => `${v.svc}:${v.type}`;
  const b = new Set(before.violations.map(key)), a = new Set(after.violations.map(key));
  const newViolations = after.violations.filter((v) => !b.has(key(v)));
  const resolved = before.violations.filter((v) => !a.has(key(v)));
  const rerouted = Object.keys(after.svc).filter((id) => (before.svc[id].links || []).join() !== (after.svc[id].links || []).join());
  const critDelta = Object.keys(after.svc).filter((id) => sim.services[id].critical).map((id) => ({
    id, before: before.svc[id].latency, after: after.svc[id].latency,
    delta: before.svc[id].latency != null && after.svc[id].latency != null ? +(after.svc[id].latency - before.svc[id].latency).toFixed(2) : null
  }));
  return { applied, before, after, newViolations, resolved, rerouted, critDelta, maxUtilBefore: +before.maxUtil.toFixed(3), maxUtilAfter: +after.maxUtil.toFixed(3) };
}
function snapshot(sim) {
  const svc = {};
  for (const sv of sim.cfg.services) { const e = sim.cur.svc[sv.id]; svc[sv.id] = { up: e.up, latency: e.latency == null ? null : +e.latency.toFixed(2), links: e.path ? e.path.links : null, protected: e.protected }; }
  return { svc, violations: sim.cur.violations, maxUtil: sim.cur.maxUtil };
}
module.exports = { simulate };

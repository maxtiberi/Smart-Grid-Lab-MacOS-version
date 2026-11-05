'use strict';
// Differenze tra config.json e la topologia del lab (output di labtopology.summarize). Lista vuota = allineati.
const { prepareConfig } = require('./sim');
function diff(rawCfg, lab) {
  const cfg = prepareConfig(rawCfg), out = [];
  const set = (a) => new Set(a), minus = (a, b) => [...a].filter((x) => !b.has(x));
  const cmp = (what, mine, theirs) => {
    for (const x of minus(mine, theirs)) out.push(`${what}: «${x}» è in config.json ma non nel lab`);
    for (const x of minus(theirs, mine)) out.push(`${what}: «${x}» è nel lab ma non in config.json`);
  };
  cmp('router', set(cfg.nodes.map((n) => `${n.id} ${n.mgmt}`)), set(lab.routers.map((n) => `${n.id} ${n.mgmt}`)));
  const ends = (l) => [`${l.a}:${l.portA}`, `${l.b}:${l.portB}`].sort().join(' <-> ');
  cmp('link', set(cfg.links.map(ends)), set(lab.links));
  const att = [];
  for (const h of cfg.hosts || []) for (const a of h.attach) att.push(`${h.id}:${a.nic} <-> ${a.node}:${a.port}`);
  cmp('attacco host', set(att), set(lab.hostLinks));
  return out;
}
module.exports = { diff };

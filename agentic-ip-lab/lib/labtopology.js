'use strict';
// Legge la topologia del lab containerlab («network.yaml») senza dipendenze: nodi (kind, mgmt-ipv4) e link (endpoints).
// È la fonte di verità con cui config.json deve restare allineato (vedi tests/ e bin/check-lab.js).
const fs = require('fs'), path = require('path');

function parse(text) {
  const nodes = {}, links = []; let cur = null, sec = null;
  for (const raw of text.split('\n')) {
    const l = raw.replace(/\s+#.*$/, '').replace(/^\s*#.*$/, '');
    if (/^\s{2}nodes:\s*$/.test(l)) { sec = 'nodes'; continue; }
    if (/^\s{2}links:\s*$/.test(l)) { sec = 'links'; continue; }
    if (sec === 'nodes') {
      let m;
      if ((m = l.match(/^\s{4}([A-Za-z0-9_.-]+):\s*$/))) { cur = nodes[m[1]] = { id: m[1] }; continue; }
      if (cur && (m = l.match(/^\s{6}kind:\s*(\S+)/))) cur.kind = m[1];
      if (cur && (m = l.match(/^\s{6}mgmt-ipv4:\s*(\S+)/))) cur.mgmt = m[1];
    } else if (sec === 'links') {
      const m = l.match(/endpoints:\s*\[\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\]/);
      if (m) links.push(m.slice(1, 3).map((e) => { const i = e.indexOf(':'); return { node: e.slice(0, i), port: e.slice(i + 1) }; }));
    }
  }
  return { nodes, links };
}

// Mette in forma confrontabile: router (nokia_srsim), host (linux con link), link router-router e attacchi host.
function summarize(topo) {
  const routers = Object.values(topo.nodes).filter((n) => n.kind === 'nokia_srsim');
  const isRouter = (n) => topo.nodes[n] && topo.nodes[n].kind === 'nokia_srsim';
  const key = (a, b) => [`${a.node}:${a.port}`, `${b.node}:${b.port}`].sort().join(' <-> ');
  const rr = topo.links.filter(([a, b]) => isRouter(a.node) && isRouter(b.node)).map(([a, b]) => key(a, b)).sort();
  const hostLinks = topo.links.filter(([a, b]) => isRouter(a.node) !== isRouter(b.node)).map(([a, b]) => (isRouter(a.node) ? [b, a] : [a, b]))
    .map(([h, r]) => `${h.node}:${h.port} <-> ${r.node}:${r.port}`).sort();
  return { routers: routers.map((n) => ({ id: n.id, mgmt: n.mgmt })).sort((x, y) => x.id.localeCompare(y.id)), links: rr, hostLinks };
}

function load(file) { return summarize(parse(fs.readFileSync(file, 'utf8'))); }
const fixture = path.join(__dirname, '..', 'tests', 'fixtures', 'smart-grid.topology.json');
// config.lab.topologyFile può essere un percorso o una lista di candidati (relativi alla radice del progetto): vale il primo che esiste.
function resolveFile(spec) {
  const list = [].concat(spec), root = path.join(__dirname, '..');
  return list.map((f) => path.resolve(root, f)).find((f) => fs.existsSync(f)) || path.resolve(root, list[0]);
}
module.exports = { parse, summarize, load, fixture, resolveFile };

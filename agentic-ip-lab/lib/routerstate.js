'use strict';
// Letture di SOLA LETTURA dello stato dei router (gNMI Get su /state/…), per le domande dell'operatore a Claude.
// Nessuna scrittura: il percorso deve iniziare con /state/ e il comando è sempre un «get» (mai set/delete/subscribe).
const BASE = '/state/router[router-name=Base]';
const MAX_LINES = 80;

// Argomenti pronti: evitano a Claude di indovinare i percorsi YANG di SR OS.
const topics = (isis) => ({
  system: { desc: 'nome, versione e uptime del router', paths: ['/state/system/oper-name', '/state/system/version/version-number', '/state/system/up-time'] },
  ports: { desc: 'stato operativo di tutte le porte', paths: ['/state/port[port-id=*]/oper-state'] },
  interfaces: { desc: 'stato operativo delle interfacce IP (router Base)', paths: [`${BASE}/interface[interface-name=*]/oper-state`] },
  isis: { desc: 'stato di IS-IS e delle sue interfacce', paths: [`${BASE}/isis[isis-instance=${isis}]/oper-state`, `${BASE}/isis[isis-instance=${isis}]/interface[interface-name=*]/oper-state`] },
  isis_adjacencies: { desc: 'adiacenze IS-IS: stato, vicino (IP e system-id), livello, uptime', paths: [`${BASE}/isis[isis-instance=${isis}]/interface[interface-name=*]/adjacency`], keep: /\/(level|oper-state|uptime|expires-in|neighbor\/ipv4|neighbor\/system-id): / },
  bgp: { desc: 'sessioni BGP: vicino e stato della sessione', paths: [`${BASE}/bgp/neighbor[ip-address=*]/statistics/session-state`] },
  lsps: { desc: 'LSP SR-TE: stato operativo e percorso attivo', paths: [`${BASE}/mpls/lsp[lsp-name=*]/oper-state`, `${BASE}/mpls/lsp[lsp-name=*]/active-path`] },
  sdp: { desc: 'SDP del servizio: tipo di trasporto attivo e dettagli', paths: ['/state/service/sdp'], keep: /\/(active-lsp-type|oper-state|admin-state|far-end[^:]*|delivery-type|signaling[^:]*): / },
});
const TOPIC_NAMES = Object.keys(topics(1));
const PATH_RE = /^\/state\/[A-Za-z0-9_\-\[\]=*./,: ]{1,300}$/;

// Restituisce { paths, keep, label } oppure { error }.
function resolve({ topic, path } = {}, isis = 1) {
  if (path) {
    if (!PATH_RE.test(path) || path.includes('..')) return { error: 'percorso non valido: deve iniziare con /state/ (sola lettura)' };
    return { paths: [path], label: path };
  }
  const t = topics(isis)[topic];
  if (!t) return { error: `argomento sconosciuto «${topic}»: usa ${TOPIC_NAMES.join(', ')} oppure un percorso /state/…` };
  return { paths: t.paths, keep: t.keep, label: topic };
}

// «--format flat» → righe «percorso: valore», accorciate e limitate.
function compactOut(out, keep, max = MAX_LINES) {
  let lines = String(out || '').split('\n').map((l) => l.trim()).filter(Boolean)
    .map((l) => l.replace(/^state\/router\[router-name=Base\]\//, '').replace(/^state\//, '').replace(/nokia-state:/g, ''));
  if (keep) { const k = lines.filter((l) => keep.test(l)); if (k.length) lines = k; }
  const total = lines.length;
  return { lines: lines.slice(0, max), total, truncated: total > max };
}
module.exports = { topics, TOPIC_NAMES, resolve, compactOut, MAX_LINES };

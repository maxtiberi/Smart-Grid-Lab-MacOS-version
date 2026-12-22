'use strict';
// lib/cli.js — terminale di services.html: comandi in SOLA LETTURA sui router, via SSH (MD-CLI).
//
//   GET  /api/cli            → { enabled, tokenRequired, allow, nodes }
//   POST /api/cli {node,cmd} → { node, cmd, output, ms, truncated }
//
// Ammessi solo «show …», «ping …» e «traceroute …», con i filtri «| match», «| count», «| no-more».
// Rifiutati: configurazione, admin, file, clear, tools, redirezioni (>), caratteri di controllo e
// qualsiasi tentativo di concatenare comandi. Un comando alla volta per router, timeout, output troncato.
// Token facoltativo: variabile SMARTGRID_CLI_TOKEN o config.json «cli.token» → intestazione X-CLI-Token.
// «cli.enabled: false» in config.json disattiva l'endpoint.

const fs = require('fs');
const path = require('path');

const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const CFG = CONFIG.cli || {};
const ENABLED = CFG.enabled !== false;
const TOKEN = process.env.SMARTGRID_CLI_TOKEN || CFG.token || '';
const NODES = Object.values(CONFIG.mplsNetwork.nodes).map(n => n.name);
const MAX_LEN = 200, MAX_OUT = 64 * 1024, MAX_LINES = 600, MAX_PING = 10;
const VERBS = ['show', 'ping', 'traceroute'];
const PIPES = ['match', 'count', 'no-more'];
const busy = new Set();

// Restituisce { cmd } normalizzato oppure { error }.
function check(raw) {
    const cmd = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    if (!cmd) return { error: 'comando vuoto' };
    if (cmd.length > MAX_LEN) return { error: `comando troppo lungo (max ${MAX_LEN} caratteri)` };
    // solo caratteri «innocui»: niente ; > < ` $ ! # \ & ( ) { } [ ] né caratteri di controllo
    if (/[\r\n]/.test(String(raw)) || !/^[A-Za-z0-9 _.:/"'=,@|*+\-]+$/.test(cmd)) return { error: 'caratteri non ammessi nel comando' };
    const [main, ...pipes] = cmd.split('|').map(s => s.trim());
    const verb = main.split(' ')[0].toLowerCase();
    if (!VERBS.includes(verb)) return { error: `solo comandi in lettura: ${VERBS.join(', ')}` };
    for (const p of pipes) if (!PIPES.includes((p.split(' ')[0] || '').toLowerCase())) return { error: `filtri ammessi dopo «|»: ${PIPES.join(', ')}` };
    if (verb === 'ping') {
        const m = main.match(/\bcount (\d+)/);
        if (m && Number(m[1]) > MAX_PING) return { error: `ping: count al massimo ${MAX_PING}` };
        if (/\b(interval|flood|rapid)\b/i.test(main)) return { error: 'ping: opzioni interval/rapid non ammesse' };
        if (!m) return { cmd: main + ` count 3` + (pipes.length ? ' | ' + pipes.join(' | ') : '') };
    }
    return { cmd };
}

// Estrae dall'uscita della sessione SSH la sola risposta al comando (tra l'eco del comando e il prompt seguente).
function extract(out, cmd) {
    const i = out.indexOf('# ' + cmd + '\n');
    if (i < 0) return out.trim();
    let body = out.slice(i + cmd.length + 3);
    const end = body.search(/\n\[[^\]\n]*\]\n[A-Z]:\S+# /);
    if (end >= 0) body = body.slice(0, end);
    // gli indicatori di avanzamento di SR OS («.» seguito da backspace) e gli altri caratteri di controllo
    let prev; do { prev = body; body = body.replace(/[^\n\x08]\x08/g, ''); } while (body !== prev);
    return body.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').replace(/^\n+|\s+$/g, '');
}

function trunc(s) {
    let t = false;
    if (s.length > MAX_OUT) { s = s.slice(0, MAX_OUT); t = true; }
    const lines = s.split('\n');
    if (lines.length > MAX_LINES) { s = lines.slice(0, MAX_LINES).join('\n'); t = true; }
    return { text: s, truncated: t };
}

function body(req) {
    return new Promise(resolve => { let b = ''; req.on('data', d => { b += d; if (b.length > 4096) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve(null); } }); });
}
function send(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }

async function handle(req, res, sros) {
    if (req.method === 'GET') return send(res, 200, { enabled: ENABLED, tokenRequired: !!TOKEN, allow: VERBS, pipes: PIPES, nodes: NODES });
    if (req.method !== 'POST') return send(res, 405, { error: 'metodo non ammesso' });
    if (!ENABLED) return send(res, 403, { error: 'terminale disattivato (config.json «cli.enabled»)' });
    if (TOKEN && req.headers['x-cli-token'] !== TOKEN) return send(res, 401, { error: 'token mancante o errato' });
    const b = await body(req);
    if (!b) return send(res, 400, { error: 'richiesta non valida' });
    if (!NODES.includes(b.node)) return send(res, 400, { error: `router sconosciuto: ${b.node}` });
    const c = check(b.cmd);
    if (c.error) return send(res, 400, { error: c.error });
    if (busy.has(b.node)) return send(res, 429, { error: `${b.node}: un altro comando è in corso` });
    busy.add(b.node);
    const t0 = Date.now();
    try {
        const out = await sros(b.node, [c.cmd], c.cmd.startsWith('show') ? 20000 : 35000);
        const { text, truncated } = trunc(extract(out, c.cmd));
        send(res, 200, { node: b.node, cmd: c.cmd, output: text, ms: Date.now() - t0, truncated });
    } catch (e) {
        send(res, 500, { error: e.message });
    } finally { busy.delete(b.node); }
}

module.exports = { handle, check, extract, VERBS, PIPES };

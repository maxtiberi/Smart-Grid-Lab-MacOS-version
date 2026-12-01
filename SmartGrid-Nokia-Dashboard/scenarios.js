'use strict';
// Scenari PCE: applicano policy tramite il pce-bridge e iniettano guasti sui router (gNMI), poi verificano il risultato.
// Le definizioni sono in scenarios/scenarios.json (cartella del repository, accanto a SmartGrid-Nokia-Dashboard).
// Nessuna dipendenza npm. Usato da ping-service.js (rotte /api/pce/scenarios...) e dal CLI scenarios/run.py via HTTP.

const http = require('http');
const fs = require('fs');
const path = require('path');

module.exports = function createScenarios({ pceUrl, enabled, mplsCfg, NET, scenariosFile }) {
    const FILE = scenariosFile || [
        path.join(__dirname, '..', 'scenarios', 'scenarios.json'),
        path.join(__dirname, 'scenarios.json'),
    ].find(f => fs.existsSync(f));
    const creds = mplsCfg.credentials;
    const activeFaults = new Set();

    const load = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

    // ── bridge ────────────────────────────────────────────────────────────
    function bridge(method, p, body) {
        return new Promise((resolve) => {
            const data = body ? JSON.stringify(body) : null;
            const r = http.request(new URL(p, pceUrl), {
                method, timeout: 10000,
                headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
            }, (rs) => {
                let b = ''; rs.on('data', d => b += d);
                rs.on('end', () => { let j = null; try { j = JSON.parse(b); } catch {} resolve({ status: rs.statusCode, json: j }); });
            });
            r.on('timeout', () => r.destroy(new Error('timeout')));
            r.on('error', e => resolve({ status: 502, json: { error: e.message } }));
            if (data) r.write(data);
            r.end();
        });
    }

    // ── gNMI SET generico ─────────────────────────────────────────────────
    function gnmicSet(nodeKey, gpath, value) {
        const n = (mplsCfg.nodes || {})[nodeKey];
        if (!n) return Promise.reject(new Error(`nodo ${nodeKey} non in config.json`));
        return new Promise((resolve, reject) => {
            const proc = NET.spawnGnmic(['-a', `${n.host}:${n.gnmiPort}`, '-u', creds.username, '-p', creds.password, '--insecure',
                'set', '--update-path', gpath, '--update-value', String(value)], { timeout: 12000 });
            let err = '';
            proc.stderr.on('data', d => err += d);
            proc.on('error', e => reject(e));
            proc.on('close', c => c === 0 ? resolve() : reject(new Error(err.trim() || `gnmic set exit ${c}`)));
        });
    }

    async function setFault(def, id, on) {
        const f = def.faults[id];
        if (!f) throw new Error(`guasto ${id} sconosciuto`);
        const jobs = f.targets.map(t => f.kind === 'port'
            ? gnmicSet(t.node, `/configure/port[port-id=${t.port}]/admin-state`, on ? 'disable' : 'enable')
            : gnmicSet(t.node, `/configure/router[router-name=Base]/interface[interface-name=${t.interface}]/if-attribute/delay/static`, on ? t.apply : t.restore));
        const r = await Promise.allSettled(jobs);
        const bad = r.filter(x => x.status === 'rejected').map(x => x.reason.message);
        if (bad.length) throw new Error(bad.join('; '));
        on ? activeFaults.add(id) : activeFaults.delete(id);
    }

    // ── verifiche ─────────────────────────────────────────────────────────
    const linkSet = hops => new Set(hops.slice(1).map((h, i) => [hops[i], h].sort().join('~')));

    function evalCheck(c, byName) {
        const p = n => byName[n];
        const out = { text: c.text, text_en: c.text_en, ok: false, detail: '' };
        switch (c.type) {
            case 'path-via': {
                const x = p(c.policy);
                if (!x) { out.detail = 'LSP assente'; break; }
                const has = x.hops.includes(c.node);
                out.ok = has === (c.expect !== false);
                out.detail = x.hops.join(' → ');
                break;
            }
            case 'state': {
                const x = p(c.policy);
                out.ok = !!x && x.state === c.state;
                out.detail = x ? x.state : 'LSP assente';
                break;
            }
            case 'disjoint': {
                const a = p(c.a), b = p(c.b);
                if (!a || !b) { out.detail = 'LSP assente'; break; }
                const la = linkSet(a.hops), lb = linkSet(b.hops);
                const common = [...la].filter(l => lb.has(l));
                out.ok = common.length === 0;
                out.detail = common.length ? 'in comune: ' + common.join(', ') : `${a.hops.join('→')}  |  ${b.hops.join('→')}`;
                break;
            }
            case 'symmetric': {
                const f = p(c.fwd), r = p(c.rev);
                if (!f || !r) { out.detail = 'LSP assente'; break; }
                out.ok = JSON.stringify(f.hops) === JSON.stringify([...r.hops].reverse());
                out.detail = `${f.hops.join('→')}  |  ${r.hops.join('→')}`;
                break;
            }
            default: out.detail = 'verifica sconosciuta';
        }
        return out;
    }

    async function status(def, sc, phase) {
        const r = await bridge('GET', '/api/pce/policies');
        const list = Array.isArray(r.json) ? r.json : [];
        const byName = {};
        for (const p of list) if (sc.policies.some(x => x.name === p.name)) byName[p.name] = p;
        const checks = (sc.checks[phase] || []).map(c => evalCheck(c, byName));
        return {
            scenario: sc.id, phase, fault: sc.fault ? { id: sc.fault, active: activeFaults.has(sc.fault) } : null,
            policies: sc.policies.map(x => byName[x.name]
                ? { name: x.name, state: byName[x.name].state, hops: byName[x.name].hops, segments: byName[x.name].segments.map(s => s.sid) }
                : { name: x.name, state: 'assente', hops: [], segments: [] }),
            checks, allOk: checks.length > 0 && checks.every(c => c.ok), ts: new Date().toISOString(),
        };
    }

    // ── gestore HTTP ──────────────────────────────────────────────────────
    // Restituisce true se ha gestito la richiesta.
    async function handle(req, res, u) {
        const m = u.pathname.match(/^\/api\/pce\/scenarios(?:\/([A-Za-z0-9-]+)(?:\/(apply|fault|restore|reset|status))?)?$/);
        if (!m) return false;
        if (!enabled) { send(res, 503, { error: 'PCE non abilitato', enabled: false }); return true; }
        let def;
        try { def = load(); } catch (e) { send(res, 500, { error: 'scenarios.json illeggibile: ' + e.message }); return true; }
        const [, id, action] = m;
        try {
            if (!id) {
                if (req.method !== 'GET') { send(res, 405, { error: 'metodo non consentito' }); return true; }
                send(res, 200, { scenarios: def.scenarios, faults: Object.fromEntries(Object.entries(def.faults).map(([k, v]) => [k, { label: v.label, kind: v.kind }])), activeFaults: [...activeFaults] });
                return true;
            }
            if (id === 'all' && action === 'reset' && req.method === 'POST') {
                for (const f of Object.keys(def.faults)) { try { await setFault(def, f, false); } catch {} }
                for (const s of def.scenarios) for (const p of s.policies) await bridge('DELETE', '/api/pce/policies/' + encodeURIComponent(p.name));
                send(res, 200, { ok: true, reset: 'all' });
                return true;
            }
            const sc = def.scenarios.find(s => s.id === id);
            if (!sc) { send(res, 404, { error: 'scenario sconosciuto' }); return true; }
            if (action === 'status' && req.method === 'GET') {
                send(res, 200, await status(def, sc, u.query.phase || 'apply'));
                return true;
            }
            if (req.method !== 'POST' || !action || action === 'status') { send(res, 405, { error: 'metodo non consentito' }); return true; }

            if (action === 'apply') {
                const results = [];
                for (const p of sc.policies) {
                    const r = await bridge('POST', '/api/pce/policies', p);
                    results.push({ name: p.name, status: r.status, error: r.status >= 400 && r.status !== 409 ? (r.json && r.json.error) : undefined, existing: r.status === 409 });
                }
                const fail = results.find(r => r.error);
                send(res, fail ? 502 : 200, { ok: !fail, results, startedAt: new Date().toISOString() });
            } else if (action === 'fault' || action === 'restore') {
                if (!sc.fault) { send(res, 409, { error: 'questo scenario non ha un guasto' }); return true; }
                await setFault(def, sc.fault, action === 'fault');
                send(res, 200, { ok: true, fault: sc.fault, active: action === 'fault', at: new Date().toISOString() });
            } else if (action === 'reset') {
                if (sc.fault) { try { await setFault(def, sc.fault, false); } catch {} }
                const results = [];
                for (const p of sc.policies) { const r = await bridge('DELETE', '/api/pce/policies/' + encodeURIComponent(p.name)); results.push({ name: p.name, status: r.status }); }
                send(res, 200, { ok: true, results });
            }
        } catch (e) {
            send(res, 502, { error: e.message });
        }
        return true;
    }

    return { handle, file: FILE };
};

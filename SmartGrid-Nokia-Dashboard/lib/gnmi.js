// lib/gnmi.js — helper gnmic (get/set), percorso reale delle LSP SR-TE, adiacenze IS-IS.
// Estratto da ping-service.js senza modifiche alla logica.
const http = require('http');
const fs = require('fs');
const { exec, spawn } = require('child_process');
const url = require('url');
const path = require('path');
const { CONFIG, PORT, ALLOWED_IPS, MPLS_CFG, NET, GNMIC_CREDS } = require('./context');

// ── gnmic helper ─────────────────────────────────────────────────────────────
// Runs gnmic directly on the host against the router management IPs.
// Returns a Promise<object[]> (the parsed updates array).

function gnmicGet(host, gnmiPort, gnmiPath) {
    return new Promise((resolve, reject) => {
        const cmd = [
            ...NET.gnmicPrefix(),
            '-a', `${host}:${gnmiPort}`,
            '-u', GNMIC_CREDS.username,
            '-p', GNMIC_CREDS.password,
            '--insecure',
            'get',
            '--path', gnmiPath,
            '--format', 'json'
        ].join(' ');

        exec(cmd, { maxBuffer: 8 * 1024 * 1024, timeout: 15000 }, (err, stdout, stderr) => {
            if (err) {
                reject(new Error(stderr ? stderr.trim() : err.message));
                return;
            }
            try {
                const parsed = JSON.parse(stdout);
                // gnmic returns an array of source responses; flatten updates
                const updates = parsed.flatMap(src => src.updates || []);
                resolve(updates);
            } catch (e) {
                reject(new Error('Failed to parse gnmic JSON: ' + e.message));
            }
        });
    });
}

// ── gnmic SET helper ──────────────────────────────────────────────────────────
// Sends a gNMI SET (update) to a single path on a Nokia SR-OS node.
// Uses spawn (not exec) so port-id slashes and brackets are never shell-expanded.
// adminState must be 'enable' or 'disable'.
function gnmicSet(host, gnmiPort, portId, adminState) {
    return new Promise((resolve, reject) => {
        const args = [
            '-a', `${host}:${gnmiPort}`,
            '-u', GNMIC_CREDS.username,
            '-p', GNMIC_CREDS.password,
            '--insecure',
            'set',
            '--update-path', `/configure/port[port-id=${portId}]/admin-state`,
            '--update-value', adminState,
        ];
        const proc = NET.spawnGnmic(args, { timeout: 12000 });
        let out = '', errBuf = '';
        proc.stdout.on('data', d => { out    += d.toString(); });
        proc.stderr.on('data', d => { errBuf += d.toString(); });
        proc.on('error', e  => reject(new Error(e.message)));
        proc.on('close', code => {
            if (code !== 0) {
                reject(new Error(errBuf.trim() || `gnmic set exited ${code}`));
            } else {
                resolve(out.trim());
            }
        });
    });
}

// Retry wrapper: up to `retries` additional attempts with `delayMs` gap.
// Returns [] on final failure instead of throwing, so callers always get an array.
async function gnmicGetSafe(host, gnmiPort, gnmiPath, retries = 1, delayMs = 1000) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            return await gnmicGet(host, gnmiPort, gnmiPath);
        } catch (err) {
            if (attempt < retries) {
                await new Promise(r => setTimeout(r, delayMs));
            }
        }
    }
    return [];
}

// ── SR-TE LSP: percorso reale ──────────────────────────────────────────────────────────────
// Per ogni estremità legge lo stato dell'LSP e gli hop effettivi del percorso ATTIVO
// (mpls/actual-route-hop-list, collegata al percorso dall'indice ar-hop-list-index) e li converte in nodi
// del disegno tramite l'indirizzo di sistema (mplsNetwork.nodes.*.systemIp).
const SRTE_ENDS = [
    { nodeId: 'mpls-a1-1', hint: 'access1-3', head: 'ACCESS1-1', tail: 'ACCESS1-3' },
    { nodeId: 'mpls-a1-3', hint: 'access1-1', head: 'ACCESS1-3', tail: 'ACCESS1-1' }
];
const srteVal = (o, k) => (o && (o[k] !== undefined ? o[k] : o['nokia-state:' + k]));
const SRTE_HIST = { last: {}, changes: [] };      // cronologia dei cambi di percorso (in memoria, dal primo campione)
let _srteCache = { t: 0, data: null, busy: null };

async function readSrteLsp(end) {
    const nodeCfg = (MPLS_CFG.nodes || {})[end.nodeId];
    if (!nodeCfg) throw new Error(end.nodeId + ' not found in config');
    const host = nodeCfg.host, port = nodeCfg.gnmiPort || 57400;
    const sysToNode = {};
    for (const [id, n] of Object.entries(MPLS_CFG.nodes || {})) if (n.systemIp) sysToNode[n.systemIp] = id.replace(/^mpls-/, '');
    const lspUpdates = await gnmicGet(host, port, '/state/router[router-name=Base]/mpls/lsp[lsp-name=*]').catch(() => []);
    const r = { headend: end.head, tailend: end.tail, lspName: 'SR-TE LSP', operState: 'unknown', activePath: null, pathType: 'unknown',
                configuredPaths: null, operationalPaths: null, paths: [], hops: null, nodes: null, pathChanges: null, oper_metric: null };
    if (!lspUpdates.length) return r;
    const match = lspUpdates.find(u => (u.Path || '').toLowerCase().includes(end.hint)) || lspUpdates[0];
    const nameM = (match.Path || '').match(/lsp\[lsp-name=([^\]]+)\]/i);
    r.lspName = nameM ? nameM[1] : 'SR-TE LSP';
    const obj = Object.values(match.values)[0] || {};
    const st = String(srteVal(obj, 'oper-state') || 'unknown').toLowerCase();
    r.operState = ['up', 'down'].includes(st) ? st : 'unknown';
    r.activePath = srteVal(obj, 'active-path') || null;
    r.configuredPaths = srteVal(obj, 'configured-paths') ?? null;
    r.operationalPaths = srteVal(obj, 'operational-paths') ?? null;
    r.pathChanges = srteVal(obj, 'path-changes') ?? null;
    const arr = (k) => { const a = srteVal(obj, k); return Array.isArray(a) ? a : []; };
    arr('primary').forEach(p => r.paths.push({ name: srteVal(p, 'path-name') || 'primary', type: 'primary', operState: String(srteVal(p, 'oper-state') || 'unknown').toLowerCase(), pathState: srteVal(p, 'path-state') || '—', arHopListIndex: srteVal(p, 'ar-hop-list-index') ?? null }));
    arr('secondary').forEach(p => r.paths.push({ name: srteVal(p, 'path-name') || 'secondary', type: 'secondary', operState: String(srteVal(p, 'oper-state') || 'unknown').toLowerCase(), pathState: srteVal(p, 'path-state') || '—', arHopListIndex: srteVal(p, 'ar-hop-list-index') ?? null }));
    if (r.activePath) { const hit = r.paths.find(p => p.name === r.activePath); r.pathType = hit ? hit.type : 'unknown'; }
    const hit = r.paths.find(p => p.name === r.activePath);
    if (r.operState === 'up' && hit && hit.arHopListIndex) {
        const rows = (await gnmicGet(host, port, '/state/router[router-name=Base]/mpls/actual-route-hop-list').catch(() => []))
            .map(u => Object.values(u.values || {})[0] || {})
            .filter(o => String(srteVal(o, 'hop-list-index')) === String(hit.arHopListIndex))
            .sort((a, b) => Number(srteVal(a, 'hop-index')) - Number(srteVal(b, 'hop-index')));
        const ids = rows.map(o => sysToNode[srteVal(o, 'router-id')]).filter(Boolean);
        if (ids.length) {
            // Con label-stack-reduction il router elenca solo alcuni hop (es. il solo SID del nodo di coda): i salti mancanti si completano
            // con il percorso a meno hop tra due nodi non adiacenti (topologia da mplsNetwork.nodes.*.links).
            const nameToId = {}, adj = {};
            for (const [id, n] of Object.entries(MPLS_CFG.nodes || {})) nameToId[n.name] = id.replace(/^mpls-/, '');
            for (const [id, n] of Object.entries(MPLS_CFG.nodes || {})) { const a = id.replace(/^mpls-/, ''); adj[a] = adj[a] || new Set(); for (const nb of Object.values(n.links || {})) if (nameToId[nb]) { adj[a].add(nameToId[nb]); (adj[nameToId[nb]] = adj[nameToId[nb]] || new Set()).add(a); } }
            const bridge = (a, b) => { if ((adj[a] || new Set()).has(b)) return [a, b]; const q = [[a]], seen = new Set([a]); while (q.length) { const p = q.shift(), last = p[p.length - 1]; for (const nx of adj[last] || []) { if (seen.has(nx)) continue; const np = [...p, nx]; if (nx === b) return np; seen.add(nx); q.push(np); } } return [a, b]; };
            const full = [end.nodeId.replace(/^mpls-/, '')];
            for (const h of ids) { if (h === full[full.length - 1]) continue; full.push(...bridge(full[full.length - 1], h).slice(1)); }
            r.hops = full;
            const names = { dc1: 'dc1', dc2: 'dc2', acc1: 'SR1-ACC1', acc2: 'SR1-ACC2', 'a1-1': 'ACCESS1-1', 'a1-2': 'ACCESS1-2', 'a1-3': 'ACCESS1-3' };
            r.nodes = r.hops.map(h => names[h] || h);
        }
    }
    return r;
}

function trackSrteChange(l) {
    if (!l.hops) return;
    const key = l.hops.join('>'), prev = SRTE_HIST.last[l.lspName];
    if (prev && prev.key !== key) {
        SRTE_HIST.changes.unshift({ ts: Date.now(), lsp: l.lspName, from: prev.hops, to: l.hops, activePath: l.activePath, pathType: l.pathType });
        if (SRTE_HIST.changes.length > 20) SRTE_HIST.changes.length = 20;
    }
    SRTE_HIST.last[l.lspName] = { key, hops: l.hops };
}

async function getSrteLspSnapshot() {
    if (_srteCache.data && Date.now() - _srteCache.t < 3000) return _srteCache.data;
    if (_srteCache.busy) return _srteCache.busy;
    _srteCache.busy = (async () => {
        const lsps = await Promise.all(SRTE_ENDS.map(e => readSrteLsp(e).catch(err => ({ headend: e.head, tailend: e.tail, lspName: 'SR-TE LSP', operState: 'unknown', paths: [], error: err.message }))));
        lsps.forEach(trackSrteChange);
        const f = lsps[0];
        const data = {
            ts: new Date().toISOString(),
            // campi storici (primo LSP, ACCESS1-1 → ACCESS1-3): compatibilità con il vecchio overlay
            headend: f.headend, tailend: f.tailend, lspName: f.lspName, operState: f.operState, activePath: f.activePath, pathType: f.pathType,
            configuredPaths: f.configuredPaths, operationalPaths: f.operationalPaths, paths: f.paths,
            hops: f.hops, nodes: f.nodes,
            // nuovo: entrambi i versi e cronologia dei cambi
            lsps, changes: SRTE_HIST.changes.slice(0, 8)
        };
        _srteCache = { t: Date.now(), data, busy: null };
        return data;
    })().catch(e => { _srteCache.busy = null; throw e; });
    return _srteCache.busy;
}

// Simple concurrency limiter — prevents > `limit` parallel node fetches
// from firing simultaneously (avoids overwhelming docker exec with 50+ calls).
function createSemaphore(limit) {
    let active = 0;
    const queue = [];
    return function acquire() {
        return new Promise(resolve => {
            const tryRun = () => {
                if (active < limit) {
                    active++;
                    resolve(() => { active--; if (queue.length) queue.shift()(); });
                } else {
                    queue.push(tryRun);
                }
            };
            tryRun();
        });
    };
}

// Global IS-IS adjacency semaphore — limits concurrent IS-IS interface/adjacency
// GETs across ALL nodes.  These are the heaviest paths (full nested adjacency
// objects); Nokia SR OS TIMOS drops them when more than 2 hit at the same time
// even if the per-node semaphore would allow it.
const _isisSem = createSemaphore(2);

async function gnmicGetIsisAdj(host, gnmiPort, path, retries = 2, delayMs = 900) {
    const release = await _isisSem();
    try {
        return await gnmicGetSafe(host, gnmiPort, path, retries, delayMs);
    } finally {
        release();
    }
}

module.exports = { gnmicGet, gnmicSet, gnmicGetSafe, SRTE_ENDS, srteVal, SRTE_HIST, _srteCache, readSrteLsp, trackSrteChange, getSrteLspSnapshot, createSemaphore, _isisSem, gnmicGetIsisAdj };

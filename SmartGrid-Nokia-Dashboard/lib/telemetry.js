// lib/telemetry.js — telemetria push: sottoscrizioni gNMI ON_CHANGE, cache, broadcast SSE.
// Estratto da ping-service.js senza modifiche alla logica.
const http = require('http');
const fs = require('fs');
const { exec, spawn } = require('child_process');
const url = require('url');
const path = require('path');
const { CONFIG, PORT, ALLOWED_IPS, MPLS_CFG, NET, GNMIC_CREDS } = require('./context');
const { gnmicGet, gnmicSet, gnmicGetSafe, SRTE_ENDS, srteVal, SRTE_HIST, _srteCache, readSrteLsp, trackSrteChange, getSrteLspSnapshot, createSemaphore, _isisSem, gnmicGetIsisAdj } = require('./gnmi');
const { fetchGnmicNodeData } = require('./node-data');

// ══════════════════════════════════════════════════════════════════════════
// ── Push Telemetry — gNMI ON_CHANGE subscribe + SSE broadcast ────────────
// ══════════════════════════════════════════════════════════════════════════

// ── In-memory state cache ─────────────────────────────────────────────────
const telemetryCache = { nodes: {}, lsp: null, ts: null, ready: false };

// ── SSE client registry ───────────────────────────────────────────────────
const sseClients = new Set();
let   _broadcastTimer = null;

function scheduleBroadcast() {
    if (_broadcastTimer) return;
    _broadcastTimer = setTimeout(() => {
        _broadcastTimer = null;
        if (!telemetryCache.ready || sseClients.size === 0) return;
        const payload = `event: telemetry\ndata: ${JSON.stringify({
            ts: telemetryCache.ts, nodes: telemetryCache.nodes, lsp: telemetryCache.lsp
        })}\n\n`;
        for (const client of [...sseClients]) {
            try { client.write(payload); } catch { sseClients.delete(client); }
        }
    }, 200);  // 200 ms debounce — coalesces rapid back-to-back changes
}

// ── LSP fetch (refactored from /api/telemetry/all inline) ─────────────────
async function fetchLspData() {
    try {
        const cfg = (MPLS_CFG.nodes || {})['mpls-a1-1'];
        if (!cfg) return null;
        const { host } = cfg;
        const gnmiPort = cfg.gnmiPort || 57400;

        const [lspUpdates, hopUpdates] = await Promise.all([
            gnmicGet(host, gnmiPort,
                '/state/router[router-name=Base]/mpls/lsp[lsp-name=*]').catch(() => []),
            gnmicGet(host, gnmiPort,
                '/state/router[router-name=Base]/mpls/actual-route-hop-list[hop-list-index=*]').catch(() => [])
        ]);

        // gNMI returned nothing (timeout, node unreachable, etc.) — return a
        // minimal fallback so telemetryCache.lsp is never null and the SSE push
        // always contains a renderable object rather than a blank card.
        if (!lspUpdates.length) return {
            lspName: 'SR-TE LSP', operState: 'unknown',
            activePath: null, pathType: 'unknown',
            headend: 'ACCESS1-1', tailend: 'ACCESS1-3',
            headendNodeId: 'mpls-a1-1', tailendNodeId: 'mpls-a1-3',
            configuredPaths: null, operationalPaths: null, paths: []
        };
        const match = lspUpdates.find(u => (u.Path||'').toLowerCase().includes('a1-3'))
                   || lspUpdates[0];
        const nameM = (match.Path||'').match(/lsp\[lsp-name=([^\]]+)\]/i);
        const obj   = Object.values(match.values||{})[0] || {};
        const operState  = ['up','down'].includes((obj['oper-state']||'').toLowerCase())
            ? obj['oper-state'].toLowerCase() : 'unknown';
        const activePath = obj['active-path'] || null;
        const paths = [];
        (Array.isArray(obj.primary)   ? obj.primary   : []).forEach(p => paths.push({
            name: p['path-name']||'primary',  type:'primary',
            operState: (p['oper-state']||'unknown').toLowerCase(),
            pathState: p['path-state']||'—',  arHopListIndex: p['ar-hop-list-index']??null
        }));
        (Array.isArray(obj.secondary) ? obj.secondary : []).forEach(s => paths.push({
            name: s['path-name']||'secondary', type:'secondary',
            operState: (s['oper-state']||'unknown').toLowerCase(),
            pathState: s['path-state']||'—',  arHopListIndex: s['ar-hop-list-index']??null
        }));
        const hit = paths.find(p => p.name === activePath);

        // Router-id → nodeId mapping from cached system-interface IPs
        const ridToNode = {};
        for (const [nid, data] of Object.entries(telemetryCache.nodes)) {
            const sys = (data.interfaces||[]).find(i => i.name==='system');
            if (sys?.ipv4) ridToNode[sys.ipv4] = nid;
        }
        // Build hop-lists
        const hopLists = {};
        for (const upd of hopUpdates) {
            const m = (upd.Path||'').match(/hop-list-index=(\d+)/);
            if (!m) continue;
            const idx = +m[1];
            const o = Object.values(upd.values||{})[0]||{};
            (hopLists[idx] = hopLists[idx]||[]).push({
                hopIndex: +(o['hop-index']||0), routerId: o['router-id']||null
            });
        }
        for (const k of Object.keys(hopLists)) hopLists[k].sort((a,b)=>a.hopIndex-b.hopIndex);

        return {
            lspName:          nameM ? nameM[1] : 'SR-TE LSP',
            operState, activePath,
            pathType:         hit ? hit.type : 'unknown',
            headend: 'ACCESS1-1', tailend: 'ACCESS1-3',
            headendNodeId: 'mpls-a1-1', tailendNodeId: 'mpls-a1-3',
            configuredPaths:  obj['configured-paths']??null,
            operationalPaths: obj['operational-paths']??null,
            paths: paths.map(p => ({
                ...p,
                nodeHops: (p.arHopListIndex!=null && hopLists[p.arHopListIndex])
                    ? ['mpls-a1-1', ...hopLists[p.arHopListIndex]
                        .map(h=>ridToNode[h.routerId]).filter(Boolean)]
                    : []
            }))
        };
    } catch { return {
        lspName: 'SR-TE LSP', operState: 'unknown',
        activePath: null, pathType: 'unknown',
        headend: 'ACCESS1-1', tailend: 'ACCESS1-3',
        headendNodeId: 'mpls-a1-1', tailendNodeId: 'mpls-a1-3',
        configuredPaths: null, operationalPaths: null, paths: []
    }; }
}

// ── Route-table statistics fetch ─────────────────────────────────────────
// Uses the /statistics sub-path which returns per-protocol active-route counts
// as a single lightweight gNMI object — far smaller than fetching all routes.
// Maps Nokia SR OS field names to the keys the telemetry page expects:
//   direct    → local    (directly connected prefixes)
//   isis      → isis
//   isis-lfa  → isis-lfa (LFA backup; kept separate so total is accurate)
//   static    → static
//   bgp       → bgp
async function fetchRouteStats(host, gnmiPort) {
    try {
        const updates = await gnmicGet(
            host, gnmiPort || 57400,
            '/state/router[router-name=Base]/route-table/unicast/ipv4/statistics'
        );
        if (!updates.length) return null;
        const stats = Object.values(updates[0].values || {})[0] || {};
        const byProtocol = {};
        let total = 0;
        for (const [proto, obj] of Object.entries(stats)) {
            if (!obj || typeof obj !== 'object') continue;
            const active = obj['active-routes'] || 0;
            if (!active) continue;
            // Normalise keys so the frontend columns work:
            //   direct   → local   (connected/directly-attached prefixes)
            //   isis-lfa → isis    (LFA backup routes are still IS-IS learned)
            const key = proto === 'direct'   ? 'local'
                      : proto === 'isis-lfa' ? 'isis'
                      : proto;
            byProtocol[key] = (byProtocol[key] || 0) + active;
            total += active;
        }
        return { total, byProtocol };
    } catch {
        return null;   // caller shows '—' gracefully
    }
}

// Scheduled LSP re-fetch (debounced — one re-fetch even if multiple LSP notifications burst)
let _lspRefreshTimer = null;
function scheduleLspRefresh() {
    if (_lspRefreshTimer) return;
    _lspRefreshTimer = setTimeout(async () => {
        _lspRefreshTimer = null;
        const lsp = await fetchLspData();
        if (lsp) {
            telemetryCache.lsp = lsp;
            telemetryCache.ts  = new Date().toISOString();
            scheduleBroadcast();
            console.log('[push] LSP cache refreshed →', lsp.operState, lsp.pathType);
        }
    }, 500);
}

// ── JSON stream parser ────────────────────────────────────────────────────
// gnmic subscribe outputs one JSON object per notification (NDJSON-style).
// We track brace depth to reliably extract complete objects even if the
// chunk boundary falls mid-object.
function makeJsonStreamParser(onObject) {
    let buf = '', depth = 0, inStr = false, esc = false, start = -1;
    return function feed(chunk) {
        buf += chunk;
        for (let i = 0; i < buf.length; i++) {
            const c = buf[i];
            if (esc)    { esc = false; continue; }
            if (inStr)  { if (c==='\\') esc=true; else if (c==='"') inStr=false; continue; }
            if (c==='"') { inStr=true; continue; }
            if (c==='{') { if (depth===0) start=i; depth++; }
            else if (c==='}') {
                if (--depth===0 && start>=0) {
                    try { onObject(JSON.parse(buf.slice(start, i+1))); } catch { /* skip */ }
                    start = -1;
                }
            }
        }
        buf = start >= 0 ? buf.slice(start) : '';
    };
}

// ── Notification handler ──────────────────────────────────────────────────
// gnmic subscribe uses a prefix + short Path per update (different from GET
// which puts the full path in Path). Reconstruct the canonical full path.
function handleSubscribeNotification(nodeId, notif) {
    if (notif['sync-response'] || !Array.isArray(notif.updates)) return;
    let changed = false;

    const prefix = notif.prefix || '';

    for (const upd of notif.updates) {
        // Full path = prefix + "/" + leaf path (strip leading slash if any)
        const leafPath = (upd.Path || '').replace(/^\//, '');
        const fullPath = prefix ? `${prefix}/${leafPath}` : leafPath;

        // Value: in subscribe mode the key is just the leaf name, not the full path
        const val  = Object.values(upd.values||{})[0];
        const node = telemetryCache.nodes[nodeId];

        // Port oper-state
        if (fullPath.includes('port[port-id=') && fullPath.endsWith('oper-state')) {
            const m = fullPath.match(/port\[port-id=([^\]]+)\]/);
            if (m && node) {
                const p = node.ports.find(p => p.portId === m[1]);
                if (p && p.operState !== val) {
                    p.operState = val;
                    changed = true;
                    console.log(`[push] ${nodeId} port ${m[1]} → ${val}`);
                }
            }
            continue;
        }

        // Interface oper-state (skip ISIS sub-paths)
        if (fullPath.includes('interface[interface-name=') &&
            fullPath.endsWith('oper-state') && !fullPath.includes('isis')) {
            const m = fullPath.match(/interface\[interface-name=([^\]]+)\]/);
            if (m && node) {
                const iface = node.interfaces.find(i => i.name === m[1]);
                if (iface && iface.operState !== val) {
                    iface.operState = val;
                    changed = true;
                    console.log(`[push] ${nodeId} iface ${m[1]} → ${val}`);
                }
            }
            continue;
        }

        // MPLS LSP (headend only) — parse directly from subscription notification.
        // gNMI GET fails when connection slots are exhausted; subscription stream
        // always works because the connection was established at startup.
        if (fullPath.includes('mpls/lsp[')) {
            const lspNameM = fullPath.match(/lsp\[lsp-name=([^\]]+)\]/);
            const lspName  = lspNameM ? lspNameM[1] : null;

            // Case A: Nokia SR OS sent the entire LSP object as one update value.
            // This happens when subscribing to the list-entry path (not a leaf).
            if (val && typeof val === 'object' && !Array.isArray(val)
                    && ('oper-state' in val || 'active-path' in val)) {
                const newOperState  = ((val['oper-state']  || 'unknown') + '').toLowerCase();
                const newActivePath = val['active-path']  || null;
                const toArr = v => Array.isArray(v) ? v : (v && typeof v === 'object' ? [v] : []);
                const paths = [];
                for (const p of toArr(val.primary))   paths.push({
                    name: p['path-name']||'primary',   type: 'primary',
                    operState: ((p['oper-state']||'unknown')+'').toLowerCase(),
                    pathState: p['path-state']||'—', arHopListIndex: p['ar-hop-list-index']??null, nodeHops: []
                });
                for (const s of toArr(val.secondary))  paths.push({
                    name: s['path-name']||'secondary', type: 'secondary',
                    operState: ((s['oper-state']||'unknown')+'').toLowerCase(),
                    pathState: s['path-state']||'—', arHopListIndex: s['ar-hop-list-index']??null, nodeHops: []
                });

                if (!telemetryCache.lsp) {
                    telemetryCache.lsp = {
                        lspName: lspName||'SR-TE LSP', operState: newOperState,
                        activePath: newActivePath, pathType: 'unknown',
                        headend: 'ACCESS1-1', tailend: 'ACCESS1-3',
                        headendNodeId: 'mpls-a1-1', tailendNodeId: 'mpls-a1-3',
                        configuredPaths: null, operationalPaths: null, paths
                    };
                } else {
                    if (lspName) telemetryCache.lsp.lspName = lspName;
                    telemetryCache.lsp.operState  = newOperState;
                    telemetryCache.lsp.activePath = newActivePath;
                    if (paths.length) telemetryCache.lsp.paths = paths;
                }
                const hit = (telemetryCache.lsp.paths||[]).find(p => p.name === telemetryCache.lsp.activePath);
                telemetryCache.lsp.pathType = hit ? hit.type : 'unknown';
                changed = true;
                console.log(`[push] ${nodeId} LSP object → oper=${newOperState} active=${newActivePath}`);

            // Case B: Nokia SR OS sent individual leaves (scalar per update).
            } else {
                const parts    = fullPath.split('/');
                const leafName = parts[parts.length - 1];
                const inSub    = fullPath.includes('/primary[') || fullPath.includes('/secondary[');

                if (!inSub && telemetryCache.lsp) {
                    if (leafName === 'oper-state') {
                        const ns = (val + '').toLowerCase();
                        if (telemetryCache.lsp.operState !== ns) {
                            if (lspName) telemetryCache.lsp.lspName = lspName;
                            telemetryCache.lsp.operState = ns;
                            changed = true;
                            console.log(`[push] ${nodeId} LSP oper-state → ${ns}`);
                        }
                    } else if (leafName === 'active-path') {
                        const nap = val || null;
                        if (telemetryCache.lsp.activePath !== nap) {
                            telemetryCache.lsp.activePath = nap;
                            const hit = (telemetryCache.lsp.paths||[]).find(p => p.name === nap);
                            telemetryCache.lsp.pathType = hit ? hit.type : 'unknown';
                            changed = true;
                            console.log(`[push] ${nodeId} LSP active-path → ${nap}`);
                        }
                    }
                } else if (inSub && telemetryCache.lsp) {
                    const isSec = fullPath.includes('/secondary[');
                    const pType = isSec ? 'secondary' : 'primary';
                    const pNM   = fullPath.match(/(?:primary|secondary)\[path-name=([^\]]+)\]/);
                    const pName = pNM ? pNM[1] : pType;
                    let pe = (telemetryCache.lsp.paths||[]).find(p => p.name === pName);
                    if (!pe) {
                        pe = { name: pName, type: pType, operState: 'unknown', pathState: '—', arHopListIndex: null, nodeHops: [] };
                        (telemetryCache.lsp.paths = telemetryCache.lsp.paths||[]).push(pe);
                    }
                    if (leafName === 'oper-state') {
                        pe.operState = (val + '').toLowerCase(); changed = true;
                    } else if (leafName === 'path-state') {
                        pe.pathState = val || '—'; changed = true;
                    }
                } else if (!telemetryCache.lsp) {
                    // No cache yet — schedule a deferred fetch (rare: startup race)
                    scheduleLspRefresh();
                }
            }
            continue;
        }
    }

    if (changed) {
        telemetryCache.ts = new Date().toISOString();
        scheduleBroadcast();
    }
}

// ── Per-node gNMI subscribe process ──────────────────────────────────────
function startNodeSubscription(nodeId) {
    const cfg = (MPLS_CFG.nodes||{})[nodeId];
    if (!cfg) return;

    const paths = [
        '/state/port[port-id=*]/oper-state',
        '/state/router[router-name=Base]/interface[interface-name=*]/oper-state',
    ];
    if (nodeId === 'mpls-a1-1') {
        paths.push('/state/router[router-name=Base]/mpls/lsp[lsp-name=*]');
    }

    const args = [
        '-a', `${cfg.host}:${cfg.gnmiPort||57400}`,
        '-u', GNMIC_CREDS.username, '-p', GNMIC_CREDS.password,
        '--insecure',
        'subscribe', '--mode', 'stream', '--stream-mode', 'on-change',
        '--format', 'json',
    ];
    for (const p of paths) args.push('--path', p);

    const proc   = NET.spawnGnmic(args);
    const parser = makeJsonStreamParser(notif => handleSubscribeNotification(nodeId, notif));

    proc.stdout.on('data', c => parser(c.toString()));
    proc.stderr.on('data', d => {
        const msg = d.toString().trim();
        if (msg && !msg.includes('level=info')) // suppress gnmic info logs
            console.warn(`[push] ${nodeId} stderr: ${msg}`);
    });
    proc.on('close', code => {
        console.warn(`[push] ${nodeId} subscription closed (${code}) — retry in 5 s`);
        setTimeout(() => startNodeSubscription(nodeId), 5000);
    });
    console.log(`[push] Subscribed to ${nodeId} (${cfg.host}) ON_CHANGE`);
}

// ── Kill orphan gnmic subscribe processes from previous server runs ────────
// Each restart of ping-service.js leaves subscribe processes running on the host.
// Nokia SR OS TIMOS caps gRPC connections per source IP; accumulated orphans
// exhaust that cap and make GET requests fail with EOF.
async function killOrphanSubscriptions() {
    return new Promise(resolve => {
        exec(`pkill -f 'gnmic.*--mode stream' 2>/dev/null; true`, () => resolve());
    });
}

// ── Initial cache population + subscription bootstrap ─────────────────────
async function initPushTelemetry() {
    console.log('[push] Building initial state cache…');

    // Kill orphan subscription processes from previous runs before starting GETs.
    // Gives Nokia SR OS time to reclaim connection slots (200 ms grace period).
    console.log('[push] Clearing orphan gnmic processes…');
    await killOrphanSubscriptions();
    await new Promise(r => setTimeout(r, 2000));
    console.log('[push] Orphan cleanup done — proceeding with initial fetch…');

    try {
        const nodeIds = Object.keys(MPLS_CFG.nodes||{});
        // Keep max 2 nodes fetching simultaneously.  Each node fires 8 gNMI GETs
        // in parallel, so sem(2) → up to 16 concurrent docker-exec calls — well
        // within Nokia SR OS TIMOS gRPC limits.  sem(3) caused IS-IS interface
        // queries to be dropped intermittently under 24-call burst load.
        const sem     = createSemaphore(2);
        const nodeResults = await Promise.allSettled(nodeIds.map(async nodeId => {
            const cfg     = MPLS_CFG.nodes[nodeId];
            const release = await sem();
            try {
                const [nd, routes] = await Promise.all([
                    fetchGnmicNodeData(nodeId),
                    fetchRouteStats(cfg.host, cfg.gnmiPort || 57400)
                ]);
                return { nodeId, data: {
                    name: cfg.name||nodeId, role: cfg.role||'unknown', host: cfg.host,
                    interfaces: nd.interfaces||[], ports: nd.ports||[],
                    isis: nd.isis||null, sr: nd.sr||null, routes
                }};
            } catch (e) {
                return { nodeId, data: {
                    name: cfg.name||nodeId, role: cfg.role||'unknown', host: cfg.host,
                    error: e.message, interfaces:[], ports:[], isis:null, sr:null, routes:null
                }};
            } finally { release(); }
        }));

        for (const r of nodeResults)
            if (r.status==='fulfilled') telemetryCache.nodes[r.value.nodeId] = r.value.data;

        telemetryCache.lsp   = await fetchLspData();
        telemetryCache.ts    = new Date().toISOString();
        telemetryCache.ready = true;
        console.log(`[push] Cache ready — ${Object.keys(telemetryCache.nodes).length} nodes, LSP: ${telemetryCache.lsp?.operState||'n/a'}`);
    } catch (e) {
        console.error('[push] Initial cache failed:', e.message);
    }

    // Start ON_CHANGE subscriptions for every MPLS node
    for (const nodeId of Object.keys(MPLS_CFG.nodes||{}))
        startNodeSubscription(nodeId);

    // ── Periodic full node refresh ─────────────────────────────────────────
    // ON_CHANGE subscriptions only update port/interface oper-state.
    // IS-IS adjacencies, route counts and other complex state stay stale
    // until we re-run fetchGnmicNodeData.  Refresh all nodes every 90 s
    // and broadcast, so the telemetry page stays live without user action.
    const NODE_REFRESH_MS = 90_000;

    // Guard: prevent a new refresh cycle from starting while the previous one
    // is still running.  Without this, a slow cycle (> 90 s under heavy load)
    // causes a second setInterval fire to launch a concurrent refresh.  The two
    // instances then read prevIsisIfaces from the live cache at different points
    // in time, and whichever for-loop runs last can overwrite good IS-IS data
    // with a stale empty baseline — exactly the "rotating missing nodes" bug.
    let _nodeRefreshing = false;

    async function refreshNodeCache() {
        if (_nodeRefreshing) {
            console.log('[push] Skip node refresh — previous cycle still running');
            return;
        }
        _nodeRefreshing = true;

        // Snapshot IS-IS interfaces for every cached node RIGHT NOW, before any
        // async work starts.  All per-node functions below read from this snapshot
        // so they all use the same consistent baseline regardless of how long each
        // gNMI query takes or what the live cache looks like later in the cycle.
        const prevIsisSnapshot = {};
        for (const [nid, n] of Object.entries(telemetryCache.nodes)) {
            prevIsisSnapshot[nid] = n?.isis?.interfaces || [];
        }

        try {
            const nodeIds = Object.keys(MPLS_CFG.nodes || {});
            const sem     = createSemaphore(2);   // max 2 nodes simultaneously (see initPushTelemetry)
            const results = await Promise.allSettled(nodeIds.map(async nodeId => {
                const cfg     = MPLS_CFG.nodes[nodeId];
                const release = await sem();
                try {
                    const [nd, routes] = await Promise.all([
                        fetchGnmicNodeData(nodeId),
                        fetchRouteStats(cfg.host, cfg.gnmiPort || 57400)
                    ]);

                    // fetchGnmicNodeData never throws — it uses gnmicGetSafe /
                    // .catch(()=>[]) internally, so an unreachable node returns
                    // empty arrays rather than an error.  A real SR-OS node always
                    // has at least one port; empty ports AND empty interfaces means
                    // gNMI was unreachable (network fault, container down, etc.).
                    // In that case return null so the existing cached entry is kept
                    // and the dashboard does not go blank during faults.
                    const hasData = (nd.ports      && nd.ports.length      > 0)
                                 || (nd.interfaces && nd.interfaces.length  > 0);
                    if (!hasData) {
                        console.warn(`[push] ${nodeId} returned empty data — keeping cached entry`);
                        return null;
                    }

                    // ── Merge IS-IS adjacency data ──────────────────────────
                    // Nokia SR OS occasionally returns 0 IS-IS interfaces even
                    // when the protocol is up, due to gNMI throttling under
                    // load.  Rather than overwriting the cache with an empty
                    // list, fall back to the pre-cycle snapshot.
                    // prevIsisSnapshot is read from the immutable snapshot
                    // captured at cycle start — immune to concurrent writes.
                    const prevIsisIfaces = prevIsisSnapshot[nodeId] || [];
                    const newIsisIfaces  = nd.isis?.interfaces || [];
                    const isis = nd.isis ? {
                        ...nd.isis,
                        interfaces: newIsisIfaces.length > 0 ? newIsisIfaces : prevIsisIfaces
                    } : (telemetryCache.nodes[nodeId]?.isis || null);

                    return { nodeId, data: {
                        name: cfg.name || nodeId, role: cfg.role || 'unknown', host: cfg.host,
                        interfaces: nd.interfaces || [], ports: nd.ports || [],
                        isis, sr: nd.sr || null,
                        routes: routes || telemetryCache.nodes[nodeId]?.routes || null
                    }};
                } catch (e) {
                    console.warn(`[push] ${nodeId} refresh error — keeping cached entry:`, e.message);
                    return null;   // keep existing cached entry on exception
                } finally { release(); }
            }));

            let updated = false;
            for (const r of results) {
                if (r.status === 'fulfilled' && r.value) {
                    telemetryCache.nodes[r.value.nodeId] = r.value.data;
                    updated = true;
                }
            }
            if (updated) {
                telemetryCache.ts = new Date().toISOString();
                scheduleBroadcast();
                console.log('[push] Node cache refreshed (periodic)');
            }
        } finally {
            _nodeRefreshing = false;
        }
    }

    setInterval(refreshNodeCache, NODE_REFRESH_MS);

    // ── Periodic LSP state poll ────────────────────────────────────────────
    // Nokia SR Linux does not reliably emit gNMI on_change for active-path
    // transitions (primary → secondary failover). Without this poll the SSE
    // cache stays stale until a full page refresh.  Poll every 15 s, broadcast
    // only when operState / activePath / pathType actually changed.
    const LSP_POLL_MS = 15_000;
    async function refreshLspCache() {
        const lsp = await fetchLspData();
        if (!lsp) return;
        const prev = telemetryCache.lsp;
        const pathStatesChanged = (lsp.paths || []).some((p, i) => {
            const pp = (prev?.paths || [])[i];
            return !pp || pp.operState !== p.operState || pp.pathState !== p.pathState;
        });
        const changed = !prev
            || prev.operState  !== lsp.operState
            || prev.activePath !== lsp.activePath
            || prev.pathType   !== lsp.pathType
            || pathStatesChanged;
        telemetryCache.lsp = lsp;
        if (changed) {
            telemetryCache.ts = new Date().toISOString();
            scheduleBroadcast();
            console.log('[push] LSP change detected →',
                lsp.operState, '|', lsp.activePath, '|', lsp.pathType);
        }
    }
    setInterval(refreshLspCache, LSP_POLL_MS);
}

module.exports = { telemetryCache, sseClients, scheduleBroadcast, fetchLspData, fetchRouteStats, _lspRefreshTimer, scheduleLspRefresh, makeJsonStreamParser, handleSubscribeNotification, startNodeSubscription, killOrphanSubscriptions, initPushTelemetry };

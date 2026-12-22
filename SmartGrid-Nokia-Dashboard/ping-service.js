// Ping Service for Smart Grid Monitoring
// Provides: ICMP ping, gnmic telemetry proxy, MPLS link/access health, TPT control

const http = require('http');
const fs = require('fs');
const { exec, spawn } = require('child_process');
const url = require('url');
const path = require('path');

// Il backend è diviso in moduli (lib/): qui restano le rotte HTTP e l'avvio del server.
const { CONFIG, PORT, ALLOWED_IPS, MPLS_CFG, NET, GNMIC_CREDS } = require('./lib/context');
const { MPLS_RTUS, _rtuContainer, tptFetch, tptAll } = require('./lib/tpt');
const { gnmicGet, gnmicSet, gnmicGetSafe, SRTE_ENDS, srteVal, SRTE_HIST, _srteCache, readSrteLsp, trackSrteChange, getSrteLspSnapshot, createSemaphore, _isisSem, gnmicGetIsisAdj } = require('./lib/gnmi');
const { fetchGnmicNodeData } = require('./lib/node-data');
const { telemetryCache, sseClients, scheduleBroadcast, fetchLspData, fetchRouteStats, _lspRefreshTimer, scheduleLspRefresh, makeJsonStreamParser, handleSubscribeNotification, startNodeSubscription, killOrphanSubscriptions, initPushTelemetry } = require('./lib/telemetry');
const { pingHost, dockerContainerRunning, gnmicAllPortStates, MPLS_LINKS, gnmicPortState, checkAccessNodeHealth } = require('./lib/health');
const { PCE_CFG, PCE_URL, PCE_ENABLED, proxyPce } = require('./lib/pce-proxy');
const SERVICES = require('./services');
const CLI = require('./lib/cli');
const SCEN = require('./scenarios')({ pceUrl: PCE_URL, enabled: PCE_ENABLED, mplsCfg: MPLS_CFG, NET, scenariosFile: PCE_CFG.scenariosFile });


// Create HTTP server
const server = http.createServer(async (req, res) => {
    // Enable CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    // Handle preflight requests
    if (req.method === 'OPTIONS') {
        res.writeHead(200);
        res.end();
        return;
    }

    // Parse URL
    const parsedUrl = url.parse(req.url, true);

    // Handle ping request
    if (parsedUrl.pathname === '/ping' && req.method === 'GET') {
        const ip = parsedUrl.query.ip;

        if (!ip) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'IP parameter required' }));
            return;
        }

        try {
            const result = await pingHost(ip);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
        } catch (error) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: error.message }));
        }
    }
    // Health check endpoint
    else if (parsedUrl.pathname === '/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'ping-service' }));
    }
    // Serve centralized config — frontend loads this at startup
    // GET /api/topology — topologia per le mappe e i servizi (config.json «topology» + nodi), senza credenziali
    else if (parsedUrl.pathname === '/api/topology' && req.method === 'GET') {
        const nodes = Object.values(MPLS_CFG.nodes || {}).map(n => ({ name: n.name, systemIp: n.systemIp, role: n.role, host: n.host }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...(CONFIG.topology || {}), nodes }));
    }
    else if (parsedUrl.pathname === '/api/config' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(CONFIG));
    }
    // gnmic live node telemetry — GET /gnmic/node/:nodeId
    // Runs gnmic directly on the host and returns live port+interface data.
    else if (parsedUrl.pathname.startsWith('/gnmic/node/') && req.method === 'GET') {
        const nodeId = parsedUrl.pathname.replace('/gnmic/node/', '');
        res.setHeader('Content-Type', 'application/json');
        fetchGnmicNodeData(nodeId)
            .then(data  => { res.writeHead(200); res.end(JSON.stringify(data)); })
            .catch(err  => { res.writeHead(500); res.end(JSON.stringify({ error: err.message })); });
    }

    // ── TPT / IEC 61850 GOOSE proxy ─────────────────────────────────────────
    // All routes forward to tpt-daemon HTTP API running on RTU containers.
    else if (parsedUrl.pathname === '/api/tpt/status' && req.method === 'GET') {
        // GET /status from every RTU daemon
        const result = await tptAll('GET', '/status');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
    }
    else if (parsedUrl.pathname === '/api/tpt/log' && req.method === 'GET') {
        // GET /log from every RTU daemon
        const result = await tptAll('GET', '/log');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
    }
    else if (parsedUrl.pathname === '/api/tpt/start' && req.method === 'POST') {
        const result = await tptAll('POST', '/start');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
    }
    else if (parsedUrl.pathname === '/api/tpt/stop' && req.method === 'POST') {
        const result = await tptAll('POST', '/stop');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
    }
    else if (parsedUrl.pathname === '/api/tpt/trip' && req.method === 'POST') {
        // Trip only RTU1 (origin of trip command); RTU2 receives via GOOSE
        const rtu1 = MPLS_RTUS.rtu1;
        if (!rtu1) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'rtu1 not configured' }));
            return;
        }
        const result = await tptFetch(rtu1.host, rtu1.tptPort || 8850, 'POST', '/trip');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ RTU1: result }));
    }
    else if (parsedUrl.pathname === '/api/tpt/clear' && req.method === 'POST') {
        const result = await tptAll('POST', '/clear');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
    }
    // ── TPT Install ─────────────────────────────────────────────────────────
    // POST /api/tpt/install
    // Runs install-tpt.sh: copies tpt-daemon.py into RTU containers and starts daemons.
    // Returns { exitCode, output } when the script completes (~3 s typical).
    else if (parsedUrl.pathname === '/api/tpt/install' && req.method === 'POST') {
        const scriptPath = path.join(__dirname, 'scripts', 'install-tpt.sh');
        let output = '';
        const child = spawn('bash', [scriptPath], {
            env: { ...process.env },
            // strip ANSI colour codes so the JSON output is readable in the UI
        });
        child.stdout.on('data', d => { output += d.toString(); });
        child.stderr.on('data', d => { output += d.toString(); });
        child.on('close', code => {
            // Strip ANSI escape sequences for clean display
            const clean = output.replace(/\x1b\[[0-9;]*m/g, '');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ exitCode: code, output: clean }));
        });
        child.on('error', err => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ exitCode: -1, output: '', error: err.message }));
        });
        return; // response sent by child event handlers
    }
    // ── IEC 60870-5-104 SCADA status ────────────────────────────────────────────
    // GET /api/rtu1/mode — is the SCADA channel of RTU1 served by the physical Arduino UNO Q?
    // "fisica" when RTU1 has the br-uno bridge (unoq/unoq.sh su), else "virtuale".
    // "configured" is RTU1_MODE from the project .env (./lab.sh rtu fisica|virtuale).
    else if (parsedUrl.pathname === '/api/rtu1/mode' && req.method === 'GET') {
        const now = Date.now();
        if (!global.__rtu1Mode || now - global.__rtu1Mode.ts > 5000) {
            const live = await new Promise(resolve => {
                const proc = spawn('docker', ['exec', 'RTU1', 'ip', 'link', 'show', 'br-uno']);
                proc.on('error', () => resolve(null));
                proc.on('close', code => resolve(code === 0));
            });
            let configured = 'virtuale';
            try {
                const env = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
                const m = env.match(/^\s*RTU1_MODE\s*=\s*["']?(\w+)/m);
                if (m && m[1] === 'fisica') configured = 'fisica';
            } catch (e) { /* no .env */ }
            global.__rtu1Mode = { ts: now, data: { mode: live ? 'fisica' : 'virtuale', configured, detected: live !== null } };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(global.__rtu1Mode.data));
    }
    // GET /api/scada/status
    // Reads the tail of /tmp/scada.log from the SCADA container and parses it into
    // structured state: session up/down, active interface, last M_ME_TF_1 measurement.
    else if (parsedUrl.pathname === '/api/scada/status' && req.method === 'GET') {
        const result = await new Promise(resolve => {
            // Read startup context (head -20) AND recent activity (tail -30) in one exec.
            // This ensures we always see the initial "connecting via ethX" / "STARTDT_CON"
            // lines even after the session has been running for hours and the tail window
            // only contains measurement frames.
            const proc = spawn('docker', [
                'exec', 'SCADA', 'sh', '-c',
                'head -20 /tmp/scada.log && echo "---SPLIT---" && tail -30 /tmp/scada.log',
            ]);
            let out = '', err = '';
            proc.stdout.on('data', d => { out += d; });
            proc.stderr.on('data', d => { err += d; });
            proc.on('error', e => resolve({ ok: false, running: false, error: e.message }));
            proc.on('close', code => {
                if (code !== 0 && !out) {
                    resolve({ ok: false, running: false,
                              error: err.trim() || `docker exit ${code}` });
                    return;
                }
                // Split into head (startup context) + tail (recent activity) sections.
                const splitIdx = out.indexOf('---SPLIT---');
                const headPart = splitIdx >= 0 ? out.slice(0, splitIdx) : '';
                const tailPart = splitIdx >= 0 ? out.slice(splitIdx + 11) : out;
                const headLines = headPart.split('\n').filter(l => l.trim());
                const tailLines = tailPart.split('\n').filter(l => l.trim());
                // allLines: head first (for context), then tail (for recency).
                // Duplicates are fine — later entries overwrite state variables.
                const allLines = [...headLines, ...tailLines];

                let activeIface = null, sessionUp = false, failedOver = false;
                let lastVal = null, lastTs = null, lastIoa = null, lastSendSeq = null;
                for (const line of allLines) {
                    // "connecting via ethX ->" → new attempt on that iface
                    let m = line.match(/connecting via (\w+)/);
                    if (m) { activeIface = m[1]; sessionUp = false; }
                    // "TCP up on ethX;" → TCP connected (before STARTDT_CON)
                    m = line.match(/TCP up on (\w+);/);
                    if (m) activeIface = m[1];
                    // Session established
                    if (line.includes('STARTDT_CON received')) sessionUp = true;
                    // Session lost
                    if ((line.includes('session on') && line.includes('failed')) ||
                        line.includes('session lost') ||
                        line.includes('session ended')) sessionUp = false;
                    // Failover triggered (primary → backup)
                    if (line.includes('failing over') || line.includes('failed over to backup'))
                        failedOver = true;
                    // Measurement: "<- RTU I send=N ioa=4001 val=132.043 q=0x00"
                    m = line.match(/ioa=(\d+)\s+val=([\d.]+)/);
                    if (m) {
                        lastIoa = parseInt(m[1], 10);
                        lastVal = parseFloat(m[2]);
                        const tsM = line.match(/^\[(\d+:\d+:\d+)\]/);
                        if (tsM) lastTs = tsM[1];
                        const seqM = line.match(/send=(\d+)/);
                        if (seqM) lastSendSeq = parseInt(seqM[1], 10);
                    }
                }

                // Inference: active measurements prove the session is alive even when
                // STARTDT_CON scrolled past the log window captured above.
                if (!sessionUp && lastVal !== null) sessionUp = true;

                // If no interface was found in either window, default to primary (eth2).
                // This can happen if both windows are filled with measurement frames only.
                if (!activeIface) activeIface = failedOver ? 'eth1' : 'eth2';

                resolve({
                    ok: true,
                    running: allLines.length > 0,
                    activeIface,
                    sessionUp,
                    failedOver,
                    lastVal,
                    lastTs,
                    lastIoa,
                    lastSendSeq,
                    lastLines: tailLines.slice(-12),   // show recent tail lines in the log UI
                });
            });
            setTimeout(() => {
                try { proc.kill(); } catch {}
                resolve({ ok: false, running: false, error: 'timeout' });
            }, 5000);
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
    }
    // ── MPLS Access Node Health ──────────────────────────────────────────────
    // GET /api/mpls/access-health
    // Returns container liveness + RTU-facing port oper-state for ACCESS1-1 and ACCESS1-3.
    else if (parsedUrl.pathname === '/api/mpls/access-health' && req.method === 'GET') {
        const [access1, access3] = await Promise.all([
            checkAccessNodeHealth('mpls-a1-1'),
            checkAccessNodeHealth('mpls-a1-3'),
        ]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access1, access3, ts: new Date().toISOString() }));
    }
    // ── MPLS Link Health ─────────────────────────────────────────────────────
    // GET /api/mpls/link-health
    // Queries all SR-OS nodes in parallel, returns per-link up/down/unknown status.
    else if (parsedUrl.pathname === '/api/mpls/link-health' && req.method === 'GET') {
        try {
            const nodeIds = Object.keys(MPLS_CFG.nodes || {});
            const portStateMap = {};
            await Promise.all(nodeIds.map(async (nodeId) => {
                const nodeCfg = MPLS_CFG.nodes[nodeId];
                portStateMap[nodeId] = await gnmicAllPortStates(nodeCfg.host, nodeCfg.gnmiPort || 57400);
            }));

            const links = {};
            for (const link of MPLS_LINKS) {
                const [aNode, aPort] = link.a;
                const aState = portStateMap[aNode]?.[aPort] ?? null;
                let bState = null;
                if (link.b) {
                    const [bNode, bPort] = link.b;
                    bState = portStateMap[bNode]?.[bPort] ?? null;
                }
                // Down if either endpoint explicitly reports down; up if either reports up; else unknown.
                let status;
                if (aState === 'down' || bState === 'down') status = 'down';
                else if (aState === 'up'   || bState === 'up')   status = 'up';
                else status = 'unknown';
                links[link.id] = { status, a: { node: aNode, port: aPort, state: aState },
                                            b: link.b ? { node: link.b[0], port: link.b[1], state: bState } : null };
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ts: new Date().toISOString(), links }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
    }
    // ── SR-TE LSP State ──────────────────────────────────────────────────────────
    // GET /api/mpls/srte-lsp
    // Queries ACCESS1-1 for all MPLS LSPs and returns the first SR-TE entry whose
    // name contains "a1-3" or "access1-3" (case-insensitive), or any active LSP
    // if none matches. Falls back gracefully when gNMI is unreachable.
    else if (parsedUrl.pathname === '/api/mpls/srte-lsp' && req.method === 'GET') {
        // Percorso REALE degli LSP SR-TE della teleprotezione (entrambi i versi), letto dai router:
        // stato LSP + hop effettivi (actual-route-hop-list). Cache di 3 s; cronologia dei cambi di percorso.
        try {
            const out = await getSrteLspSnapshot();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out));
        } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            // Return a well-formed response even on error (overlay still renders statically)
            res.end(JSON.stringify({
                ts:        new Date().toISOString(),
                headend:   'ACCESS1-1',
                tailend:   'ACCESS1-3',
                path:      ['a1-1', 'acc1', 'acc2', 'a1-3'],
                lspName:   'SR-TE LSP',
                operState: 'unknown',
                error:     err.message
            }));
        }
    }
    // ── Telemetry All-Nodes ──────────────────────────────────────────────────
    // GET /api/telemetry/all
    // Returns the in-memory telemetryCache built and refreshed by
    // initPushTelemetry() (updated every 60 s with IS-IS merge strategy).
    // Serving from cache avoids the 7×8 parallel gNMI burst that was causing
    // Nokia SR OS TIMOS to drop IS-IS interface/adjacency queries intermittently.
    // If the cache is not yet ready (server just started) we wait up to 10 s.
    else if (parsedUrl.pathname === '/api/telemetry/all' && req.method === 'GET') {
        try {
            // Wait for cache if server just started (max 10 s).
            if (!telemetryCache.ready) {
                await new Promise((resolve, reject) => {
                    const deadline = Date.now() + 10_000;
                    const poll = setInterval(() => {
                        if (telemetryCache.ready) { clearInterval(poll); resolve(); }
                        else if (Date.now() > deadline) { clearInterval(poll); resolve(); /* serve partial */ }
                    }, 300);
                });
            }

            res.writeHead(200, {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify({
                ts:    telemetryCache.ts || new Date().toISOString(),
                nodes: telemetryCache.nodes,
                lsp:   telemetryCache.lsp,
            }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
    }
    // ── LEGACY /api/telemetry/all – fresh-fetch variant (kept for debug) ──────
    // GET /api/telemetry/fresh — bypasses cache, re-fetches all nodes live.
    // Use only for debugging; will cause IS-IS gaps under concurrent load.
    else if (parsedUrl.pathname === '/api/telemetry/fresh' && req.method === 'GET') {
        try {
            const nodeIds = Object.keys(MPLS_CFG.nodes || {});

            // Helper: route-table summary for one node (graceful on failure).
            // SR-OS returns the entire route-table as a single object at the
            // /route-table path; routes are under .unicast.ipv4.route[] with
            // field "ipv4-prefix" and "protocol". Leaf-path predicates like
            // route[dest-prefix=*] are not supported on this platform.
            async function fetchRouteTable(host, gnmiPort) {
                try {
                    const updates = await gnmicGet(
                        host, gnmiPort,
                        '/state/router[router-name=Base]/route-table'
                    );
                    if (!updates.length) return null;

                    // updates[0].values has one key like "state/router/route-table"
                    const rtObj = Object.values(updates[0].values || {})[0] || {};
                    const routes = (rtObj.unicast || {}).ipv4?.route || [];

                    const byProtocol = {};
                    for (const r of routes) {
                        // protocol values observed: 'local', 'isis', 'bgp', 'static', 'ospf'
                        const proto = (r.protocol || 'unknown').toLowerCase();
                        byProtocol[proto] = (byProtocol[proto] || 0) + 1;
                    }
                    const total = routes.length;
                    return { total, byProtocol };
                } catch {
                    return null; // caller renders '—'
                }
            }

            // Semaphore: max 2 nodes fetched concurrently (2×8 = 16 peak docker-exec
            // calls).  3 was causing Nokia SR OS TIMOS to drop IS-IS interface queries
            // intermittently due to gRPC connection-slot exhaustion under 24-call burst.
            const nodeSem = createSemaphore(2);

            const nodePromises = nodeIds.map(async nodeId => {
                const cfg = MPLS_CFG.nodes[nodeId];
                const release = await nodeSem();
                try {
                    const nodeData = await fetchGnmicNodeData(nodeId);
                    const routes   = await fetchRouteTable(cfg.host, cfg.gnmiPort || 57400);
                    return {
                        nodeId,
                        data: {
                            name:       cfg.name       || nodeId,
                            role:       cfg.role       || 'unknown',
                            host:       cfg.host,
                            interfaces: nodeData.interfaces || [],
                            ports:      nodeData.ports      || [],
                            isis:       nodeData.isis       || null,
                            sr:         nodeData.sr         || null,
                            routes
                        }
                    };
                } catch (err) {
                    return {
                        nodeId,
                        data: {
                            name:  cfg.name || nodeId,
                            role:  cfg.role || 'unknown',
                            host:  cfg.host,
                            error: err.message,
                            interfaces: [], ports: [], isis: null, sr: null, routes: null
                        }
                    };
                } finally {
                    release();
                }
            });

            const headendCfgLsp = (MPLS_CFG.nodes || {})['mpls-a1-1'];

            // Run node fetches + LSP fetch + hop-list fetch all concurrently
            const [nodeResults, lspRaw, hopUpdates] = await Promise.all([
                Promise.allSettled(nodePromises),

                // ── LSP state (same as before, but now also captures arHopListIndex)
                (async () => {
                    try {
                        if (!headendCfgLsp) return null;
                        const lspUpdates = await gnmicGet(
                            headendCfgLsp.host, headendCfgLsp.gnmiPort || 57400,
                            '/state/router[router-name=Base]/mpls/lsp[lsp-name=*]'
                        ).catch(() => []);
                        if (!lspUpdates.length) return { operState: 'unknown', lspName: 'SR-TE LSP', paths: [] };
                        const match = lspUpdates.find(u => {
                            const nm = (u.Path || '').toLowerCase();
                            return nm.includes('a1-3') || nm.includes('access1-3');
                        }) || lspUpdates[0];
                        const nameM = match.Path.match(/lsp\[lsp-name=([^\]]+)\]/i);
                        const lspName = nameM ? nameM[1] : 'SR-TE LSP';
                        const obj = Object.values(match.values || {})[0] || {};
                        const operState = ['up','down'].includes((obj['oper-state']||'').toLowerCase())
                            ? obj['oper-state'].toLowerCase() : 'unknown';
                        const activePath = obj['active-path'] || null;
                        const paths = [];
                        // Extract ar-hop-list-index so we can later join with the hop-list data
                        (Array.isArray(obj.primary)   ? obj.primary   : []).forEach(p => paths.push({
                            name: p['path-name']||'primary', type:'primary',
                            operState:(p['oper-state']||'unknown').toLowerCase(),
                            pathState: p['path-state']||'—',
                            arHopListIndex: p['ar-hop-list-index'] ?? null
                        }));
                        (Array.isArray(obj.secondary) ? obj.secondary : []).forEach(s => paths.push({
                            name: s['path-name']||'secondary', type:'secondary',
                            operState:(s['oper-state']||'unknown').toLowerCase(),
                            pathState: s['path-state']||'—',
                            arHopListIndex: s['ar-hop-list-index'] ?? null
                        }));
                        const hit = paths.find(p => p.name === activePath);
                        return { lspName, operState, activePath,
                                 pathType: hit ? hit.type : 'unknown',
                                 headend: 'ACCESS1-1', tailend: 'ACCESS1-3',
                                 headendNodeId: 'mpls-a1-1', tailendNodeId: 'mpls-a1-3',
                                 paths };
                    } catch { return null; }
                })(),

                // ── Actual-route hop-list from headend — gives us the real forwarding path
                headendCfgLsp ? gnmicGet(
                    headendCfgLsp.host, headendCfgLsp.gnmiPort || 57400,
                    '/state/router[router-name=Base]/mpls/actual-route-hop-list[hop-list-index=*]'
                ).catch(() => []) : Promise.resolve([])
            ]);

            // Assemble nodes map
            const nodes = {};
            for (const result of nodeResults) {
                if (result.status === 'fulfilled') {
                    const { nodeId, data } = result.value;
                    nodes[nodeId] = data;
                }
            }

            // ── Build router-id → nodeId map from each node's system interface IP
            const routerIdToNode = {};
            for (const [nodeId, data] of Object.entries(nodes)) {
                const sysIf = (data.interfaces || []).find(i => i.name === 'system');
                if (sysIf && sysIf.ipv4) routerIdToNode[sysIf.ipv4] = nodeId;
            }

            // ── Parse hop-lists: group updates by hop-list-index, sort by hop-index
            const hopLists = {};
            for (const upd of hopUpdates) {
                const m = (upd.Path || '').match(/hop-list-index=(\d+)/);
                if (!m) continue;
                const idx = +m[1];
                const obj = Object.values(upd.values || {})[0] || {};
                (hopLists[idx] = hopLists[idx] || []).push({
                    hopIndex: +(obj['hop-index'] || 0),
                    routerId: obj['router-id'] || null
                });
            }
            for (const k of Object.keys(hopLists))
                hopLists[k].sort((a, b) => a.hopIndex - b.hopIndex);

            // ── Enrich each LSP path with an ordered list of node-ids (for topology overlay)
            const lspResult = lspRaw;
            if (lspResult && lspResult.paths) {
                lspResult.paths = lspResult.paths.map(p => {
                    const hlIdx = p.arHopListIndex;
                    const hops = (hlIdx != null && hopLists[hlIdx])
                        ? hopLists[hlIdx].map(h => routerIdToNode[h.routerId]).filter(Boolean)
                        : [];
                    // Full node-id sequence: headend + intermediate hops (tailend is last hop)
                    const nodeHops = ['mpls-a1-1', ...hops];
                    return { ...p, nodeHops };
                });
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ts: new Date().toISOString(), nodes, lsp: lspResult }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
    }
    // ── SSE push stream ───────────────────────────────────────────────────
    // GET /api/events
    // Long-lived text/event-stream connection. Sends a 'telemetry' event
    // immediately with the current cache, then on every gNMI ON_CHANGE.
    else if (parsedUrl.pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
            'Content-Type':                'text/event-stream',
            'Cache-Control':               'no-cache',
            'Connection':                  'keep-alive',
            'Access-Control-Allow-Origin': '*',
            'X-Accel-Buffering':           'no',  // disable nginx proxy buffering
        });
        res.flushHeaders();

        if (telemetryCache.ready) {
            // Deliver current state immediately so the page doesn't wait
            res.write(`event: telemetry\ndata: ${JSON.stringify({
                ts: telemetryCache.ts, nodes: telemetryCache.nodes, lsp: telemetryCache.lsp
            })}\n\n`);
        } else {
            res.write('event: wait\ndata: {}\n\n');
        }

        // Heartbeat every 25 s — keeps the connection alive through proxies
        const hb = setInterval(() => {
            try { res.write(': heartbeat\n\n'); }
            catch { clearInterval(hb); sseClients.delete(res); }
        }, 25_000);

        sseClients.add(res);
        req.on('close', () => { clearInterval(hb); sseClients.delete(res); });
    }

    // ── Servizi L2 (VPLS / EVPN) tra i siti di accesso: registro, anteprima, applicazione (services.js) ──
    else if (parsedUrl.pathname.startsWith('/api/services')) {
        await SERVICES.handle(req, res, parsedUrl);
    }
    // ── Terminale di services.html: comandi in sola lettura sui router (lib/cli.js) ──
    else if (parsedUrl.pathname === '/api/cli') {
        await CLI.handle(req, res, SERVICES.sros);
    }
    // ── PCE (Pola) via pce-bridge ────────────────────────────────────────────
    // /api/pce/*  →  proxy verso il pce-bridge (REST + SSE, vedi SMART-GRID-DEMO/pce/bridge).
    // Se la sezione "pce" di config.json è disabilitata (lab senza PCE) risponde 503.
    else if (parsedUrl.pathname.startsWith('/api/pce/')) {
        // /api/pce/scenarios...: scenari (policy + guasti + verifiche), gestiti qui; il resto va al bridge
        if (!(await SCEN.handle(req, res, parsedUrl))) proxyPce(req, res, parsedUrl);
    }

    // ── Fault simulation: port-state control ─────────────────────────────────
    // POST /api/sim/port-state?action=shutdown|noshutdown&node=mpls-a1-1
    //
    // Iterates over the node's `ports` array from config.json and sends a
    // gNMI SET (admin-state disable/enable) to each port on the SR-OS router.
    // Returns { node, action, results: [{port, ok, detail}] }.
    //
    // The visual simulation in the dashboard is independent of this call —
    // the frontend applies CSS fault state immediately on button press and
    // calls this endpoint in the background to reflect the change in hardware.
    else if (parsedUrl.pathname === '/api/sim/port-state' && req.method === 'POST') {
        const action = parsedUrl.query.action;                       // 'shutdown' | 'noshutdown'
        const nodeKey = parsedUrl.query.node || 'mpls-a1-1';

        if (!action || !['shutdown', 'noshutdown'].includes(action)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'action must be shutdown or noshutdown' }));
            return;
        }

        const nodeCfg = (MPLS_CFG.nodes || {})[nodeKey];
        if (!nodeCfg) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `node ${nodeKey} not in config` }));
            return;
        }

        const adminState = action === 'shutdown' ? 'disable' : 'enable';
        const ports = nodeCfg.ports || [];

        // Fire all port SETs in parallel; collect individual results.
        const settled = await Promise.allSettled(
            ports.map(portId => gnmicSet(nodeCfg.host, nodeCfg.gnmiPort, portId, adminState))
        );

        const results = ports.map((portId, i) => ({
            port:   portId,
            ok:     settled[i].status === 'fulfilled',
            detail: settled[i].status === 'fulfilled'
                        ? settled[i].value || 'ok'
                        : settled[i].reason?.message || 'error',
        }));

        const allOk = results.every(r => r.ok);
        res.writeHead(allOk ? 200 : 207, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            node:   nodeKey,
            host:   nodeCfg.host,
            action,
            adminState,
            results,
        }));
    }

    // ── Static file serving ──────────────────────────────────────────────────
    // Serves dashboard assets directly so the browser opens http://localhost:3000
    // instead of file://, avoiding corporate-proxy interception of localhost fetches.
    else {
        const MIME = {
            '.html': 'text/html; charset=utf-8',
            '.js':   'application/javascript; charset=utf-8',
            '.css':  'text/css; charset=utf-8',
            '.json': 'application/json; charset=utf-8',
            '.svg':  'image/svg+xml',
            '.png':  'image/png',
            '.ico':  'image/x-icon',
        };

        // Rewrite bare "/" to the main dashboard (the mimic-board page;
        // the previous one is still served at /smart-grid.html)
        const filePath = parsedUrl.pathname === '/'
            ? path.join(__dirname, 'sinottico.html')
            : path.join(__dirname, parsedUrl.pathname);

        // Block path traversal outside the project directory
        if (!filePath.startsWith(__dirname)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden' }));
            return;
        }

        fs.readFile(filePath, (err, data) => {
            if (err) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Not found' }));
                return;
            }
            const ext  = path.extname(filePath).toLowerCase();
            const mime = MIME[ext] || 'application/octet-stream';
            res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });   // niente copie vecchie di JS e pagine dopo un aggiornamento
            res.end(data);
        });
    }
});

// Kill orphan subscription processes when this process exits so the next
// start begins with a clean slate (no accumulated connection-slot leak).
function cleanupOnExit() {
    exec(`pkill -f 'gnmic.*--mode stream' 2>/dev/null`);
}
process.on('exit',    cleanupOnExit);
process.on('SIGTERM', () => { cleanupOnExit(); process.exit(0); });
process.on('SIGINT',  () => { cleanupOnExit(); process.exit(0); });

// Start server, then bootstrap push telemetry in the background
// Indirizzo di ascolto: DASH_HOST (o LAB_BIND), impostato da start-all.sh; default tutte le interfacce.
const BIND = process.env.DASH_HOST || process.env.LAB_BIND || '0.0.0.0';
server.listen(PORT, BIND, () => {
    console.log(`Ping service running on http://${BIND}:${PORT}`);
    console.log(`Monitoring IPs: ${ALLOWED_IPS.join(', ')}`);
    const exampleIp = ALLOWED_IPS[0];
    console.log(`  curl http://${BIND === '0.0.0.0' ? 'localhost' : BIND}:${PORT}/ping?ip=${exampleIp}`);
    // Decide se i router si raggiungono dall'host o via docker exec, poi avvia le sottoscrizioni gNMI ON_CHANGE
    NET.detect(ALLOWED_IPS[0]).then(m => {
        console.log(`Accesso ai router: ${m === 'docker' ? `via docker exec nel container "${NET.container}" (host non raggiunge la rete di management)` : 'diretto dall\'host'}`);
        initPushTelemetry();
    });
});

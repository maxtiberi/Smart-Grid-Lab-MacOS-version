// lib/health.js — salute di nodi e link: ping, container, stato delle porte.
// Estratto da ping-service.js senza modifiche alla logica.
const http = require('http');
const fs = require('fs');
const { exec, spawn } = require('child_process');
const url = require('url');
const path = require('path');
const { CONFIG, PORT, ALLOWED_IPS, MPLS_CFG, NET, GNMIC_CREDS } = require('./context');

// ── Function to ping an IP address ───────────────────────────────────────
function pingHost(ip) {
    return new Promise((resolve, reject) => {
        // Validate IP is in allowed list
        if (!ALLOWED_IPS.includes(ip)) {
            reject(new Error('IP not allowed'));
            return;
        }

        // Ping dall'host o dal container di management (macOS/OrbStack), con le opzioni giuste per piattaforma
        const pingCommand = NET.pingCommand(ip);

        exec(pingCommand, (error, stdout, stderr) => {
            if (error) {
                resolve({
                    ip: ip,
                    alive: false,
                    error: error.message,
                    timestamp: new Date().toISOString()
                });
            } else {
                // Parse output to check if ping was successful
                const success = stdout.toLowerCase().includes('ttl=') ||
                               stdout.toLowerCase().includes('time=');

                resolve({
                    ip: ip,
                    alive: success,
                    timestamp: new Date().toISOString()
                });
            }
        });
    });
}

// ── MPLS Access Node Health ───────────────────────────────────────────────────
// Checks container liveness (docker ps label filter) + RTU-facing port oper-state
// (gnmic). Returns { containerRunning, rtuPort, rtuPortUp, healthy }.

function dockerContainerRunning(cLabNodeName) {
    return new Promise((resolve) => {
        exec(`docker ps -q --filter "name=${cLabNodeName}"`,
            { timeout: 5000 },
            (err, stdout) => {
                resolve(!err && stdout.trim().length > 0);
            }
        );
    });
}

// Query all port oper-states for a node in one gnmic call.
// Returns { '1/1/c1/1': 'up', '1/1/c2/1': 'down', ... } or null on failure.
function gnmicAllPortStates(host, gnmiPort) {
    return new Promise((resolve) => {
        const cmd = [
            ...NET.gnmicPrefix(),
            '-a', `${host}:${gnmiPort}`,
            '-u', GNMIC_CREDS.username,
            '-p', GNMIC_CREDS.password,
            '--insecure',
            'get',
            '--path', '/state/port[port-id=*]/oper-state',
            '--format', 'json'
        ].join(' ');

        exec(cmd, { maxBuffer: 2 * 1024 * 1024, timeout: 10000 }, (err, stdout) => {
            if (err) { resolve(null); return; }
            try {
                const parsed = JSON.parse(stdout);
                const updates = parsed.flatMap(s => s.updates || []);
                const result = {};
                for (const u of updates) {
                    // Port ID lives in the Path field, e.g. "state/port[port-id=1/1/c1/1]/oper-state"
                    const m = (u.Path || '').match(/port-id=([^\]]+)\]/);
                    if (m) result[m[1]] = String(Object.values(u.values)[0]).toLowerCase();
                }
                resolve(result);
            } catch { resolve(null); }
        });
    });
}

// Topology links — each entry maps a link ID to one or two (nodeId, portId) endpoints.
// A link with only endpoint `a` (no `b`) goes to an unmonitored device (RTU).
const MPLS_LINKS = [
    { id: 'link-dc1-dc2',   a: ['mpls-dc1',  '1/1/c2/1'], b: ['mpls-dc2',  '1/1/c2/1'] },
    { id: 'link-dc1-acc1',  a: ['mpls-dc1',  '1/1/c1/1'], b: ['mpls-acc1', '1/1/c1/1'] },
    { id: 'link-dc2-acc2',  a: ['mpls-dc2',  '1/1/c1/1'], b: ['mpls-acc2', '1/1/c1/1'] },
    { id: 'link-acc1-acc2', a: ['mpls-acc1', '1/1/c3/1'], b: ['mpls-acc2', '1/1/c3/1'] },
    { id: 'link-acc1-a1-1', a: ['mpls-acc1', '1/1/c2/1'], b: ['mpls-a1-1', '1/1/c2/1'] },
    { id: 'link-acc2-a1-3', a: ['mpls-acc2', '1/1/c2/1'], b: ['mpls-a1-3', '1/1/c2/1'] },
    { id: 'link-a1-1-a1-2', a: ['mpls-a1-1', '1/1/c1/1'], b: ['mpls-a1-2', '1/1/c1/1'] },
    { id: 'link-a1-2-a1-3', a: ['mpls-a1-2', '1/1/c2/1'], b: ['mpls-a1-3', '1/1/c1/1'] },
    { id: 'link-a1-1-rtu1', a: ['mpls-a1-1', '1/1/c3/1'], b: null },
    { id: 'link-a1-3-rtu2', a: ['mpls-a1-3', '1/1/c3/1'], b: null },
];

// Query a single port oper-state via gnmic; returns 'up', 'down', or null.
function gnmicPortState(host, gnmiPort, portId) {
    return new Promise((resolve) => {
        const cmd = [
            ...NET.gnmicPrefix(),
            '-a', `${host}:${gnmiPort}`,
            '-u', GNMIC_CREDS.username,
            '-p', GNMIC_CREDS.password,
            '--insecure',
            'get',
            '--path', `/state/port[port-id=${portId}]/oper-state`,
            '--format', 'json'
        ].join(' ');

        exec(cmd, { maxBuffer: 1024 * 1024, timeout: 8000 }, (err, stdout) => {
            if (err) { resolve(null); return; }
            try {
                const parsed = JSON.parse(stdout);
                const updates = parsed.flatMap(s => s.updates || []);
                const state = updates.length > 0
                    ? String(Object.values(updates[0].values)[0]).toLowerCase()
                    : null;
                resolve(state);
            } catch { resolve(null); }
        });
    });
}

async function checkAccessNodeHealth(nodeId) {
    const nodeCfg = (MPLS_CFG.nodes || {})[nodeId];
    if (!nodeCfg) return { healthy: false, error: `Unknown node: ${nodeId}` };

    // Use the node's display name (e.g. "ACCESS1-1") which matches the Docker container name.
    const containerRunning = await dockerContainerRunning(nodeCfg.name);

    // Find the port that links to an RTU (look for a link whose dest contains 'RTU')
    const links = nodeCfg.links || {};
    const rtuPort = Object.entries(links).find(([, dest]) =>
        /^RTU/i.test(dest)
    )?.[0] ?? null;

    let rtuPortUp = null;
    if (containerRunning && rtuPort) {
        const state = await gnmicPortState(nodeCfg.host, nodeCfg.gnmiPort || 57400, rtuPort);
        rtuPortUp = (state === null) ? null : (state === 'up');
    }

    // rtuPortUp===null means gnmic unavailable — treat as unknown, not down
    const healthy = containerRunning && rtuPortUp !== false;
    return { nodeId, containerRunning, rtuPort, rtuPortUp, healthy, ts: new Date().toISOString() };
}

module.exports = { pingHost, dockerContainerRunning, gnmicAllPortStates, MPLS_LINKS, gnmicPortState, checkAccessNodeHealth };

// lib/pce-proxy.js — proxy /api/pce/* verso il pce-bridge (REST + SSE).
const http = require('http');
const fs = require('fs');
const { exec, spawn } = require('child_process');
const url = require('url');
const path = require('path');
const { CONFIG, PORT, ALLOWED_IPS, MPLS_CFG, NET, GNMIC_CREDS } = require('./context');

// ── PCE: proxy verso il pce-bridge ──────────────────────────────────────────
// Nessuna dipendenza: http nativo. Il bridge gira nel container di Pola (192.168.30.41:8090).
const PCE_CFG = CONFIG.pce || {};
const PCE_URL = process.env.PCE_BRIDGE_URL || PCE_CFG.bridgeUrl || 'http://192.168.30.41:8090';
const PCE_ENABLED = process.env.PCE_ENABLED ? process.env.PCE_ENABLED !== '0' : PCE_CFG.enabled !== false && !!CONFIG.pce;


function proxyPce(req, res, parsedUrl) {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (!PCE_ENABLED) return json(503, { error: 'PCE non abilitato (sezione "pce" di config.json)', enabled: false });
    // Solo i percorsi e i metodi previsti: il proxy non è un relay generico
    const allowed = (req.method === 'GET') || (req.method === 'POST' && parsedUrl.pathname === '/api/pce/policies')
        || (req.method === 'DELETE' && /^\/api\/pce\/policies\/[A-Za-z0-9._:-]{1,80}$/.test(parsedUrl.pathname));
    if (!allowed) return json(405, { error: 'metodo non consentito' });
    const target = new URL(parsedUrl.pathname + (parsedUrl.search || ''), PCE_URL);
    const isSse = parsedUrl.pathname === '/api/pce/events';
    const up = http.request(target, {
        method: req.method,
        headers: { 'Content-Type': req.headers['content-type'] || 'application/json', 'Accept': isSse ? 'text/event-stream' : 'application/json' },
        timeout: isSse ? 0 : 8000,
    }, (r) => {
        const h = { 'Content-Type': r.headers['content-type'] || 'application/json', 'Cache-Control': 'no-cache' };
        if (isSse) { h['Connection'] = 'keep-alive'; h['X-Accel-Buffering'] = 'no'; }
        res.writeHead(r.statusCode || 502, h);
        r.pipe(res);
        req.on('close', () => up.destroy());
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', (e) => { if (!res.headersSent) json(502, { error: 'pce-bridge non raggiungibile: ' + e.message, enabled: true }); else res.end(); });
    if (req.method === 'POST') req.pipe(up); else up.end();
}

module.exports = { PCE_CFG, PCE_URL, PCE_ENABLED, proxyPce };

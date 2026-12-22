// lib/context.js — configurazione condivisa dal backend: config.json, accesso ai router (net-exec), IP consentiti.
const fs = require('fs');
const path = require('path');

// Load centralized config (single source of truth).
const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const PORT = CONFIG.services.pingService.port;
// Allow pings to MPLS network nodes and MPLS RTUs.
const ALLOWED_IPS = [
    ...Object.values(CONFIG.mplsNetwork?.nodes || {}).map(n => n.host),
    ...Object.values(CONFIG.mplsRtus           || {}).map(n => n.host),
];

// Runs gnmic directly on the host against the router management IPs.
const MPLS_CFG  = CONFIG.mplsNetwork;
// Ping e gnmic verso i router: dall'host (Linux) o con docker exec nella rete di management (macOS/OrbStack) — vedi net-exec.js
const NET = require('../net-exec').create(MPLS_CFG);
const GNMIC_CREDS = MPLS_CFG.credentials;

module.exports = { CONFIG, PORT, ALLOWED_IPS, MPLS_CFG, NET, GNMIC_CREDS };

'use strict';
// Accesso di rete ai router: dall'host oppure "dentro" la rete di management di containerlab.
//
// Su Linux i router (192.168.30.x) sono raggiungibili direttamente dall'host. Su macOS (OrbStack, Docker Desktop)
// gli indirizzi dei container NON sono raggiungibili dal Mac: ping e gnmic dall'host falliscono. In quel caso ping e gnmic
// vengono eseguiti con `docker exec` dentro un container che sta nella rete di management (di default `gnmic`,
// che ha sia ping sia il binario /app/gnmic).
//
// Modalità (config.json → mplsNetwork.networkAccess.mode, oppure variabile NET_ACCESS):
//   auto   (default) prova il ping dall'host; se fallisce e il container risponde, usa docker exec
//   host   sempre dall'host        docker   sempre con docker exec
const { exec, spawn } = require('child_process');

function create(mplsCfg = {}) {
    const na = mplsCfg.networkAccess || {};
    const requested = (process.env.NET_ACCESS || na.mode || 'auto').toLowerCase();
    const container = String(na.container || 'gnmic');
    const gnmicInContainer = String(na.gnmicBinary || '/app/gnmic');
    const hostGnmic = mplsCfg.gnmicHostBinary || '/usr/local/bin/gnmic';
    if (!/^[\w.-]+$/.test(container)) throw new Error('networkAccess.container non valido: ' + container);
    const st = { mode: 'host' };

    // -W: Linux = secondi, macOS = millisecondi (con «-W 2» il Mac aspetta 2 ms e dà sempre errore).
    const hostPing = (ip) => process.platform === 'win32' ? `ping -n 1 -w 2000 ${ip}`
        : process.platform === 'darwin' ? `ping -c 1 -W 2000 ${ip}` : `ping -c 1 -W 2 ${ip}`;
    const dockerPing = (ip) => `docker exec ${container} ping -c 1 -W 2 ${ip}`;
    const run = (cmd) => new Promise((ok) => exec(cmd, { timeout: 8000 }, (e) => ok(!e)));

    return {
        get mode() { return st.mode; },
        container,
        pingCommand: (ip) => (st.mode === 'docker' ? dockerPing(ip) : hostPing(ip)),
        gnmicPrefix: () => (st.mode === 'docker' ? ['docker', 'exec', container, gnmicInContainer] : [hostGnmic]),
        spawnGnmic(args, opts) { const p = this.gnmicPrefix(); return spawn(p[0], [...p.slice(1), ...args], opts); },
        async detect(probeIp) {
            if (requested === 'host' || requested === 'docker') { st.mode = requested; return st.mode; }
            if (await run(hostPing(probeIp))) { st.mode = 'host'; return st.mode; }
            st.mode = (await run(dockerPing(probeIp))) ? 'docker' : 'host';
            return st.mode;
        },
    };
}
module.exports = { create };

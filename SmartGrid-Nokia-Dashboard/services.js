'use strict';
// services.js — servizi L2 (VPLS ed EVPN) tra i siti di accesso: registro, generazione della configurazione
// a tutti i livelli (porta, BGP, tag, servizio, LSP del PCE, sotto-interfacce degli RTU), anteprima,
// applicazione con rollback, verifica, cancellazione. Nessuna dipendenza npm.
//
//   - dal backend della dashboard: rotte /api/services (ping-service.js)
//   - da riga di comando:          node services.js list | check | apply-all | apply <nome> | delete <nome>
//
// Il registro è nella cartella services/ del repository (un file JSON per servizio): è la configurazione
// desiderata, che lab.sh riapplica dopo ogni avvio del laboratorio.

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const DIR = __dirname;
const CONFIG = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8'));
const REG_DIR = process.env.SERVICES_DIR || path.join(DIR, '..', 'services');
const PCE_URL = process.env.PCE_BRIDGE_URL || (CONFIG.pce && CONFIG.pce.bridgeUrl) || 'http://192.168.30.41:8090';
const CREDS = CONFIG.mplsNetwork.credentials;
const NODES = Object.values(CONFIG.mplsNetwork.nodes).reduce((m, n) => (m[n.name] = n, m), {});

// ── siti consentiti: router di accesso, porta verso l'RTU, interfaccia dell'RTU ──────────────────────
const SITES = Object.fromEntries(Object.entries((CONFIG.topology && CONFIG.topology.sites) || {})
    .filter(([k]) => !k.startsWith('_')));   // da config.json «topology.sites»: router, porta, RTU, interfaccia
const LEGACY_SAP_SERVICE = 'TELEPROTECTION';      // VPLS 100 (GOOSE): sul SAP :* dopo il passaggio a dot1q
const PROTECTED_SERVICES = new Set(['TELEPROTECTION', 'RTU-SCADA', 'SCADA']);   // mai toccati
const RESERVED_VLANS = new Set([0, 1, 4095]);
const AS = 65000;

// ── registro ─────────────────────────────────────────────────────────────────────────────────────────
const nameOk = s => /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(s);
function listServices() {
    if (!fs.existsSync(REG_DIR)) return [];
    return fs.readdirSync(REG_DIR).filter(f => f.endsWith('.json')).sort()
        .map(f => { try { return JSON.parse(fs.readFileSync(path.join(REG_DIR, f), 'utf8')); } catch { return null; } })
        .filter(Boolean);
}
function getService(name) { return listServices().find(s => s.name === name) || null; }
function saveService(spec) {
    fs.mkdirSync(REG_DIR, { recursive: true });
    fs.writeFileSync(path.join(REG_DIR, spec.name + '.json'), JSON.stringify(spec, null, 2) + '\n');
}
function removeService(name) { try { fs.unlinkSync(path.join(REG_DIR, name + '.json')); } catch {} }

// ── validazione e normalizzazione della richiesta ────────────────────────────────────────────────────
function normalize(input) {
    const e = [];
    const s = {
        name: String(input.name || '').trim(),
        type: input.type === 'vpls' ? 'vpls' : input.type === 'evpn' ? 'evpn' : null,
        vlan: Number(input.vlan),
        service_id: input.service_id ? Number(input.service_id) : null,
        transport: input.transport === 'pce' ? 'pce' : 'sr-isis',
        metric: ['igp', 'te', 'delay', 'hopcount'].includes(input.metric) ? input.metric : 'te',
        sites: (input.sites || []).map(x => ({ node: x.node, ip: (x.ip || '').trim() })),
        description: String(input.description || '').slice(0, 120),
    };
    // valori facoltativi (servono a migrare un servizio esistente mantenendo RD, RT, EVI e nomi delle LSP)
    for (const k of ['rd', 'rt', 'evi']) if (input[k] != null && input[k] !== '') s[k] = input[k];
    if (input.lsps && typeof input.lsps === 'object') s.lsps = input.lsps;
    if (input.created_at) s.created_at = input.created_at;

    if (!nameOk(s.name)) e.push('nome non valido: lettere, cifre, - e _ (max 40), deve iniziare con lettera o cifra');
    if (PROTECTED_SERVICES.has(s.name)) e.push(`il servizio «${s.name}» è protetto e non può essere gestito da qui`);
    if (!s.type) e.push('tipo: vpls oppure evpn');
    if (!Number.isInteger(s.vlan) || s.vlan < 2 || s.vlan > 4094 || RESERVED_VLANS.has(s.vlan)) e.push('VLAN tra 2 e 4094');
    if (s.service_id != null && (!Number.isInteger(s.service_id) || s.service_id < 2 || s.service_id > 2147483647)) e.push('service-id non valido');
    if (s.type === 'vpls' && s.transport === 'pce') e.push('il VPLS classico usa SDP, che non possono legarsi alle LSP del PCE: per il PCE scegli EVPN');
    const nodes = s.sites.map(x => x.node);
    if (nodes.length < 2) e.push('servono almeno due siti');
    if (new Set(nodes).size !== nodes.length) e.push('siti ripetuti');
    for (const x of s.sites) {
        if (!SITES[x.node]) e.push(`sito ${x.node} non consentito (ammessi: ${Object.keys(SITES).join(', ')})`);
        if (x.ip && !/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(x.ip)) e.push(`indirizzo ${x.ip} non valido (formato a.b.c.d/nn)`);
    }
    if (s.type === 'vpls' && nodes.length !== 2) e.push('nella v1 il VPLS classico collega esattamente due siti');
    return { spec: s, errors: e };
}
function nextServiceId(services) {
    const used = new Set(services.map(x => x.service_id));
    for (let i = 400; i < 2000; i++) if (!used.has(i)) return i;
    return null;
}

// ── accesso ai router (MD-CLI via SSH, come pce/l2/apply.sh) ─────────────────────────────────────────
function sros(nodeName, lines, timeoutMs = 90000) {
    const n = NODES[nodeName];
    return new Promise((resolve) => {
        const p = spawn('sshpass', ['-p', CREDS.password, 'ssh', '-tt', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR',
            '-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=10', `${CREDS.username}@${n.host}`], { stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
        const t = setTimeout(() => { try { p.kill(); } catch {} }, timeoutMs);
        p.on('close', () => { clearTimeout(t); resolve(out.replace(/\r/g, '')); });
        p.on('error', e => { clearTimeout(t); resolve('MAJOR: ' + e.message); });
        p.stdin.write(['environment more false', ...lines, 'logout', ''].join('\n'));
        p.stdin.end();
    });
}
async function runningFlat(nodeName) {
    const out = await sros(nodeName, ['admin show configuration flat']);
    return out.split('\n').map(l => l.trim()).filter(l => l.startsWith('configure'))
        .map(l => l.replace(/^configure \{ (.*) \}$/, 'configure $1'));
}
// sessione privata: comandi, validate, compare, poi commit o discard
async function candidate(nodeName, cmds, commit) {
    const out = await sros(nodeName, ['edit-config private', ...cmds, 'exit all', 'validate', 'compare', commit ? 'commit' : 'discard', 'quit-config']);
    const errors = out.split('\n').filter(l => /^(MINOR|MAJOR|CRITICAL)/.test(l.trim()))
        .map(l => /#2102/.test(l) ? l.trim() + ' — sul router è aperta una sessione di configurazione ESCLUSIVA: chiudila (commit o quit-config) e riprova' : l.trim());
    const cmpStart = out.search(/# compare\s*\n/);
    let diff = [];
    if (cmpStart >= 0) {
        const tail = out.slice(cmpStart).split('\n').slice(1);
        for (const l of tail) { if (/# (commit|discard)/.test(l)) break; if (/^\s*[+-]\s/.test(l)) diff.push(l.replace(/\s+$/, '')); }
    }
    return { ok: errors.length === 0, errors, diff };
}

// ── generazione della configurazione ─────────────────────────────────────────────────────────────────
const q = s => `"${s}"`;
function plan(spec, running) {
    // running: { node: [righe flat] } letto dai router; serve per non duplicare o rompere i prerequisiti
    const sid = spec.service_id;
    const svc = `/configure service vpls ${q(spec.name)}`;
    const rt = spec.rt || `target:${AS}:${sid}`;
    const evi = spec.evi || sid;
    const comm = `SVC${sid}-RT`, pol = `SVC${sid}-IMPORT`;   // nomi corti: SR OS ammette al massimo 32 caratteri
    const out = {};
    const nodes = spec.sites.map(x => x.node);
    nodes.forEach((node, idx) => {
        const site = SITES[node], me = NODES[node], R = running[node] || [];
        const has = re => R.some(l => re.test(l));
        const layers = [];
        // 1. porta di accesso in dot1q (solo se non lo è già): il GOOSE passa dal SAP senza tag al SAP :*
        if (!has(new RegExp(`^configure port ${site.port} ethernet encap-type dot1q`))) {
            layers.push({ layer: 'porta', note: `${site.port} in dot1q; il VPLS ${LEGACY_SAP_SERVICE} (GOOSE) passa al SAP :* (breve interruzione del GOOSE)`, cmds: [
                `delete /configure service vpls ${q(LEGACY_SAP_SERVICE)} sap ${site.port}`,
                `/configure port ${site.port} ethernet encap-type dot1q`,
                `/configure service vpls ${q(LEGACY_SAP_SERVICE)} sap ${site.port}:*`,
            ] });
        }
        if (spec.type === 'evpn') {
            // 2. BGP EVPN tra i siti (condiviso tra i servizi)
            const peers = nodes.filter(x => x !== node).map(x => NODES[x].systemIp);
            const bgp = [];
            if (!has(/^configure router "Base" (autonomous-system |bgp local-as as-number )/)) bgp.push(`/configure router "Base" autonomous-system ${AS}`);
            if (!has(/^configure router "Base" bgp admin-state enable/)) bgp.push('/configure router "Base" bgp admin-state enable');
            bgp.push('/configure router "Base" bgp group "evpn" admin-state enable', '/configure router "Base" bgp group "evpn" type internal',
                `/configure router "Base" bgp group "evpn" local-address ${me.systemIp}`, '/configure router "Base" bgp group "evpn" family evpn true');
            for (const p of peers) bgp.push(`/configure router "Base" bgp neighbor ${q(p)} admin-state enable`, `/configure router "Base" bgp neighbor ${q(p)} group "evpn"`);
            layers.push({ layer: 'bgp', note: 'sessione BGP EVPN verso gli altri siti (condivisa)', cmds: bgp });
            // 3. trasporto su LSP del PCE: tag di tunnel e template (condivisi)
            if (spec.transport === 'pce') {
                layers.push({ layer: 'pce', note: 'le LSP del PCE portano il tag "PCE"; stack 3+3 etichette (con 5+3 il servizio va in LabelStackLimit)', cmds: [
                    '/configure routing-options admin-tags admin-tag "PCE"',
                    '/configure routing-options admin-tags route-admin-tag-policy "PCE-ONLY" include "PCE"',
                    '/configure router "Base" mpls lsp-template "pce-init-sr" admin-tag "PCE"',
                    '/configure router "Base" mpls lsp-template "pce-init-sr" metric 100',
                    '/configure router "Base" mpls lsp-template "pce-init-sr" max-sr-labels label-stack-size 3',
                ] });
            }
            // 4. servizio
            const rd = spec.rd || `${me.systemIp}:${sid}`;
            const cmds = [
                `/configure policy-options community ${q(comm)} member ${q(rt)}`,
                `/configure policy-options policy-statement ${q(pol)} entry 10 from community name ${q(comm)}`,
                `/configure policy-options policy-statement ${q(pol)} entry 10 action action-type accept`,
            ];
            if (spec.transport === 'pce') cmds.push(`/configure policy-options policy-statement ${q(pol)} entry 10 action admin-tag-policy "PCE-ONLY"`);
            cmds.push(`${svc} admin-state enable`, `${svc} service-id ${sid}`, `${svc} customer "1"`,
                `${svc} bgp 1 route-distinguisher ${q(rd)}`, `${svc} bgp 1 vsi-import [${q(pol)}]`,
                `${svc} bgp 1 route-target export ${q(rt)}`, `${svc} bgp 1 route-target import ${q(rt)}`,
                `${svc} bgp-evpn evi ${evi}`, `${svc} bgp-evpn mpls 1 admin-state enable`, `${svc} bgp-evpn mpls 1 ingress-replication-bum-label true`,
                `${svc} bgp-evpn mpls 1 auto-bind-tunnel resolution filter`);
            if (spec.transport === 'pce') cmds.push(`${svc} bgp-evpn mpls 1 auto-bind-tunnel resolution-filter sr-te true`, `${svc} bgp-evpn mpls 1 auto-bind-tunnel enforce-strict-tunnel-tagging true`);
            else cmds.push(`${svc} bgp-evpn mpls 1 auto-bind-tunnel resolution-filter sr-isis true`);
            cmds.push(`${svc} sap ${site.port}:${spec.vlan}`);
            layers.push({ layer: 'servizio', note: `VPLS ${sid} in EVPN-MPLS, EVI ${evi}, RT ${rt}, trasporto ${spec.transport === 'pce' ? 'LSP del PCE (tag PCE)' : 'SR-ISIS (IGP)'}`, cmds });
        } else {
            // VPLS classico: spoke-SDP statico su SR-ISIS verso l'altro sito (etichette di servizio statiche)
            const other = nodes[1 - idx], far = NODES[other].systemIp;
            const base = 3000 + 2 * (sid % 2000), inL = idx === 0 ? base : base + 1, egL = idx === 0 ? base + 1 : base;
            layers.push({ layer: 'servizio', note: `VPLS ${sid} classico: SDP ${sid} su SR-ISIS verso ${other}, etichette statiche ${inL}/${egL}`, cmds: [
                `/configure service sdp ${sid} admin-state enable`, `/configure service sdp ${sid} delivery-type mpls`,
                `/configure service sdp ${sid} signaling off`, `/configure service sdp ${sid} sr-isis true`,
                `/configure service sdp ${sid} far-end ip-address ${far}`,
                `${svc} admin-state enable`, `${svc} service-id ${sid}`, `${svc} customer "1"`,
                `${svc} spoke-sdp ${sid}:${sid} ingress vc-label ${inL}`, `${svc} spoke-sdp ${sid}:${sid} egress vc-label ${egL}`,
                `${svc} sap ${site.port}:${spec.vlan}`,
            ] });
        }
        out[node] = layers;
    });
    return out;
}
function deletePlan(spec) {
    const out = {};
    for (const { node } of spec.sites) {
        const cmds = [`/configure service vpls ${q(spec.name)} admin-state disable`, `delete /configure service vpls ${q(spec.name)}`];
        if (spec.type === 'evpn') cmds.push(`delete /configure policy-options policy-statement ${q(`SVC${spec.service_id}-IMPORT`)}`, `delete /configure policy-options community ${q(`SVC${spec.service_id}-RT`)}`);
        else cmds.push(`delete /configure service sdp ${spec.service_id}`);
        out[node] = cmds;
    }
    return out;
}
function hostCmds(spec) {
    const v = spec.vlan;
    return spec.sites.filter(x => x.ip).map(x => {
        const s = SITES[x.node], ifn = `${s.hostIf}.${v}`;
        return { host: s.host, ifname: ifn, ip: x.ip, sh:
            `ip link show ${ifn} >/dev/null 2>&1 || ip link add link ${s.hostIf} name ${ifn} type vlan id ${v}; ip link set ${ifn} mtu 1500; ip addr flush dev ${ifn}; ip addr add ${x.ip} dev ${ifn}; ip link set ${ifn} up` };
    });
}
function lspPairs(spec) {
    if (spec.type !== 'evpn' || spec.transport !== 'pce') return [];
    const pairs = [];
    for (const a of spec.sites) for (const b of spec.sites) if (a.node !== b.node) {
        const key = `${a.node}>${b.node}`;
        pairs.push({ name: (spec.lsps && spec.lsps[key]) || `${spec.name}-${SITES[a.node].short}-${SITES[b.node].short}`.slice(0, 40), headend: a.node, endpoint: b.node });
    }
    return pairs;
}

// ── PCE (pce-bridge) e host ──────────────────────────────────────────────────────────────────────────
function bridge(method, p, body) {
    return new Promise((resolve) => {
        const data = body ? JSON.stringify(body) : null;
        const r = http.request(new URL(p, PCE_URL), { method, timeout: 10000, headers: data ? { 'Content-Type': 'application/json' } : {} }, (rs) => {
            let b = ''; rs.on('data', d => b += d); rs.on('end', () => { let j = null; try { j = JSON.parse(b); } catch {} resolve({ status: rs.statusCode, json: j }); });
        });
        r.on('timeout', () => r.destroy(new Error('timeout')));
        r.on('error', e => resolve({ status: 502, json: { error: e.message } }));
        if (data) r.write(data); r.end();
    });
}
function sh(cmd, args, timeoutMs = 60000) {
    return new Promise((resolve) => {
        const p = spawn(cmd, args); let out = '';
        p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
        const t = setTimeout(() => { try { p.kill(); } catch {} }, timeoutMs);
        p.on('close', code => { clearTimeout(t); resolve({ code, out }); });
        p.on('error', e => { clearTimeout(t); resolve({ code: -1, out: e.message }); });
    });
}
const pceUp = async () => { const r = await bridge('GET', '/api/pce/health'); return r.status === 200 && r.json && r.json.pola_up; };

// ── operazioni ───────────────────────────────────────────────────────────────────────────────────────
async function conflicts(spec) {
    // service-id, nome e VLAN non devono essere già usati da altro (né nel registro né sui router)
    const e = [];
    for (const s of listServices()) {
        if (s.name === spec.name) continue;
        if (s.service_id === spec.service_id) e.push(`service-id ${spec.service_id} già usato dal servizio ${s.name}`);
        if (s.vlan === spec.vlan && s.sites.some(x => spec.sites.some(y => y.node === x.node))) e.push(`VLAN ${spec.vlan} già usata dal servizio ${s.name}`);
    }
    return e;
}
async function preview(input, { dryRun = true } = {}) {
    const { spec, errors } = normalize(input);
    if (!spec.service_id) spec.service_id = (getService(spec.name) || {}).service_id || nextServiceId(listServices());
    if (errors.length) return { ok: false, errors };
    const e2 = await conflicts(spec);
    if (spec.transport === 'pce' && !(await pceUp())) e2.push('il PCE non risponde: avvia il lab con PCE oppure scegli il trasporto SR-ISIS');
    const running = {};
    for (const { node } of spec.sites) running[node] = await runningFlat(node);
    for (const { node } of spec.sites) {
        const R = running[node];
        const other = R.find(l => new RegExp(`^configure service (vpls|epipe|vprn|ies) "([^"]+)" service-id ${spec.service_id}$`).test(l));
        if (other && !other.includes(`"${spec.name}"`)) e2.push(`${node}: service-id ${spec.service_id} già usato da ${other.match(/"([^"]+)"/)[1]}`);
        const sap = R.find(l => l.includes(` sap ${SITES[node].port}:${spec.vlan}`) && !l.includes(`"${spec.name}"`));
        if (sap) e2.push(`${node}: la VLAN ${spec.vlan} è già usata (${sap.match(/"([^"]+)"/)[1]})`);
        if (spec.transport === 'pce' && !R.some(l => l.includes('lsp-template "pce-init-sr"'))) e2.push(`${node}: manca il template "pce-init-sr" (lab senza PCE)`);
    }
    if (e2.length) return { ok: false, errors: e2, spec };
    const p = plan(spec, running);
    const result = { ok: true, spec, routers: p, hosts: hostCmds(spec), lsps: lspPairs(spec), dryRun: {} };
    if (dryRun) for (const node of Object.keys(p)) {
        const cmds = p[node].flatMap(l => l.cmds);
        result.dryRun[node] = await candidate(node, cmds, false);
        if (!result.dryRun[node].ok) result.ok = false;
    }
    return result;
}

async function apply(input, log = () => {}) {
    const pv = await preview(input, { dryRun: false });
    if (!pv.ok) { (pv.errors || []).forEach(e => log('error', e)); return { ok: false, errors: pv.errors }; }
    const spec = pv.spec;
    spec.created_at = spec.created_at || new Date().toISOString();
    // 1. LSP del PCE (una per verso), prima del servizio: senza tunnel col tag il servizio non sale
    if (pv.lsps.length) {
        const have = await bridge('GET', '/api/pce/policies');
        const names = new Set((have.json || []).map(p => p.name));
        for (const l of pv.lsps) {
            if (names.has(l.name)) { log('ok', `LSP ${l.name} già presente`); continue; }
            const r = await bridge('POST', '/api/pce/policies', { name: l.name, headend: l.headend, endpoint: l.endpoint, metric: spec.metric });
            if (r.status >= 300) { log('error', `LSP ${l.name}: ${(r.json && r.json.error) || r.status}`); return { ok: false, errors: [`LSP ${l.name} non creata`] }; }
            log('ok', `LSP ${l.name} creata dal PCE (${l.headend} → ${l.endpoint}, metrica ${spec.metric})`);
        }
    }
    // 2. router: commit uno alla volta; se uno fallisce si tolgono i servizi già creati
    const done = [];
    for (const node of Object.keys(pv.routers)) {
        const cmds = pv.routers[node].flatMap(l => l.cmds);
        log('info', `${node}: applico ${cmds.length} comandi (${pv.routers[node].map(l => l.layer).join(', ')})`);
        const r = await candidate(node, cmds, true);
        if (!r.ok) {
            r.errors.forEach(e => log('error', `${node}: ${e}`));
            for (const d of done) { const rb = await candidate(d, deletePlan(spec)[d], true); log(rb.ok ? 'warn' : 'error', `${d}: rollback ${rb.ok ? 'eseguito' : 'fallito'}`); }
            return { ok: false, errors: r.errors };
        }
        done.push(node);
        log('ok', `${node}: commit eseguito (${r.diff.length ? r.diff.length + ' righe cambiate' : 'nessuna differenza'})`);
    }
    // 3. sotto-interfacce degli RTU
    for (const h of pv.hosts) {
        const r = await sh('docker', ['exec', h.host, 'sh', '-c', h.sh]);
        log(r.code === 0 ? 'ok' : 'error', `${h.host}: ${h.ifname} ${h.ip}${r.code === 0 ? '' : ' — ' + r.out.trim()}`);
    }
    saveService(spec);
    log('ok', `servizio ${spec.name} salvato nel registro (services/${spec.name}.json)`);
    // 4. verifica (con un reset della sola sessione EVPN se il BGP non rivaluta i next-hop)
    const v = await verify(spec, log, { kick: true });
    return { ok: true, spec, verify: v };
}

async function remove(name, log = () => {}) {
    const spec = getService(name);
    if (!spec) return { ok: false, errors: [`servizio ${name} non presente nel registro`] };
    const dp = deletePlan(spec);
    let ok = true;
    for (const node of Object.keys(dp)) {
        const r = await candidate(node, dp[node], true);
        log(r.ok ? 'ok' : 'error', `${node}: ${r.ok ? 'servizio rimosso' : r.errors.join('; ')}`);
        ok = ok && r.ok;
    }
    for (const h of hostCmds(spec)) {
        const r = await sh('docker', ['exec', h.host, 'sh', '-c', `ip link del ${h.ifname} 2>/dev/null; true`]);
        log(r.code === 0 ? 'ok' : 'warn', `${h.host}: ${h.ifname} rimossa`);
    }
    for (const l of lspPairs(spec)) {
        const r = await bridge('DELETE', '/api/pce/policies/' + encodeURIComponent(l.name));
        log(r.status < 300 ? 'ok' : 'warn', `LSP ${l.name}: ${r.status < 300 ? 'cancellata' : (r.json && r.json.error) || r.status}`);
    }
    if (ok) { removeService(name); log('ok', `servizio ${name} tolto dal registro`); }
    return { ok };
}

async function verify(spec, log = () => {}, { kick = false } = {}) {
    const res = { routers: {}, ping: null };
    const check = async () => {
        let allUp = true;
        for (const { node } of spec.sites) {
            const out = await sros(node, [`show service id ${spec.service_id} base`, ...(spec.type === 'evpn' ? [`show service id ${spec.service_id} evpn-mpls`] : [`show service id ${spec.service_id} sdp`])], 60000);
            const oper = /Oper State\s*:\s*(\w+)/.exec(out);
            const tunnels = [...out.matchAll(/^\s*(\d+\.\d+\.\d+\.\d+)\s+(sr-te|isis|sr-isis|sdp)[:\w-]*?:?(\d+)?\s/gm)].map(m => m[0].trim().split(/\s+/).slice(0, 2).join(' '));
            const sdpUp = /\bUp\s+Up\b/.test(out);
            const peers = spec.sites.length - 1;
            const up = oper && oper[1] === 'Up' && (spec.type === 'evpn' ? new Set(tunnels.map(t => t.split(' ')[0])).size >= peers : sdpUp);
            res.routers[node] = { oper: oper ? oper[1] : '?', tunnels: [...new Set(tunnels)], up };
            allUp = allUp && up;
        }
        return allUp;
    };
    let up = await check();
    if (!up && kick && spec.type === 'evpn') {
        log('warn', 'destinazioni EVPN non ancora risolte: reset della sessione BGP EVPN tra i siti');
        const [a, b] = spec.sites;
        await sros(a.node, [`clear router bgp neighbor ${NODES[b.node].systemIp}`]);
        for (let i = 0; i < 12 && !up; i++) { await new Promise(r => setTimeout(r, 5000)); up = await check(); }
    }
    for (const [n, r] of Object.entries(res.routers)) log(r.up ? 'ok' : 'warn', `${n}: servizio ${r.oper}${r.tunnels.length ? ', tunnel ' + r.tunnels.join(', ') : ''}`);
    const h = hostCmds(spec);
    if (h.length >= 2) {
        const dst = h[1].ip.split('/')[0];
        for (let i = 0; i < (kick ? 15 : 1); i++) {
            const r = await sh('docker', ['exec', h[0].host, 'ping', '-c', '1', '-W', '2', '-I', h[0].ifname, dst], 10000);
            if (r.code === 0) { res.ping = true; break; }
            res.ping = false;
            if (kick) await new Promise(r => setTimeout(r, 4000));
        }
        log(res.ping ? 'ok' : 'warn', `ping ${h[0].host} → ${h[1].host} su VLAN ${spec.vlan}: ${res.ping ? 'riuscito' : 'non passa'}`);
    }
    res.up = Object.values(res.routers).every(r => r.up) && res.ping !== false;
    return res;
}

// ── HTTP (montato in ping-service.js) ────────────────────────────────────────────────────────────────
const jobs = new Map();
function startJob(kind, name, fn) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const job = { id, kind, name, state: 'running', log: [], started: new Date().toISOString() };
    const log = (level, msg) => job.log.push({ t: new Date().toISOString(), level, msg });
    jobs.set(id, job);
    fn(log).then(r => { job.state = r && r.ok ? 'ok' : 'error'; job.result = r; })
           .catch(e => { log('error', e.message); job.state = 'error'; });
    for (const [k, j] of jobs) if (Date.now() - new Date(j.started).getTime() > 3600e3) jobs.delete(k);
    return job;
}
function readBody(req) {
    return new Promise((resolve) => { let b = ''; req.on('data', d => { b += d; if (b.length > 65536) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve(null); } }); });
}
async function handle(req, res, u) {
    if (!u.pathname.startsWith('/api/services')) return false;
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const m = u.pathname.match(/^\/api\/services(?:\/(meta|preview|jobs|apply-all|[A-Za-z0-9_-]+))?(?:\/(verify|jobs|[a-z0-9]+))?$/);
    if (!m) { send(404, { error: 'non trovato' }); return true; }
    const [, a, b] = m;
    try {
        if (!a && req.method === 'GET') { send(200, { services: listServices() }); return true; }
        if (a === 'meta' && req.method === 'GET') {
            const svcs = listServices();
            send(200, { sites: Object.entries(SITES).map(([node, s]) => ({ node, host: s.host, port: s.port, hostIf: s.hostIf, systemIp: NODES[node].systemIp })),
                pce: await pceUp(), next_service_id: nextServiceId(svcs), used_vlans: svcs.map(s => s.vlan), protected: [...PROTECTED_SERVICES] });
            return true;
        }
        if (a === 'preview' && req.method === 'POST') { const body = await readBody(req); if (!body) return send(400, { error: 'JSON non valido' }), true; send(200, await preview(body)); return true; }
        if (a === 'jobs' && b && req.method === 'GET') { const j = jobs.get(b); j ? send(200, j) : send(404, { error: 'job sconosciuto' }); return true; }
        if (a === 'apply-all' && req.method === 'POST') {
            const job = startJob('apply-all', '*', async (log) => { let ok = true; for (const s of listServices()) { log('info', `── ${s.name}`); const r = await apply(s, log); ok = ok && r.ok; } return { ok }; });
            send(202, { job: job.id }); return true;
        }
        if (!a && req.method === 'POST') {
            const body = await readBody(req); if (!body) { send(400, { error: 'JSON non valido' }); return true; }
            const job = startJob('apply', body.name, (log) => apply(body, log)); send(202, { job: job.id }); return true;
        }
        if (a && b === 'verify' && req.method === 'POST') {
            const spec = getService(a); if (!spec) { send(404, { error: 'servizio sconosciuto' }); return true; }
            const job = startJob('verify', a, async (log) => { const v = await verify(spec, log); return { ok: v.up, verify: v }; }); send(202, { job: job.id }); return true;
        }
        if (a && !b && req.method === 'DELETE') {
            if (!getService(a)) { send(404, { error: 'servizio sconosciuto' }); return true; }
            const job = startJob('delete', a, (log) => remove(a, log)); send(202, { job: job.id }); return true;
        }
        send(405, { error: 'metodo non consentito' });
    } catch (e) { send(500, { error: e.message }); }
    return true;
}

module.exports = { sros, handle, listServices, getService, preview, apply, remove, verify, plan, normalize };

// ── riga di comando ──────────────────────────────────────────────────────────────────────────────────
if (require.main === module) {
    const [cmd, arg] = process.argv.slice(2);
    const log = (level, msg) => console.log(`  ${{ ok: '✓', error: '✗', warn: '!', info: '·' }[level] || '·'} ${msg}`);
    (async () => {
        if (cmd === 'list') { for (const s of listServices()) console.log(`${s.name}  ${s.type}  VLAN ${s.vlan}  id ${s.service_id}  ${s.transport}  ${s.sites.map(x => x.node).join(' + ')}`); return; }
        if (cmd === 'check') { for (const s of listServices()) { const p = await preview(s); console.log(`${s.name}: ${p.ok ? '' : 'ERRORI ' + (p.errors || []).join('; ')}`); for (const [n, d] of Object.entries(p.dryRun || {})) console.log(`  ${n}: ${d.ok ? (d.diff.length ? d.diff.length + ' righe da cambiare' : 'allineato') : d.errors.join('; ')}`); } return; }
        if (cmd === 'apply-all') { let ok = true; for (const s of listServices()) { console.log(`── ${s.name}`); const r = await apply(s, log); ok = ok && r.ok; } process.exit(ok ? 0 : 1); }
        if (cmd === 'apply' && arg) { const s = getService(arg); if (!s) { console.error('servizio sconosciuto'); process.exit(2); } const r = await apply(s, log); process.exit(r.ok ? 0 : 1); }
        if (cmd === 'delete' && arg) { const r = await remove(arg, log); process.exit(r.ok ? 0 : 1); }
        if (cmd === 'verify' && arg) { const s = getService(arg); const v = await verify(s, log); process.exit(v.up ? 0 : 1); }
        console.log('uso: node services.js list | check | apply-all | apply <nome> | delete <nome> | verify <nome>');
    })();
}

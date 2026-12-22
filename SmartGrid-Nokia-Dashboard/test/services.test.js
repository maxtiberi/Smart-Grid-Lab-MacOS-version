'use strict';
// Test del motore dei servizi L2 (services.js): validazione e generazione della configurazione.
// Non tocca router né RTU: plan() riceve la configurazione «in esecuzione» come argomento.
//   node --test SmartGrid-Nokia-Dashboard/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');

process.env.SERVICES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-test-'));   // registro vuoto e temporaneo
const { normalize, plan } = require('../services');
const topo = require('../config.json').topology;
const SITES = Object.keys(topo.sites).filter(k => !k.startsWith('_'));

const base = (o = {}) => ({ name: 'TEST-SVC', type: 'evpn', vlan: 210, service_id: 410, transport: 'pce',
    sites: [{ node: SITES[0], ip: '172.16.210.1/24' }, { node: SITES[1], ip: '172.16.210.2/24' }], ...o });
const allCmds = p => Object.values(p).flatMap(layers => layers.flatMap(l => l.cmds));

test('i siti ammessi vengono da config.json «topology.sites»', () => {
    assert.ok(SITES.length >= 2);
    assert.deepEqual(normalize(base()).errors, []);
    const r = normalize(base({ sites: [{ node: SITES[0] }, { node: 'dc1' }] }));
    assert.ok(r.errors.some(e => /sito dc1 non consentito/.test(e)));
});

test('normalize rifiuta nome, VLAN, siti e combinazioni non valide', () => {
    const errs = o => normalize(base(o)).errors;
    assert.ok(errs({ name: 'a b' }).length);
    assert.ok(errs({ name: 'TELEPROTECTION' }).some(e => /protetto/.test(e)));
    for (const vlan of [0, 1, 4095, 5000, 'x']) assert.ok(errs({ vlan }).length, `VLAN ${vlan}`);
    assert.ok(errs({ sites: [{ node: SITES[0] }] }).some(e => /almeno due siti/.test(e)));
    assert.ok(errs({ sites: [{ node: SITES[0] }, { node: SITES[0] }] }).some(e => /ripetuti/.test(e)));
    assert.ok(errs({ type: 'vpls', transport: 'pce' }).some(e => /per il PCE scegli EVPN/.test(e)));
    assert.ok(errs({ sites: [{ node: SITES[0], ip: '1.2.3/24' }, { node: SITES[1] }] }).some(e => /non valido/.test(e)));
});

test('plan EVPN su PCE: porta dot1q, BGP, tag PCE, servizio con vsi-import e filtro sr-te', () => {
    const { spec } = normalize(base());
    const p = plan(spec, {});
    assert.deepEqual(Object.keys(p).sort(), SITES.slice(0, 2).sort());
    for (const layers of Object.values(p)) assert.deepEqual(layers.map(l => l.layer), ['porta', 'bgp', 'pce', 'servizio']);
    const c = allCmds(p);
    assert.ok(c.some(x => /admin-tag "PCE"$/.test(x)));
    assert.ok(c.some(x => /label-stack-size 3$/.test(x)));
    assert.ok(c.some(x => /vsi-import \["SVC410-IMPORT"\]$/.test(x)));
    assert.ok(c.some(x => /resolution-filter sr-te true$/.test(x)));
    assert.ok(c.some(x => /enforce-strict-tunnel-tagging true$/.test(x)));
    assert.ok(c.every(x => !/resolution-filter sr-isis/.test(x)));
    // nomi di policy e community entro i 32 caratteri di SR OS
    for (const x of c) for (const m of x.matchAll(/(?:community|policy-statement) "([^"]+)"/g)) assert.ok(m[1].length <= 32, m[1]);
});

test('plan non ripete i prerequisiti già presenti sul router', () => {
    const { spec } = normalize(base());
    const port = topo.sites[SITES[0]].port;
    const p = plan(spec, { [SITES[0]]: [`configure port ${port} ethernet encap-type dot1q`, 'configure router "Base" autonomous-system 65000', 'configure router "Base" bgp admin-state enable'] });
    const layers = p[SITES[0]];
    assert.ok(!layers.some(l => l.layer === 'porta'));
    const bgp = layers.find(l => l.layer === 'bgp').cmds;
    assert.ok(!bgp.some(x => /autonomous-system/.test(x)) && !bgp.some(x => /bgp admin-state enable$/.test(x)));
    assert.ok(p[SITES[1]].some(l => l.layer === 'porta'));   // l'altro sito no
});

test('plan EVPN su SR-ISIS e VPLS classico', () => {
    const isis = allCmds(plan(normalize(base({ transport: 'sr-isis' })).spec, {}));
    assert.ok(isis.some(x => /resolution-filter sr-isis true$/.test(x)));
    assert.ok(!isis.some(x => /admin-tag/.test(x)));
    const vpls = plan(normalize(base({ type: 'vpls', transport: 'sr-isis' })).spec, {});
    const [a, b] = Object.values(vpls).map(l => l.find(x => x.layer === 'servizio').cmds);
    const lbl = (cmds, dir) => cmds.find(x => x.includes(`${dir} vc-label`)).split(' ').pop();
    assert.equal(lbl(a, 'ingress'), lbl(b, 'egress'));   // etichette statiche incrociate tra i due siti
    assert.equal(lbl(a, 'egress'), lbl(b, 'ingress'));
});

// Vulnerabilità nota (report di revisione, priorità 1): rd, rt ed evi arrivano dalla richiesta senza controllo e
// finiscono nei comandi MD-CLI. Quando la validazione sarà aggiunta, togliere «todo» da questi test.
test('normalize rifiuta rd/rt/evi con caratteri di controllo o virgolette', { todo: 'validazione di rd, rt, evi non ancora implementata' }, () => {
    for (const bad of [{ rd: '1:1"\n/configure system name "x' }, { rt: 'target:1:1\nlogout' }, { evi: '1; delete' }])
        assert.ok(normalize(base(bad)).errors.length, JSON.stringify(bad));
});

'use strict';
// Test dell'allowlist del terminale (lib/cli.js): nessun router coinvolto.
const test = require('node:test');
const assert = require('node:assert/strict');
const { check, extract } = require('../lib/cli');

test('ammessi: show, ping, traceroute e i filtri match/count/no-more', () => {
    for (const c of ['show router isis 1 adjacency', 'show service service-using', 'show router mpls sr-te-lsp | match LSP',
        'traceroute 100.10.0.3', 'show port 1/1/c3/1 | count', 'ping 100.10.0.3 count 5'])
        assert.equal(check(c).error, undefined, c);
    assert.equal(check('ping 100.10.0.3').cmd, 'ping 100.10.0.3 count 3');
    assert.equal(check('  show   router  interface ').cmd, 'show router interface');
});

test('rifiutati: configurazione, admin, file, clear, tools e verbi non in lettura', () => {
    for (const c of ['configure router', 'edit-config private', 'admin save', 'admin show configuration', 'file delete cf3:x',
        'clear router isis 1 adjacency', 'tools perform router isis', 'logout', 'quit-config', 'environment more true', '/configure port 1/1/c1/1 admin-state disable', ''])
        assert.ok(check(c).error, c);
});

test('rifiutati: concatenazioni, redirezioni e caratteri di controllo', () => {
    for (const c of ['show version\nconfigure', 'show version\rcommit', 'show version; configure', 'show version > cf3:out.txt',
        'show version | file', 'show version | tee x', 'show `x`', 'show $(x)', 'show version & x', '!!', 'show version #x', 'show x'.padEnd(300, 'x')])
        assert.ok(check(c).error, JSON.stringify(c));
});

test('ping: count limitato, niente rapid/interval', () => {
    assert.ok(check('ping 100.10.0.1 count 100').error);
    assert.ok(check('ping 100.10.0.1 rapid').error);
    assert.ok(check('ping 100.10.0.1 interval 0.01').error);
});

test('extract isola la risposta al comando', () => {
    const out = 'banner\n[/]\nA:admin@R1# environment more false\n\n[/]\nA:admin@R1# show version\nTiMOS-B-25.10\nNokia\n\n[/]\nA:admin@R1# logout\n';
    assert.equal(extract(out, 'show version'), 'TiMOS-B-25.10\nNokia');
    assert.equal(extract('A:a@R# ping x\nok1\n.\b \bok2\n\n[/]\nA:a@R# logout', 'ping x'), 'ok1\nok2');
});

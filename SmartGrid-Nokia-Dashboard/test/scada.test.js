'use strict';
// Test della lettura del log dello SCADA (lib/scada.js): nessun container coinvolto.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseOutput } = require('../lib/scada');

const HEAD = '[10:00:00] SCADA connecting via eth2 -> 192.168.200.20:2404\n[10:00:00] SCADA TCP up on eth2; sending STARTDT\n[10:00:00] SCADA STARTDT_CON received — session up\n';
const MEAS = '[10:30:00] SCADA <- RTU I send=1800 ioa=4001 val=132.043 q=0x00\n';
const out = (tail, now) => `${HEAD}---SPLIT---\n${tail}---NOW---${now}\n`;

test('sessione attiva sull\'interfaccia primaria', () => {
    const s = parseOutput(out(MEAS, '10:30:01'));
    assert.deepEqual([s.sessionUp, s.activeIface, s.lastVal, s.lastIoa, s.ageSec, s.stale], [true, 'eth2', 132.043, 4001, 1, false]);
});
test('una caduta dopo l\'ultima misura conta come sessione giù', () => {
    assert.equal(parseOutput(out(MEAS + '[10:30:05] SCADA session on eth2 failed: reset\n', '10:30:06')).sessionUp, false);
});
test('passaggio al backup', () => {
    const s = parseOutput(out('[10:30:05] SCADA primary eth2 failed — failing over to backup eth1\n[10:30:06] SCADA connecting via eth1 -> 192.168.200.20:2404\n[10:30:06] SCADA STARTDT_CON received — session up\n', '10:30:07'));
    assert.deepEqual([s.sessionUp, s.activeIface, s.failedOver], [true, 'eth1', true]);
});
test('log fermo: la sessione non è più attiva, anche a cavallo della mezzanotte', () => {
    assert.equal(parseOutput(out(MEAS, '10:35:00')).stale, true);
    assert.equal(parseOutput(out(MEAS, '10:35:00')).sessionUp, false);
    assert.equal(parseOutput(out(MEAS.replace('10:30:00', '23:59:58'), '00:00:01')).ageSec, 3);
});

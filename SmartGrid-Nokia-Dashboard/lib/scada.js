'use strict';
// lib/scada.js — stato della sessione IEC 60870-5-104 tra SCADA e RTU, ricavato dal log di scada_server.py
// (/tmp/scada.log nel container SCADA). parseLog è una funzione pura: test in test/scada.test.js.

const STALE_S = 15;     // l'RTU manda una misura al secondo: oltre questo tempo il log è fermo

const secs = hms => hms.split(':').reduce((t, v) => t * 60 + Number(v), 0);

// headLines: inizio del log (interfaccia iniziale); tailLines: attività recente; now: ora del container «HH:MM:SS»
function parseLog(headLines, tailLines, now) {
    const all = [...headLines, ...tailLines];
    let activeIface = null, sessionUp = false, failedOver = false;
    let lastVal = null, lastTs = null, lastIoa = null, lastSendSeq = null;
    for (const line of all) {
        let m = line.match(/connecting via (\w+)/);
        if (m) { activeIface = m[1]; sessionUp = false; }
        m = line.match(/TCP up on (\w+);/);
        if (m) activeIface = m[1];
        if (line.includes('STARTDT_CON received')) sessionUp = true;
        if ((line.includes('session on') && line.includes('failed')) || line.includes('session lost') || line.includes('session ended')) sessionUp = false;
        if (line.includes('failing over') || line.includes('failed over to backup')) failedOver = true;
        // misura: «<- RTU I send=N ioa=4001 val=132.043 q=0x00». Se arriva, la sessione è attiva
        // (STARTDT_CON può essere fuori dalla finestra letta); una caduta successiva la smentisce.
        m = line.match(/ioa=(\d+)\s+val=(-?[\d.]+)/);
        if (m) {
            sessionUp = true;
            lastIoa = parseInt(m[1], 10);
            lastVal = parseFloat(m[2]);
            const ts = line.match(/^\[(\d+:\d+:\d+)\]/); if (ts) lastTs = ts[1];
            const seq = line.match(/send=(\d+)/); if (seq) lastSendSeq = parseInt(seq[1], 10);
        }
    }
    if (!activeIface) activeIface = failedOver ? 'eth1' : 'eth2';       // nel log solo misure: interfaccia primaria
    // età dell'ultima riga: un processo fermo lascia nel log una sessione che sembra attiva
    const lastLine = [...all].reverse().find(l => /^\[\d+:\d+:\d+\]/.test(l));
    let ageSec = null;
    if (now && lastLine) ageSec = (secs(now) - secs(lastLine.match(/^\[(\d+:\d+:\d+)\]/)[1]) + 86400) % 86400;
    const stale = ageSec != null && ageSec > STALE_S;
    if (stale) sessionUp = false;
    return { ok: true, running: all.length > 0, activeIface, sessionUp, failedOver, lastVal, lastTs, lastIoa, lastSendSeq, ageSec, stale, lastLines: tailLines.slice(-12) };
}

// comando eseguito nel container e lettura del suo output
const LOG_CMD = 'head -20 /tmp/scada.log && echo "---SPLIT---" && tail -30 /tmp/scada.log && echo "---NOW---$(date +%H:%M:%S)"';
function parseOutput(out) {
    const lines = s => s.split('\n').filter(l => l.trim());
    const [body, now] = out.split('---NOW---');
    const [head, tail] = body.includes('---SPLIT---') ? body.split('---SPLIT---') : ['', body];
    return parseLog(lines(head), lines(tail), now ? now.trim() : null);
}

module.exports = { parseLog, parseOutput, LOG_CMD, STALE_S };

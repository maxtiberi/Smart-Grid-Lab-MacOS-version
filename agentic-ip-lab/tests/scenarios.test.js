'use strict';
const assert = require('assert'), fs = require('fs'), path = require('path');
const { Lab } = require('../lib/lab');
const cfg = require('../config.json');
const LT = require('../lib/labtopology'), { diff } = require('../lib/labdiff');
const results = [];
const sc = (id) => cfg.scenarios.find((x) => x.id === id);   // gli scenari sono quelli di config.json, gli stessi dell'interfaccia
async function drain(lab, max = 200) { // fa girare tick + passi agente finché l'agente è a riposo o in attesa
  for (let i = 0; i < max; i++) {
    lab.tick();
    let guard = 0; while (await lab.agent.advance() && guard++ < 30);
    const a = lab.agent.active; if (!a && i > 3 && !lab.sim.cur.violations.length && lab.agent.incidents.length) { if (lab.agent.incidents.every((x) => x.status !== 'running')) return i; }
    if (a && a.status === 'awaiting_approval') return i;
  }
  return max;
}
async function run(lab, n) { for (let i = 0; i < n; i++) { lab.tick(); let g = 0; while (await lab.agent.advance() && g++ < 30); } }
async function t(name, fn) { try { await fn(); results.push([name, 'OK']); } catch (e) { results.push([name, 'FAIL: ' + e.message]); process.exitCode = 1; } }
const svcOf = (lab, id) => lab.sim.view().services.find((s) => s.id === id);
// Topologia di riferimento: network.yaml del lab in funzione se presente, altrimenti lo snapshot in tests/fixtures.
const liveFile = process.env.LAB_TOPOLOGY || LT.resolveFile(cfg.lab.topologyFile);
const live = fs.existsSync(liveFile) ? LT.load(liveFile) : null;
const reference = live || JSON.parse(fs.readFileSync(LT.fixture, 'utf8'));

(async () => {
  // ---- coerenza con il lab Smart-Grid ------------------------------------------------------------
  await t(`topologia: config.json allineata al lab (${live ? 'network.yaml in funzione' : 'snapshot in tests/fixtures'})`, async () => {
    const d = diff(cfg, reference); assert.deepStrictEqual(d, [], d.join('\n'));
  });
  await t('topologia: lo snapshot in tests/fixtures è aggiornato rispetto al lab (se il lab è presente)', async () => {
    if (!live) return; assert.deepStrictEqual(JSON.parse(fs.readFileSync(LT.fixture, 'utf8')), live, 'rigenera con: node bin/check-lab.js --snapshot');
  });
  await t('topologia: il controllo di coerenza rileva link, porte e IP di management sbagliati', async () => {
    const bad = JSON.parse(JSON.stringify(cfg));
    bad.links = bad.links.filter((l) => l.id !== 'L7'); bad.links.find((l) => l.id === 'L3').portA = '1/1/c9/1'; bad.nodes[0].mgmt = '10.9.9.9';
    const d = diff(bad, reference).join('\n'); assert(/L7|SR1-ACC1:1\/1\/c3\/1/.test(d) && /ACCESS1-1:1\/1\/c9\/1/.test(d) && /10\.9\.9\.9/.test(d), d);
  });
  await t('topologia: 7 router in anello doppio (ogni router ha almeno 2 link), host RTU1/RTU2/SCADA agganciati come nel lab', async () => {
    assert.strictEqual(cfg.nodes.length, 7); assert.strictEqual(cfg.links.length, 8);
    for (const n of cfg.nodes) assert(cfg.links.filter((l) => l.a === n.id || l.b === n.id).length >= 2, `${n.id} con un solo link`);
    assert.deepStrictEqual(cfg.hosts.map((h) => h.id).sort(), ['RTU1', 'RTU2', 'SCADA']);
    const dual = cfg.hosts.find((h) => h.id === 'SCADA').attach.map((a) => a.node).sort(); assert.deepStrictEqual(dual, ['dc1', 'dc2'], 'SCADA dual-homed');
  });
  await t('scenari: ogni scenario di config.json punta a elementi esistenti', async () => {
    const ids = { link: cfg.links.map((l) => l.id), node: cfg.nodes.map((n) => n.id), svc: cfg.services.map((s) => s.id) };
    for (const s of cfg.scenarios) assert(ids[s.kind].includes(s.target), `${s.id}: ${s.target} non esiste`);
    assert(Object.values(cfg.defaults).every((d) => [...ids.link, ...ids.svc].includes(d)));
  });

  // ---- baseline e servizi del lab ---------------------------------------------------------------
  await t('baseline: nessuna violazione, tutti protetti; teleprotezione sull\'anello d\'accesso, SCADA verso dc2', async () => {
    const lab = new Lab(cfg); assert.strictEqual(lab.sim.cur.violations.length, 0);
    assert(lab.sim.view().services.every((s) => s.protected && s.up));
    assert.deepStrictEqual(svcOf(lab, 'S-TP').path, ['ACCESS1-1', 'ACCESS1-2', 'ACCESS1-3']);
    const sp = svcOf(lab, 'S-SCADA').path; assert.strictEqual(sp[0], 'ACCESS1-1'); assert.strictEqual(sp[sp.length - 1], 'dc2', 'SCADA usa dc2 (interfaccia primaria)');
  });
  await t('SCADA dual-homed: se dc2 cade il servizio fa failover su dc1; se cade dc1 non cambia nulla', async () => {
    let lab = new Lab(cfg); lab.inject('node_down', 'dc2'); const s = svcOf(lab, 'S-SCADA');
    assert(s.up); assert.strictEqual(s.path[s.path.length - 1], 'dc1'); assert(s.disruptionMs >= cfg.frrMs);
    lab = new Lab(cfg); const before = svcOf(lab, 'S-SCADA').links.join(); lab.inject('node_down', 'dc1');
    assert.strictEqual(svcOf(lab, 'S-SCADA').links.join(), before); assert.strictEqual(svcOf(lab, 'S-SCADA').disruptionMs, 0);
  });
  await t('ontologia: host RTU1/RTU2/SCADA e servizi che terminano; impatto di un host', async () => {
    const lab = new Lab(cfg); const e = lab.callTool('query_ontology', { id: 'RTU1' });
    assert.strictEqual(e.type, 'Host'); assert(e.rel.some((r) => r.rel === 'terminates' && r.to === 'S-TP') && e.rel.some((r) => r.rel === 'terminates' && r.to === 'S-SCADA'));
    assert(e.rel.some((r) => r.rel === 'attached_to' && r.to === 'ACCESS1-1'));
    const imp = lab.callTool('analyze_impact', { elements: ['RTU2'] }); assert.deepStrictEqual(imp.services.map((s) => s.id), ['S-TP']);
  });

  // ---- scenari -------------------------------------------------------------------------------------
  await t('ogni scenario di config.json: l\'agente apre 1 incidente e lo chiude (esito atteso)', async () => {
    const expected = { degrade: 'resolved', latency: 'resolved', jitter: 'resolved', cut: 'escalated', bad_change: 'resolved', burst: 'resolved', node: 'escalated' };
    for (const s of cfg.scenarios) {
      const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject(s.type, s.target); await drain(lab, 80);
      assert.strictEqual(lab.agent.incidents.length, 1, `${s.id}: incidenti=${lab.agent.incidents.length}`);
      assert.strictEqual(lab.agent.incidents[0].status, expected[s.id], `${s.id}: ${lab.agent.incidents[0].status}`);
    }
  });
  await t('taglio fibra L4: TI-LFA protegge la commutazione (0 servizi fuori), l\'agente escala; resta S-TP senza protezione', async () => {
    const lab = new Lab(cfg); const s = sc('cut'); lab.inject(s.type, s.target); await drain(lab);
    const inc = lab.agent.incidents[0]; assert(inc, 'incidente'); assert.strictEqual(inc.kind, 'link_down'); assert.strictEqual(inc.status, 'escalated');
    assert(lab.sim.s.alarms.filter((a) => a.state === 'active').length >= 4); assert.strictEqual(lab.agent.incidents.length, 1);
    assert(lab.sim.view().services.every((x) => x.up)); assert.strictEqual(svcOf(lab, 'S-TP').disruptionMs, cfg.frrMs);
    assert.deepStrictEqual(svcOf(lab, 'S-TP').links, ['L5', 'L7', 'L6'], 'S-TP sul percorso di backup via SR1-ACC1/SR1-ACC2');
    assert(inc.steps.some((x) => x.title === 'Impatto sui servizi' && x.detail.includes('S-TP')), 'impatto su S-TP (usava L4 nel percorso normale)');
    const v = inc.steps.find((x) => x.title === 'Verifica'); assert(v.detail.includes('S-TP:UNPROTECTED'), v.detail);
    assert(inc.steps.some((x) => x.detail.includes('DEGRADATI')));
  });
  await t('degrado silenzioso L3: agente drena PRIMA del guasto (modalità auto) senza interruzione', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('link_degrade', 'L3');
    await drain(lab, 80); const inc = lab.agent.incidents[0];
    assert(inc && inc.kind === 'degradation', 'degradation'); assert.strictEqual(inc.status, 'resolved');
    assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary', 'l\'LSP segue il ritardo, non la metrica: si attiva il percorso standby');
    assert.deepStrictEqual(svcOf(lab, 'S-TP').links, ['L5', 'L7', 'L6'], 'S-TP già spostata sul backup prima della rottura');
    for (let i = 0; i < 60; i++) lab.tick();
    assert(lab.sim.s.linkDown.L3, 'il link alla fine cade');
    assert.strictEqual(svcOf(lab, 'S-TP').disruptionMs, 0, 'zero interruzione teleprotezione');
    assert(lab.agent.incidents.length === 1, 'nessun secondo incidente');
  });
  await t('degrado senza agente: interruzione TI-LFA ~35 ms alla caduta di L3', async () => {
    const lab = new Lab(cfg); lab.agent.enabled = false; lab.inject('link_degrade', 'L3'); for (let i = 0; i < 70; i++) lab.tick();
    assert(svcOf(lab, 'S-TP').disruptionMs >= cfg.frrMs, `disr=${svcOf(lab, 'S-TP').disruptionMs}`);
  });
  await t('degrado in modalità propose: attende approvazione, poi applica', async () => {
    const lab = new Lab(cfg); lab.inject('link_degrade', 'L3'); await drain(lab, 60);
    assert.strictEqual(lab.agent.active.status, 'awaiting_approval'); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'primary');
    assert(lab.agent.approve('test')); await drain(lab, 40); assert.strictEqual(lab.agent.incidents[0].status, 'resolved'); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary');
  });
  await t('rifiuto operatore: nessun change, escalation', async () => {
    const lab = new Lab(cfg); lab.inject('link_degrade', 'L3'); await drain(lab, 60); lab.agent.reject('test');
    assert.strictEqual(lab.agent.incidents[0].status, 'escalated'); assert(!lab.sim.s.metricOv.L3);
  });
  await t('modalità osserva: nessun change, escalation con proposta', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('observe'); lab.inject('link_degrade', 'L3'); await drain(lab, 60);
    assert.strictEqual(lab.agent.incidents[0].status, 'escalated'); assert.strictEqual(lab.sim.s.changes.length, 0);
  });
  await t('change errato: spegnere L6 (backup di ACCESS1-3) toglie la protezione a S-TP senza allarmi di servizio; rollback', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('bad_change', 'L6');
    assert(lab.sim.cur.violations.some((v) => v.svc === 'S-TP' && v.type === 'UNPROTECTED')); assert(lab.sim.view().services.every((s) => s.up), 'nessun servizio fuori');
    await drain(lab, 60); const inc = lab.agent.incidents[0]; assert.strictEqual(inc.kind, 'bad_change'); assert.strictEqual(inc.status, 'resolved');
    assert.strictEqual(lab.sim.cur.violations.length, 0); assert(!lab.sim.s.linkDown.L6);
    const imp = inc.steps.find((x) => x.title === 'Impatto sui servizi').detail; assert(imp.includes('S-TP') && imp.includes('percorso di backup'), imp);
  });
  await t('picco SCADA: rate-limit su traffico non critico (S-SCADA), mai sulla teleprotezione', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); const s = sc('burst'); lab.inject(s.type, s.target); assert(lab.sim.cur.maxUtil > 0.9);
    await drain(lab, 60); const inc = lab.agent.incidents[0]; assert.strictEqual(inc.kind, 'congestion'); assert.strictEqual(inc.status, 'resolved');
    assert(lab.sim.s.rateLimit['S-SCADA'] > 0 && lab.sim.cur.maxUtil <= 0.81); assert(!lab.sim.s.rateLimit['S-TP']);
  });
  await t('picco SCADA durante un taglio: S-TP condivide L5 con S-SCADA; si limita SCADA e la verifica non incolpa il change della protezione già persa', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('link_down', 'L3'); await run(lab, 4);
    assert(svcOf(lab, 'S-TP').links.includes('L5') && svcOf(lab, 'S-SCADA').links.includes('L5'), 'servizi sullo stesso link d\'accesso');
    lab.inject('congestion', 'S-SCADA'); await run(lab, 40);
    const cong = lab.agent.incidents.find((i) => i.kind === 'congestion'); assert(cong, 'incidente di congestione'); assert.strictEqual(cong.status, 'resolved');
    assert(lab.sim.s.rateLimit['S-SCADA'] > 0 && !lab.sim.s.rateLimit['S-TP']); assert(lab.sim.cur.maxUtil <= 0.81);
    const v = cong.steps.find((x) => x.title === 'Verifica'); assert(v && v.detail.includes('preesistenti') && v.detail.includes('S-TP:UNPROTECTED'), v && v.detail);
    assert(!cong.steps.some((x) => x.title === 'Verifica FALLITA'));
  });
  await t('verifica fallita: un change che introduce una nuova violazione viene annullato', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('link_degrade', 'L3');
    for (let i = 0; i < 60 && lab.sim.s.sdp['S-TP'].path !== 'secondary'; i++) { lab.tick(); let g = 0; while (await lab.agent.advance() && g++ < 30); }
    assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary', 'drenaggio applicato');
    lab.inject('link_down', 'L6');   // durante la verifica un altro guasto toglie la protezione a S-TP: violazione nuova
    await run(lab, 12); const inc = lab.agent.incidents[0];
    const f = inc.steps.find((x) => x.title === 'Verifica FALLITA'); assert(f && f.detail.includes('S-TP:UNPROTECTED'), inc.steps.map((x) => x.title + ': ' + x.detail).join('\n'));
    assert(inc.steps.some((x) => x.title === 'Rollback')); assert.strictEqual(inc.status, 'escalated');
  });
  await t('nodo spento SR1-ACC1: impatto da percorso normale e da backup, protezione persa, allarmi sulle adiacenze, escalation', async () => {
    const lab = new Lab(cfg); const s = sc('node'); lab.inject(s.type, s.target); await drain(lab); const inc = lab.agent.incidents[0];
    assert.strictEqual(inc.kind, 'node_down'); assert.strictEqual(inc.status, 'escalated'); assert.strictEqual(lab.agent.incidents.length, 1);
    const imp = inc.steps.find((x) => x.title === 'Impatto sui servizi').detail; assert(imp.includes('S-SCADA') && imp.includes('S-TP') && imp.includes('percorso di backup'), imp);
    assert(!inc.steps.some((x) => /nessun servizio trasportato|impatto nullo/i.test(x.detail)));
    const cor = inc.steps.find((x) => x.title === 'Correlazione').detail; assert(/^\d+ allarmi/.test(cor) && +cor.match(/^(\d+)/)[1] > 5, cor);
    assert(inc.steps.find((x) => x.title === 'Verifica').detail.includes('S-TP:UNPROTECTED')); assert(inc.steps.some((x) => x.detail.includes('DEGRADATI')));
  });

  // ---- guardrail, MCP, determinismo -----------------------------------------------------------------
  await t('guardrail: azione sul servizio critico (teleprotezione) bloccata', async () => {
    const lab = new Lab(cfg); const r = lab.callTool('apply_change', { action: { type: 'apply_rate_limit', service: 'S-TP', mbps: 1 }, approved: true });
    assert.strictEqual(r.status, 'blocked_by_guardrails');
  });
  await t('guardrail: azione non in allow-list bloccata', async () => {
    const lab = new Lab(cfg); const r = lab.callTool('apply_change', { action: { type: 'admin_down_link', link: 'L1' }, approved: true });
    assert.strictEqual(r.status, 'blocked_by_guardrails');
  });
  await t('MCP JSON-RPC: tools/list e tools/call', async () => {
    const lab = new Lab(cfg); const l = lab.mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }); assert(l.result.tools.length >= 10);
    const c = lab.mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_alarms', arguments: {} } }); assert(c.result.content[0].text);
  });
  await t('determinismo: due esecuzioni identiche', async () => {
    const run2 = async () => { const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('link_degrade', 'L3'); await drain(lab, 60); return JSON.stringify(lab.agent.incidents[0].steps.map((s) => [s.title, s.detail])); };
    assert.strictEqual(await run2(), await run2());
  });
  // ---- driver reale: l'esecutore è finto, si verificano i comandi che andrebbero sul lab ---------------------------------
  const os = require('os');
  const mkDrv = (o = {}) => {
    const calls = [], sf = path.join(os.tmpdir(), `lab-state-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    const run = async (cmd, args, input) => { calls.push([cmd, ...args]); if (input !== undefined) (o.inputs || []).push({ cmd, args, input }); const j = args.join(' ');
      if (cmd === 'sshpass' && o.sshOut) return { ok: true, out: o.sshOut, err: '' };
      if (cmd.endsWith('gnmic') && j.includes('oper-name') && o.unreachable && o.unreachable.some((h) => j.includes(h))) return { ok: false, out: '', err: 'timeout' };
      if (cmd.endsWith('gnmic') && j.includes('admin-state') && args.includes('get')) return { ok: true, out: `configure/port[port-id=x]/admin-state: ${o.prev || 'enable'}\n`, err: '' };
      if (o.stateOut && cmd.endsWith('gnmic') && args.includes('get') && j.includes('/state/') && !j.includes('oper-name')) return { ok: true, out: o.stateOut, err: '' };
      if (cmd === 'docker' && args[0] === 'inspect') return { ok: true, out: '4242\n', err: '' };
      if (o.failWhen && o.failWhen(cmd, args)) return { ok: false, out: '', err: o.failErr || 'SVCMGR #7720 (prova)' };
      return { ok: true, out: '', err: '' }; };
    const drv = require('../lib/drivers/clab').create(cfg, { execute: o.execute !== false, run, stateFile: sf, retryMs: o.retryMs, resignalWaitMs: o.resignalWaitMs !== undefined ? o.resignalWaitMs : 0, resignal: o.resignal, pollMs: 0, net: o.net });
    return { drv, calls, sf, lab: new Lab(cfg, { driver: drv }), txt: () => calls.map((c) => c.join(' ')).join('\n'), sets: () => calls.filter((c) => c.includes('set')).map((c) => c.join(' ')) };
  };
  const mgmt = (id) => cfg.nodes.find((n) => n.id === id).mgmt;
  await t('driver reale: link_down spegne le due porte via gNMI e clear le riaccende (stato del driver vuoto)', async () => {
    const { drv, lab, sets } = mkDrv(); await drv.init(); lab.inject('link_down', 'L4'); await drv.idle();
    const d = sets().filter((c) => c.includes('disable'));
    assert.strictEqual(d.length, 2, d.join('\n')); assert(d.some((c) => c.includes(`${mgmt('ACCESS1-2')}:57400`) && c.includes('port-id=1/1/c2/1')) && d.some((c) => c.includes(`${mgmt('ACCESS1-3')}:57400`) && c.includes('port-id=1/1/c1/1')));
    assert.strictEqual(drv.status().active.ports, 2);
    lab.clear('link_down', 'L4'); await drv.idle(); assert.strictEqual(sets().filter((c) => c.includes('enable')).length, 2); assert.strictEqual(drv.status().active.ports, 0);
  });
  await t('driver reale: node_down spegne tutte le porte del nodo, comprese le SAP verso RTU1 (e non il management)', async () => {
    const { drv, lab, sets } = mkDrv(); await drv.init(); lab.inject('node_down', 'ACCESS1-1'); await drv.idle();
    const d = sets().filter((c) => c.includes('disable')), ports = d.map((c) => c.match(/port-id=([\d/c]+)/)[1]).sort();
    assert.deepStrictEqual(ports, ['1/1/c1/1', '1/1/c2/1', '1/1/c3/1', '1/1/c4/1'], d.join('\n')); assert(d.every((c) => c.includes(`${mgmt('ACCESS1-1')}:57400`)));
  });
  await t('driver reale: link_degrade applica perdita netem crescente sui due router, al LOS la toglie e spegne le porte', async () => {
    const { drv, lab, calls } = mkDrv(); await drv.init(); lab.inject('link_degrade', 'L3'); await drv.idle();
    const loss = () => calls.filter((c) => c.includes('netem')).map((c) => +c[c.indexOf('loss') + 1].replace('%', ''));
    assert(loss().length >= 2 && calls.some((c) => c.includes('sudo') && c.includes('nsenter') && c.includes('4242') && c.includes('e1-1-c1-1')), 'netem sui due estremi, nel namespace del container');
    for (let i = 0; i < 20; i++) { lab.tick(); await drv.idle(); } const mid = Math.max(...loss());
    for (let i = 0; i < 45; i++) { lab.tick(); await drv.idle(); }
    assert(mid > 1 && Math.max(...loss()) > mid, `la perdita cresce: ${mid} -> ${Math.max(...loss())}`); assert(lab.sim.s.linkDown.L3, 'LOS');
    assert(calls.some((c) => c.includes('del') && c.includes('netem') === false && c.includes('qdisc') && c.includes('e1-1-c1-1')), 'netem rimosso');
    assert(calls.filter((c) => c.includes('set') && c.includes('disable')).length === 2); assert.strictEqual(drv.status().active.netem, 0);
  });
  await t('driver reale: la metrica IS-IS dell\'agente va sui due router (istanza 1, interfacce vere), il rollback la cancella', async () => {
    const { drv, lab, sets } = mkDrv(); await drv.init(); const rec = lab.sim.applyChange({ type: 'set_isis_metric', link: 'L5', to: 500 }, 'agent'); lab.sync(); await drv.idle();
    const m = sets().filter((c) => c.includes('--update-value 500'));
    assert(m.length === 2 && m.every((c) => c.includes('isis-instance=1') && c.includes('level-number=2')) && m.some((c) => c.includes('interface-name=TO-ACCESS-1-1')) && m.some((c) => c.includes('interface-name=TO-SR1-ACC1')), m.join('\n'));
    lab.sim.applyChange({ type: 'rollback_change', change_id: rec.id }, 'agent'); lab.sync(); await drv.idle();
    assert.strictEqual(sets().filter((c) => c.includes('--delete')).length, 2); assert.strictEqual(drv.status().active.metrics, 0);
  });
  await t('driver reale: il picco SCADA diventa traffico iperf3 SCADA→RTU1 in scala, il rate-limit lo riduce, clear lo ferma', async () => {
    const { drv, lab, calls } = mkDrv(); await drv.init(); lab.inject('congestion', 'S-SCADA'); await drv.idle();
    const cli = () => calls.filter((c) => c[0] === 'docker' && c.includes('-c')).map((c) => c[c.indexOf('-b') + 1]);
    assert(calls.some((c) => c[0] === 'docker' && c.includes('RTU1') && c.includes('-s')), 'server iperf su RTU1'); assert.deepStrictEqual(cli(), ['9.6M']);
    assert(calls.some((c) => c.includes('SCADA') && c.includes('192.168.200.20') && c.includes('-u')));
    lab.sim.applyChange({ type: 'apply_rate_limit', service: 'S-SCADA', mbps: 750 }, 'agent'); lab.sync(); await drv.idle(); assert.deepStrictEqual(cli(), ['9.6M', '7.5M']);
    lab.clear('congestion', 'S-SCADA'); lab.sim.applyChange({ type: 'rollback_change', change_id: lab.sim.s.changes[0].id }, 'agent'); lab.sync(); await drv.idle();
    assert(calls.filter((c) => c.includes('pkill')).length >= 2); assert.strictEqual(drv.status().active.traffic, 0);
  });
  await t('driver reale: prova a secco (CLAB_EXEC=0) non esegue nulla', async () => {
    const { drv, lab, calls } = mkDrv({ execute: false }); await drv.init(); lab.inject('link_down', 'L4'); lab.inject('node_down', 'dc1'); await drv.idle();
    assert.strictEqual(calls.length, 0); assert.strictEqual(drv.status().mode, 'prova a secco'); assert(drv.status().log.length > 0);
  });
  await t('driver reale: non tocca ciò che l\'operatore ha già spento e non lo riaccende', async () => {
    const { drv, lab, sets } = mkDrv({ prev: 'disable' }); await drv.init(); lab.inject('link_down', 'L4'); await drv.idle(); lab.clear('link_down', 'L4'); await drv.idle();
    assert.strictEqual(sets().length, 0, sets().join('\n'));
  });
  await t('driver reale: all\'avvio annulla i residui di un\'esecuzione interrotta; shutdown riporta tutto a come era', async () => {
    const a = mkDrv(); fs.writeFileSync(a.sf, JSON.stringify({ ports: { 'dc1|1/1/c1/1': { restore: 'enable' } }, metrics: { 'ACCESS1-1|TO-SR1-ACC1': 500 }, netem: {}, traffic: {} }));
    await a.drv.init(); assert(a.sets().some((c) => c.includes('port-id=1/1/c1/1') && c.includes('enable')) && a.sets().some((c) => c.includes('--delete')), a.txt());
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(a.sf, 'utf8')).ports, {});
    const b = mkDrv(); await b.drv.init(); b.lab.inject('node_down', 'dc2'); b.lab.inject('link_down', 'L1'); await b.drv.idle(); assert(b.drv.status().active.ports > 0);
    assert.strictEqual(await b.drv.shutdown(), true); assert.strictEqual(b.drv.status().active.ports, 0);
  });
  await t('driver reale: un router non raggiungibile viene saltato e segnalato, gli altri sono comandati', async () => {
    const { drv, lab, sets } = mkDrv({ unreachable: [mgmt('ACCESS1-3')] }); await drv.init(); lab.inject('link_down', 'L4'); await drv.idle();
    assert(sets().every((c) => !c.includes(mgmt('ACCESS1-3')))); assert(sets().some((c) => c.includes(mgmt('ACCESS1-2')))); assert.deepStrictEqual(drv.status().unreachable, ['ACCESS1-3']); assert(drv.status().errors > 0);
  });
  await t('driver reale: forceClean riporta a default tutte le porte (router e host) e le metriche della config', async () => {
    const { drv, sets } = mkDrv(); await drv.init(); await drv.forceClean();
    const en = sets().filter((c) => c.includes('enable') && c.includes('port-id=')).length; assert.strictEqual(en, cfg.links.length * 2 + cfg.hosts.reduce((n, h) => n + h.attach.length, 0), `porte riabilitate: ${en}`);
    assert.strictEqual(sets().filter((c) => /--delete \S*\/metric$/.test(c)).length, cfg.links.length * 2);
    assert.strictEqual(sets().filter((c) => /primary\[path-name=delay-dynamic\]\/admin-state --update-value enable/.test(c)).length, 2, 'forceClean riaccende i percorsi principali degli LSP');
    assert(!sets().some((c) => /sr-isis/.test(c)), 'il binding SDP→LSP di base non si tocca');
  });
  await t('configurazione: il lab reale è attivo di default (execute) con limiti prudenti sul traffico', async () => {
    assert.strictEqual(cfg.driver, 'clab'); assert.strictEqual(cfg.lab.execute, true); assert(cfg.lab.maxRealMbps <= 50 && cfg.lab.degradeMaxLossPct <= 30);
  });
  await t('ritmo dell\'agente: configurato a ≥ 2 s tra un passo e il successivo', async () => {
    assert(cfg.agent.stepDelayMs >= 2000, `stepDelayMs=${cfg.agent.stepDelayMs}`);
  });
  await t('ritmo dell\'agente: sul server vero passano almeno 2 s tra un passo e il successivo (anche con AGENT_STEP_MS=100)', async () => {
    const { spawn } = require('child_process'), port = 3240 + (process.pid % 50), base = `http://127.0.0.1:${port}`;
    const srv = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CLAB_EXEC: '0', AGENT_STEP_MS: '100' }, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise((ok, ko) => { const to = setTimeout(() => ko(new Error('server non partito')), 8000); srv.stdout.on('data', (d) => { if (String(d).includes('Agentic IP Lab')) { clearTimeout(to); ok(); } }); srv.on('exit', () => ko(new Error('server terminato'))); });
      const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      const c = await fetch(base + '/api/config').then((r) => r.json()); assert(c.agentStepMs >= 2000, `agentStepMs=${c.agentStepMs}`);
      await post('/api/reset', {}); await post('/api/autonomy', { level: 'auto' }); const t0 = Date.now(); await post('/api/inject', { type: 'link_down', target: 'L4' });
      const seen = []; let n = 0;
      while (Date.now() - t0 < 11000) {
        const a = await fetch(base + '/api/agent').then((r) => r.json()), k = a.incidents.length ? a.incidents[0].steps.length : 0;
        if (k > n) { for (; n < k; n++) seen.push(Date.now()); }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert(seen.length >= 4, `passi osservati: ${seen.length}`); assert(seen[0] - t0 < 3000, `il primo passo parte subito: ${seen[0] - t0} ms`);
      const gaps = seen.slice(1).map((x, i) => x - seen[i]); assert(Math.min(...gaps) >= 1850, `pause tra i passi (ms): ${gaps.join(', ')}`);
    } finally { srv.kill(); }
  });
  await t('allarmi: un nodo di accesso spento genera una cascata su almeno 7 livelli (fisico → applicazione), con cause e sintomi distinti', async () => {
    const lab = new Lab(cfg); lab.inject('node_down', 'ACCESS1-3'); for (let i = 0; i < 3; i++) lab.tick();
    const act = lab.sim.view().alarms.filter((a) => a.state === 'active'), layers = new Set(act.map((a) => a.layer));
    assert(act.length >= 15, `solo ${act.length} allarmi`); assert(layers.size >= 7, [...layers].join());
    for (const l of ['fisico', 'bgp', 'servizio', 'applicazione', 'gestione']) assert(layers.has(l), 'manca il livello ' + l);
    assert(act.every((a) => a.layer && typeof a.root === 'boolean'), 'ogni allarme ha livello e ruolo');
    assert(act.some((a) => a.root) && act.some((a) => !a.root), 'servono sia segnali di partenza sia sintomi');
    assert(act.some((a) => a.type === 'BGP_SESSION_DOWN' && a.node === 'dc1') && act.some((a) => a.type === 'APP_PEER_LOST' && a.host === 'RTU1'));
  });
  await t('allarmi: il taglio di un link ha LOS, BFD e IS-IS su entrambe le estremità e tutto si chiude alla riparazione; il degrado silenzioso non ne ha', async () => {
    const lab = new Lab(cfg); lab.inject('link_down', 'L4'); for (let i = 0; i < 3; i++) lab.tick();
    const act = () => lab.sim.view().alarms.filter((a) => a.state === 'active'), n = (ty) => act().filter((a) => a.type === ty && a.link === 'L4').length;
    for (const ty of ['LINK_DOWN', 'LOS', 'BFD_DOWN', 'ISIS_ADJ_DOWN']) assert.strictEqual(n(ty), 2, ty);
    lab.clear('link_down', 'L4'); for (let i = 0; i < 3; i++) lab.tick(); assert.strictEqual(act().length, 0, 'allarmi residui dopo la riparazione');
    const sc2 = sc('degrade'), l2 = new Lab(cfg); l2.inject(sc2.type, sc2.target); for (let i = 0; i < 3; i++) l2.tick();
    assert.strictEqual(l2.sim.view().alarms.filter((a) => a.state === 'active').length, 0, 'il degrado iniziale è silenzioso');
  });
  await t('allarmi: la pagina ha il Centro allarmi con filtri e tabella', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const id of ['ac-sum', 'ac-lay', 'ac-tl', 'ac-tbl', 'af-st', 'af-sev', 'af-lay', 'af-kind', 'af-q']) assert(html.includes(`id="${id}"`), id);
  });
  // ---- cervello Claude (client finto a copione: nessuna chiamata di rete) -----------------------------------------------------------
  const FC = require('./fake-claude'), { turn, use } = FC;
  const metric500 = { type: 'set_isis_metric', link: 'L3', to: 500, note: 'drenaggio preventivo' };
  const fin = (o) => turn('Concludo.', use('f', 'finish_incident', { outcome: o, root_cause: 'degrado ottico su L3 (RX in calo, errori in crescita)', summary: 'fatto' }));
  async function pump(lab, until, max = 120) { for (let i = 0; i < max; i++) { lab.tick(); let g = 0; while (await lab.agent.advance() && g++ < 40); if (until()) return i; } return max; }
  const brainLab = (steps, autonomy, log) => { const lab = new Lab(cfg, { llmClient: FC.script(steps, log) }); lab.agent.setBrain('claude'); lab.agent.autonomy = autonomy; return lab; };
  const closed = (lab) => lab.agent.incidents.length && lab.agent.incidents.every((x) => !['running', 'awaiting_approval'].includes(x.status));
  const agentChanges = (lab) => lab.sim.s.changes.filter((c) => c.by === 'agent');

  await t('Claude: senza credenziali né client di prova non si attiva, con un client sì; il reset mantiene la scelta', async () => {
    const keep = { k: process.env.ANTHROPIC_API_KEY, a: process.env.ANTHROPIC_AUTH_TOKEN, x: process.env.XDG_CONFIG_HOME };
    delete process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_AUTH_TOKEN; process.env.XDG_CONFIG_HOME = '/nonexistent';
    try {
      const a = new Lab(cfg); assert.throws(() => a.agent.setBrain('claude'), /non disponibile/); assert.strictEqual(a.agent.view().brainAvailable, false);
    } finally { for (const [n, v] of [['ANTHROPIC_API_KEY', keep.k], ['ANTHROPIC_AUTH_TOKEN', keep.a], ['XDG_CONFIG_HOME', keep.x]]) { if (v === undefined) delete process.env[n]; else process.env[n] = v; } }
    const lab = brainLab([fin('resolved')], 'propose'); assert.strictEqual(lab.agent.view().brain, 'claude'); lab.reset(); assert.strictEqual(lab.agent.brain, 'claude');
    assert.throws(() => lab.agent.setBrain('altro'), /non valido/);
  });
  await t('Claude (propose): indaga con gli strumenti, propone, attende l\'umano; senza approvazione la rete non cambia; poi applica, verifica e chiude', async () => {
    const log = [], lab = brainLab([
      turn('Controllo telemetria e allarmi di L3.', use('a', 'get_telemetry', { link: 'L3', last: 8 }), use('b', 'get_alarms', {})),
      turn('Vedo cosa trasporta L3.', use('c', 'query_ontology', { id: 'L3' }), use('d', 'analyze_impact', { elements: ['L3'] })),
      turn('Sposto il traffico prima che cada.', use('e', 'apply_change', { action: metric500 })),
      turn('Verifico il risultato.', use('g', 'get_topology', {})),
      fin('resolved')], 'propose', log);
    const s = sc('degrade'); lab.inject(s.type, s.target);
    await pump(lab, () => lab.agent.active && lab.agent.active.status === 'awaiting_approval');
    const inc = lab.agent.active; assert(inc && inc.status === 'awaiting_approval', 'deve attendere l\'approvazione'); assert.strictEqual(inc.brain, 'claude');
    assert.deepStrictEqual(inc.proposal, metric500); assert.strictEqual(agentChanges(lab).length, 0, 'nessun change prima dell\'approvazione');
    const ap = inc.steps.find((x) => x.phase === 'approval' && x.twin); assert(ap && ap.guard && ap.guard.ok, 'twin e guardrail sono stati valutati dal codice');
    assert(inc.steps.every((x) => x.phase === 'detect' || /Claude/.test(x.source || '') || x.source === 'agente'), 'ogni passo dichiara chi lo ha prodotto');
    assert(inc.steps.some((x) => x.thinking), 'il riassunto del ragionamento è mostrato');
    const first = JSON.parse(log[1].last.content.find((c) => c.tool_use_id === 'b').content); assert(first.total >= 0 && first.byLayer && Array.isArray(first.alarms), 'allarmi compatti');
    assert(lab.agent.approve('prova')); await pump(lab, () => closed(lab));
    const done = lab.agent.incidents[0]; assert.strictEqual(done.status, 'resolved', JSON.stringify(done.steps.slice(-3)));
    assert.strictEqual(agentChanges(lab).length, 1); assert.strictEqual(lab.sim.metric(lab.sim.links.L3), 500);
    assert(JSON.stringify(log).includes('applied'), 'Claude riceve l\'esito dell\'applicazione');
    assert(done.steps.some((x) => x.phase === 'verify'), 'verifica deterministica dopo il change');
    assert.strictEqual(lab.tickets.view()[0].status, 'resolved');
    const k = lab.agent.view().incidents[0].tokens; assert.strictEqual(k.calls, 5); assert.strictEqual(k.input, 5000); assert.strictEqual(k.output, 1000); assert.strictEqual(k.total, 6250);
    assert(done.steps.at(-1).detail.includes('Token usati da Claude: 6.250 in 5 chiamate'), done.steps.at(-1).detail); assert(done.steps.some((x) => x.tokens && x.tokens.output === 200));
    assert(lab.tickets.view()[0].updates.some((u) => u.text.includes('Token usati da Claude')), 'il ticket riporta i token');
  });
  await t('token: il cervello deterministico non usa token e non scrive la riga', async () => {
    const lab = new Lab(cfg); lab.agent.autonomy = 'auto'; const s = sc('degrade'); lab.inject(s.type, s.target); await pump(lab, () => closed(lab));
    const i = lab.agent.view().incidents[0]; assert.strictEqual(i.tokens, null); assert(!i.steps.some((x) => /Token usati/.test(x.detail)));
  });
  await t('Claude: i guardrail bloccano un\'azione fuori policy anche se il modello la chiede, e il modello può solo escalare', async () => {
    const log = [], lab = brainLab([
      turn('Provo una metrica enorme.', use('e', 'apply_change', { action: { ...metric500, to: 5000 } })),
      turn('Bloccato: passo la mano.', use('f', 'finish_incident', { outcome: 'escalate', root_cause: 'degrado su L3', summary: 'azione bloccata dai guardrail' }))], 'auto', log);
    const s = sc('degrade'); lab.inject(s.type, s.target); await pump(lab, () => closed(lab));
    assert.strictEqual(agentChanges(lab).length, 0, 'nessun change applicato'); assert.strictEqual(lab.agent.incidents[0].status, 'escalated');
    assert(JSON.stringify(log[1]).includes('blocked_by_guardrails'));
  });
  await t('Claude (observe): la proposta è registrata ma non applicata, e l\'incidente passa all\'umano anche se il modello dice «resolved»', async () => {
    const lab = brainLab([turn('Propongo.', use('e', 'apply_change', { action: metric500 })), fin('resolved')], 'observe');
    const s = sc('degrade'); lab.inject(s.type, s.target); await pump(lab, () => closed(lab));
    assert.strictEqual(agentChanges(lab).length, 0); assert.strictEqual(lab.agent.incidents[0].status, 'escalated'); assert(/non applicata/.test(lab.agent.incidents[0].steps.map((x) => x.detail).join(' ') + lab.tickets.view()[0].updates.map((u) => u.text).join(' ')));
  });
  await t('Claude (auto): applica da solo solo ciò che twin e guardrail approvano, poi la verifica deterministica conferma', async () => {
    const lab = brainLab([turn('Drenaggio.', use('e', 'apply_change', { action: metric500 })), turn('Verifico.', use('g', 'get_topology', {})), fin('resolved')], 'auto');
    const s = sc('degrade'); lab.inject(s.type, s.target); await pump(lab, () => closed(lab));
    assert.strictEqual(lab.agent.incidents[0].status, 'resolved'); assert.strictEqual(agentChanges(lab).length, 1);
  });
  await t('Claude: su un taglio fibra non agisce e passa all\'umano (guasto fisico), con i servizi protetti da TI-LFA', async () => {
    const lab = brainLab([turn('Allarmi.', use('a', 'get_alarms', {})), turn('Guasto fisico.', use('f', 'finish_incident', { outcome: 'escalate', root_cause: 'perdita fisica su L4', summary: 'serve intervento sul campo' }))], 'auto');
    const s = sc('cut'); lab.inject(s.type, s.target); await pump(lab, () => closed(lab));
    const inc = lab.agent.incidents[0]; assert.strictEqual(inc.status, 'escalated'); assert.strictEqual(agentChanges(lab).length, 0); assert(inc.steps.some((x) => x.phase === 'correlate'));
  });
  await t('Claude: se l\'API fallisce l\'incidente non resta appeso, passa al ragionamento deterministico e lo dichiara', async () => {
    const lab = brainLab([new Error('connessione rifiutata')], 'propose');
    const s = sc('degrade'); lab.inject(s.type, s.target); await pump(lab, () => lab.agent.active && lab.agent.active.status === 'awaiting_approval');
    const inc = lab.agent.active; assert(inc, 'l\'incidente prosegue'); assert.strictEqual(lab.agent.brain, 'deterministic'); assert(/connessione rifiutata/.test(lab.agent.brainError));
    assert(inc.steps.some((x) => x.title === 'Claude non disponibile') && inc.steps.some((x) => x.phase === 'twin'));
  });
  await t('Claude: un modello che non chiude mai non blocca l\'agente (limite di passi)', async () => {
    const lab = brainLab([turn('Guardo ancora.', use('a', 'get_alarms', {}))], 'propose');
    const s = sc('degrade'); lab.inject(s.type, s.target); await pump(lab, () => lab.agent.active && lab.agent.active.status === 'awaiting_approval', 200);
    assert(lab.agent.active && lab.agent.active.steps.some((x) => /limite di passi/.test(x.detail))); assert.strictEqual(lab.agent.brain, 'deterministic');
  });
  await t('Claude: dietro un proxy (https_proxy) il client lo usa, tranne per gli host in no_proxy', async () => {
    const B = require('../lib/brain'), keep = { h: process.env.https_proxy, H: process.env.HTTPS_PROXY, n: process.env.no_proxy, N: process.env.NO_PROXY };
    try {
      delete process.env.HTTPS_PROXY; delete process.env.NO_PROXY; process.env.https_proxy = 'http://proxy.example:8000'; process.env.no_proxy = 'localhost,192.168.30.*';
      assert.strictEqual(B.proxyUrl(), 'http://proxy.example:8000');
      process.env.no_proxy = 'localhost,.anthropic.com'; assert.strictEqual(B.proxyUrl(), null);
      delete process.env.https_proxy; assert.strictEqual(B.proxyUrl(), null);
    } finally { for (const [k, v] of [['https_proxy', keep.h], ['HTTPS_PROXY', keep.H], ['no_proxy', keep.n], ['NO_PROXY', keep.N]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  });
  await t('server: /api/config espone scenari e soglie, /api/history i campioni di telemetria, la pagina non ha ID di topologie vecchie', async () => {
    const { spawn } = require('child_process'), port = 3187 + (process.pid % 50), base = `http://127.0.0.1:${port}`;
    const srv = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CLAB_EXEC: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise((ok, ko) => { const to = setTimeout(() => ko(new Error('server non partito')), 8000); srv.stdout.on('data', (d) => { if (String(d).includes('Agentic IP Lab')) { clearTimeout(to); ok(); } }); srv.on('exit', () => ko(new Error('server terminato'))); });
      await new Promise((r) => setTimeout(r, 3500));
      const j = (p) => fetch(base + p).then((r) => r.json()), c = await j('/api/config');
      assert.deepStrictEqual(c.scenarios.map((x) => x.id), cfg.scenarios.map((x) => x.id)); assert.strictEqual(c.thresholds.rxLow, cfg.thresholds.rxLow);
      assert(c.agentTrigger.rxDropDb > 0 && c.agentTrigger.errPerSec > 0 && c.frrMs === cfg.frrMs);
      const h = await j('/api/history/L3'); assert(h.length >= 2, `campioni=${h.length}`); assert(['t', 'up', 'rx', 'err', 'util'].every((k) => k in h[0]));
      assert.deepStrictEqual(await j('/api/history/NOPE'), []);
      const html = await fetch(base + '/lab').then((r) => r.text());
      assert(html.includes('/api/config') && html.includes('/api/history') && !/\bL13\b|S-VIDEO|CORE-A|AGG-N\b|SUB-1\b/.test(html), 'la pagina contiene ID della vecchia topologia');
    } finally { srv.kill(); }
  });
  // ---- LSP a ritardo minimo (Flex-Algo), latenza e jitter -----------------------------------------
  const sdpAct = (path, transport = 'lsp') => ({ type: 'set_sdp_transport', service: 'S-TP', transport, lsp: 'LSP-TP', path });
  const staticCfg = () => { const c = JSON.parse(JSON.stringify(cfg)); for (const e of c.lsps[0].ends) e.primary = { name: e.lsp, via: ['ACCESS1-2'] }; return c; };   // LSP con principale fisso via ACCESS1-2 (nessun Flex-Algo)
  const tick = async (lab, n) => { for (let i = 0; i < n; i++) lab.tick(); };
  const fa = cfg.flexalgo;
  await t('configurazione: Flex-Algo 128 a ritardo minimo, SDP 100 legato agli LSP, teleprotezione sensibile a latenza e jitter', async () => {
    const lab0 = new Lab(cfg), ring = lab0.sim.cspf('ACCESS1-1', 'ACCESS1-3').cost, det = lab0.sim.spf('ACCESS1-1', 'ACCESS1-3', { cost: (l) => lab0.sim.owdOf(l), exL: new Set(['L3']) }).cost;
    assert(fa.hysteresisMs > 0 && fa.hysteresisMs < (det - ring) / 2, `l'isteresi (${fa.hysteresisMs} ms) deve restare ben sotto la differenza tra i due percorsi (${(det - ring).toFixed(2)} ms), altrimenti l'LSP non torna al percorso corto`);
    assert.strictEqual(fa.id, 128); assert.strictEqual(fa.metric, 'delay'); assert(fa.excludeAdminGroup && fa.maxJitterMs > 0 && fa.reoptS > 0);
    const tp = cfg.services.find((x) => x.id === 'S-TP'); assert(tp.sla && tp.jitterSla && tp.jitterSensitive); assert(cfg.nodes.every((n) => n.fasid >= 21000), 'ogni router ha un SID Flex-Algo');
    const l = cfg.lsps[0]; assert(l.bind && l.ends.every((e) => e.primary.metric === 'delay' && e.secondary)); assert.deepStrictEqual(l.ends.map((e) => e.node), ['ACCESS1-1', 'ACCESS1-3']);
    const lab = new Lab(cfg), tv = svcOf(lab, 'S-TP'); assert.strictEqual(tv.transport, 'lsp'); assert.strictEqual(tv.jitterSla, 1); assert(tv.jitter < 0.5 && tv.latency < 3);
    assert.deepStrictEqual(lab.sim.view().pathChanges, [], 'a riposo nessun cambio');
  });
  await t('latenza L3 (+3 s da scenario): link su e senza errori, S-TP sfora lo SLA finché l\'LSP non si ricalcola; allarmi DELAY_HIGH e SLA_BREACH, nessun link down', async () => {
    const s = sc('latency'), lab = new Lab(cfg); lab.inject(s.type, s.target, s.params);
    const tp = svcOf(lab, 'S-TP'), l3 = lab.sim.view().links.find((x) => x.id === 'L3');
    assert(l3.up && l3.err < 20 && l3.rx > -10, 'il link è sano'); assert(l3.owdMs - l3.baseDelayMs > s.params.ms - 0.1, `owd ${l3.owdMs}`);
    assert(tp.latency > tp.sla && tp.violations.some((v) => v.type === 'LATENCY') && tp.protected, `S-TP ${tp.latency} ms`); assert(!svcOf(lab, 'S-SCADA').violations.length, 'SCADA ha SLA 50 ms');
    const act = lab.sim.view().alarms.filter((a) => a.state === 'active').map((a) => a.type).sort(); assert.deepStrictEqual(act, ['DELAY_HIGH', 'SLA_BREACH']);
    assert(lab.sim.view().alarms.find((a) => a.type === 'DELAY_HIGH').root, 'DELAY_HIGH è un segnale di partenza');
    assert.deepStrictEqual(lab.sim.view().faults, [{ type: 'latency_up', target: 'L3', ms: s.params.ms }]); assert.strictEqual(s.params.ms, 3000);
    lab.clear('latency_up', 'L3'); assert.strictEqual(svcOf(lab, 'S-TP').violations.length, 0); assert.strictEqual(lab.sim.view().faults.length, 0);
  });
  await t('Flex-Algo: dopo reoptS secondi l\'LSP si ricalcola sul percorso a ritardo minimo (SLA ripristinato, nessun change); in quel tempo la rete subisce la violazione', async () => {
    const lab = new Lab(cfg); lab.inject('latency_up', 'L3', { ms: 12 }); const before = svcOf(lab, 'S-TP').links.join();
    await tick(lab, fa.reoptS - 1); assert.strictEqual(svcOf(lab, 'S-TP').links.join(), before, 'ancora sul percorso lento'); assert(svcOf(lab, 'S-TP').violations.length);
    const pend = lab.sim.view().services.find((x) => x.id === 'S-TP').tunnel.ends[0].reopt; assert(pend && pend.in >= 1, 'ricalcolo in corso');
    await tick(lab, 1); const tp = svcOf(lab, 'S-TP'); assert.deepStrictEqual(tp.links, ['L5', 'L7', 'L6']); assert(tp.latency <= tp.sla && tp.protected && !tp.violations.length, `S-TP ${tp.latency} ms`);
    assert.strictEqual(lab.sim.s.changes.length, 0, 'nessun change: lo fa la rete'); assert.strictEqual(tp.disruptionMs, 0, 'make-before-break');
    const c = lab.sim.view().pathChanges[0]; assert(c.cause.kind === 'flexalgo' && /Flex-Algo 128/.test(c.cause.text) && /ritardo \+12 ms su L3/.test(c.cause.text), JSON.stringify(c.cause));
    assert.deepStrictEqual(c.from.nodes, ['ACCESS1-1', 'ACCESS1-2', 'ACCESS1-3']); assert(c.latencyBefore > 13 && c.latency < 2);
    lab.clear('latency_up', 'L3'); await tick(lab, fa.reoptS + 1); assert.deepStrictEqual(svcOf(lab, 'S-TP').links, ['L3', 'L4'], 'a guasto riparato torna al percorso a ritardo minimo');
    assert(/ritorno al percorso a ritardo minimo/.test(lab.sim.view().pathChanges[0].cause.text));
  });
  await t('Flex-Algo: un ritardo piccolo (sotto l\'isteresi) non muove l\'LSP; se cade un link del percorso il cambio è immediato (TI-LFA)', async () => {
    const lab = new Lab(cfg); lab.inject('latency_up', 'L3', { ms: 0.05 }); await tick(lab, 10); assert.deepStrictEqual(svcOf(lab, 'S-TP').links, ['L3', 'L4']); assert.deepStrictEqual(lab.sim.view().pathChanges, []);
    const l2 = new Lab(cfg); l2.inject('link_down', 'L4'); assert.deepStrictEqual(svcOf(l2, 'S-TP').links, ['L5', 'L7', 'L6'], 'immediato, senza attendere reoptS'); assert.strictEqual(l2.sim.view().pathChanges[0].cause.kind, 'guasto');
  });
  await t('jitter L3 +3 ms: S-TP sfora lo SLA di jitter; il link supera la soglia, esce dal Flex-Algo (admin-group high-jitter) e l\'LSP cambia percorso dopo reoptS', async () => {
    const s = sc('jitter'), lab = new Lab(cfg); lab.inject(s.type, s.target, s.params); const v = lab.sim.view(), l3 = v.links.find((x) => x.id === 'L3'), tp = v.services.find((x) => x.id === 'S-TP');
    assert(l3.up && l3.err < 20 && l3.owdMs - l3.baseDelayMs < 0.5 && l3.jitterMs > 3, 'solo il jitter sale'); assert(tp.violations.some((x) => x.type === 'JITTER') && !tp.violations.some((x) => x.type === 'LATENCY'), JSON.stringify(tp.violations));
    assert.deepStrictEqual(v.alarms.filter((a) => a.state === 'active').map((a) => a.type).sort(), ['JITTER_HIGH', 'SLA_BREACH']); assert.deepStrictEqual(v.faults, [{ type: 'jitter_up', target: 'L3', ms: 3 }]);
    await tick(lab, fa.reoptS); const t2 = svcOf(lab, 'S-TP'); assert.deepStrictEqual(t2.links, ['L5', 'L7', 'L6']); assert(t2.jitter <= t2.jitterSla && !t2.violations.length, `jitter ${t2.jitter}`);
    const c = lab.sim.view().pathChanges[0]; assert(c.cause.kind === 'flexalgo' && /jitter .* su L3: link escluso \(admin-group high-jitter\)/.test(c.cause.text), c.cause.text);
    lab.clear('jitter_up', 'L3'); await tick(lab, fa.reoptS + 1); assert.deepStrictEqual(svcOf(lab, 'S-TP').links, ['L3', 'L4']);
  });
  await t('latenza: l\'agente non cambia nulla se la rete si corregge da sola: attende la riconvergenza, verifica, documenta e chiude (anche in «proponi» e «osserva»)', async () => {
    for (const aut of ['auto', 'propose', 'observe']) {
      const lab = new Lab(cfg); lab.agent.setAutonomy(aut); lab.inject('latency_up', 'L3', { ms: 12 }); await drain(lab, 80);
      assert.strictEqual(lab.agent.incidents.length, 1, aut); const inc = lab.agent.incidents[0]; assert.strictEqual(inc.kind, 'latency'); assert.strictEqual(inc.status, 'resolved', `${aut}: ${inc.status}`);
      assert.strictEqual(lab.sim.s.changes.length, 0, `${aut}: nessun change`); const tp = svcOf(lab, 'S-TP'); assert(tp.latency <= tp.sla && tp.protected, `S-TP ${tp.latency}`);
      const pl = inc.steps.find((x) => x.phase === 'plan'); assert(/LSP SR-TE a ritardo minimo \(Flex-Algo 128\)/.test(pl.detail) && /Nessun change/.test(pl.detail), pl.detail);
      const v = inc.steps.find((x) => x.title === 'Verifica'); assert(/senza change/.test(v.detail) && /ACCESS1-1 › ACCESS1-2 › ACCESS1-3 a ACCESS1-1 › SR1-ACC1/.test(v.detail), v.detail);
      assert(inc.steps.some((x) => x.title === 'Causa radice' && /l'IGP non vede il ritardo/.test(x.detail))); assert.strictEqual(lab.tickets.view()[0].status, 'resolved');
    }
  });
  await t('jitter: stesso comportamento, l\'agente documenta l\'esclusione del link dal Flex-Algo senza modificare la rete', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('jitter_up', 'L3', { ms: 3 }); await drain(lab, 80); const inc = lab.agent.incidents[0];
    assert(inc && inc.kind === 'jitter' && inc.status === 'resolved' && lab.sim.s.changes.length === 0); assert(/Aumento di jitter su L3/.test(inc.title));
    assert(inc.steps.some((x) => x.phase === 'plan' && /admin-group high-jitter/.test(x.detail))); assert(inc.steps.some((x) => x.title === 'Causa radice' && /jitter elevato su L3/.test(x.detail)));
  });
  await t('latenza senza Flex-Algo (LSP con principale fisso via ACCESS1-2): l\'agente prova i percorsi sul twin e attiva lo standby (SDP→LSP secondary)', async () => {
    const c = staticCfg(), lab = new Lab(c); lab.agent.setAutonomy('auto'); lab.inject('latency_up', 'L3', { ms: 12 }); await drain(lab, 80);
    const inc = lab.agent.incidents[0]; assert.strictEqual(inc.status, 'resolved', inc.steps.map((x) => x.title).join()); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary');
    const ch = lab.sim.s.changes[0]; assert(ch.type === 'set_sdp_transport' && ch.from === 'lsp LSP-TP (primary)' && ch.to === 'lsp LSP-TP (secondary)', JSON.stringify(ch)); const tp = svcOf(lab, 'S-TP');
    assert(tp.latency <= tp.sla && tp.protected && tp.disruptionMs === 0); const pl = inc.steps.find((x) => x.phase === 'plan'); assert(/principale[^;]*non risolve/.test(pl.detail) && /backup[^;]*risolve/.test(pl.detail) && pl.calls.length === 2, pl.detail);
    const tw = inc.steps.find((x) => x.phase === 'twin'); assert(tw.twin.resolved.some((v) => v.type === 'LATENCY') && !tw.twin.newViolations.length && tw.twin.critDelta[0].delta < -10);
  });
  await t('latenza: se nemmeno la riconvergenza risolve (tutti i percorsi lenti) l\'agente non resta fermo: dopo l\'attesa ripianifica e non cambia ciò che non serve', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); for (const id of ['L3', 'L5']) lab.inject('latency_up', id, { ms: 12 }); await drain(lab, 80);   // le due uscite di ACCESS1-1 verso l'anello sono lente
    const inc = lab.agent.incidents[0]; assert(inc && inc.status !== 'running', inc && inc.status); assert(inc.steps.some((x) => x.phase === 'plan' && /Flex-Algo/.test(x.detail)), 'prima attende'); assert(inc.steps.some((x) => x.title === 'Verifica' && /ancora fuori intento/.test(x.detail)), 'poi constata che non basta');
    assert(inc.steps.filter((x) => x.phase === 'plan').length >= 2, 'e ripianifica');
  });
  await t('latenza: senza servizi critici sul link nessun intervento (L1 non porta la teleprotezione)', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('latency_up', 'L1', { ms: 12 }); await drain(lab, 60); assert.strictEqual(lab.sim.s.changes.length, 0); assert(!lab.sim.cur.violations.length);
  });
  await t('driver reale: il ritardo diventa netem delay su entrambe le porte (+12 ms per verso), clear lo toglie; insieme alla perdita si combinano', async () => {
    const { drv, lab, calls } = mkDrv(); await drv.init(); lab.inject('latency_up', 'L3', { ms: 12 }); await drv.idle();
    const nd = calls.filter((c) => c.includes('netem') && c.includes('delay')); assert.strictEqual(nd.length, 2, nd.join('\n'));
    assert(nd.every((c) => c[c.indexOf('delay') + 1] === '12ms' && c.includes('4242')) && nd.some((c) => c.includes('e1-1-c1-1')));
    assert.strictEqual(drv.status().active.netem, 2);
    lab.inject('link_degrade', 'L3'); await drv.idle(); assert(calls.some((c) => c.includes('delay') && c.includes('loss')), 'ritardo e perdita insieme');
    lab.clear('link_degrade', 'L3'); lab.clear('latency_up', 'L3'); await drv.idle(); assert.strictEqual(drv.status().active.netem, 0); assert(calls.some((c) => c.includes('del') && c.includes('qdisc')));
  });
  await t('driver reale: +3 s di ritardo → netem delay 3000ms con coda grande (niente perdite) e ritardo statico 3000600 µs (entro il limite di 16777214); il ripristino torna a 600 µs', async () => {
    const { drv, lab, calls, sets } = mkDrv(); await drv.init(); const s = sc('latency'); lab.inject(s.type, s.target, s.params); await drv.idle();
    const nd = calls.filter((c) => c.includes('netem') && c.includes('delay')); assert.strictEqual(nd.length, 2);
    assert(nd.every((c) => c[c.indexOf('delay') + 1] === '3000ms' && c[c.indexOf('limit') + 1] === '100000'), nd.join('\n'));
    assert.strictEqual(sets().filter((c) => /if-attribute\/delay\/static --update-value 3000600/.test(c)).length, 2); assert(3000600 < 16777214);
    lab.clear('latency_up', 'L3'); await drv.idle(); assert.strictEqual(sets().filter((c) => /if-attribute\/delay\/static --update-value 600$/.test(c)).length, 2);
  });
  await t('driver reale: ritardo e jitter arrivano ai router (netem delay/jitter, ritardo statico dell\'interfaccia, admin-group high-jitter oltre soglia) e la riparazione riporta i valori di base', async () => {
    const { drv, lab, calls, sets } = mkDrv(); await drv.init(); lab.inject('latency_up', 'L3', { ms: 12 }); await drv.idle();
    const st = sets().filter((c) => /if-attribute\/delay\/static --update-value 12600/.test(c)); assert.strictEqual(st.length, 2, sets().join('\n'));
    assert(st.some((c) => c.includes(`${mgmt('ACCESS1-1')}:57400`) && /interface-name=To-ACCESS1-2|interface-name=TO-ACCESS1-2/.test(c)) && st.some((c) => c.includes(`${mgmt('ACCESS1-2')}:57400`)));
    lab.clear('latency_up', 'L3'); await drv.idle(); assert(sets().filter((c) => /if-attribute\/delay\/static --update-value 600$/.test(c)).length === 2, 'ritardo di base ripristinato'); assert.strictEqual(drv.status().active.delay, 0);
    lab.inject('jitter_up', 'L3', { ms: 3 }); await drv.idle();
    assert(calls.some((c) => c.includes('netem') && c.includes('delay') && c[c.indexOf('delay') + 1] === '0ms' && c[c.indexOf('delay') + 2] === '3ms'), 'netem delay 0ms 3ms');
    assert.strictEqual(sets().filter((c) => /if-attribute --update-value \{"admin-group":\["high-jitter"\]\}/.test(c)).length, 2); assert.strictEqual(drv.status().active.agroup, 2);
    lab.clear('jitter_up', 'L3'); await drv.idle(); assert(sets().some((c) => /--delete \S*if-attribute\/admin-group/.test(c))); assert.strictEqual(drv.status().active.agroup, 0); assert.strictEqual(drv.status().active.netem, 0);
  });
  await t('LSP: a riposo l\'SDP è già legato all\'LSP; il principale (dinamico) coincide col ritardo minimo, lo standby passa da SR1-ACC1/SR1-ACC2; guasto: il twin li confronta', async () => {
    const lab = new Lab(cfg), lt = lab.callTool('list_lsps', {})[0]; assert.strictEqual(lt.binding.transport, 'lsp'); assert.strictEqual(lt.metric, 'delay');
    assert.deepStrictEqual(lt.ends[0].paths.map((x) => [x.role, x.metric, x.up]), [['primary', 'delay', true], ['secondary', 'igp', true]]); assert.deepStrictEqual(lt.ends[0].paths[1].nodes, ['ACCESS1-1', 'SR1-ACC1', 'SR1-ACC2', 'ACCESS1-3']);
    lab.inject('latency_up', 'L3', { ms: 12 });   // prima della riconvergenza il principale passa ancora dal link lento
    const p = lab.callTool('simulate_change', { actions: [sdpAct('primary')] }), b = lab.callTool('simulate_change', { actions: [sdpAct('secondary')] });
    assert(p.resolved.length === 0 && p.critDelta[0].after > 8, JSON.stringify(p.critDelta)); assert(b.resolved.length === 1 && b.critDelta[0].after < 2 && !b.newViolations.length, JSON.stringify(b.critDelta));
    assert(lab.callTool('list_lsps', {})[0].ends[0].paths[0].latency_ms > 12, 'il principale passa dal link lento');
  });
  await t('LSP: se il principale non ha percorso subentra lo standby; con «secondary» e un hop caduto l\'SDP è giù (nessun ripiego sull\'IGP)', async () => {
    let lab = new Lab(staticCfg()); lab.inject('node_down', 'ACCESS1-2');   // l'hop del principale fisso non esiste più
    assert(svcOf(lab, 'S-TP').up && svcOf(lab, 'S-TP').links.join() === 'L5,L7,L6', 'standby subentrato');
    lab = new Lab(cfg); lab.sim.applyChange(sdpAct('secondary'), 'op'); lab.inject('node_down', 'SR1-ACC1');
    assert(!svcOf(lab, 'S-TP').up, 'LSP standby senza percorso: SDP giù'); assert(lab.sim.view().alarms.some((a) => a.type === 'SERVICE_DOWN'));
  });
  await t('LSP: rollback ripristina il binding precedente; sr-isis è una scelta esplicita; i guardrail bloccano LSP o percorso inesistente; SCADA non è legabile', async () => {
    const lab = new Lab(cfg), rec = lab.sim.applyChange(sdpAct('secondary'), 'agent'); assert.strictEqual(rec.from, 'lsp LSP-TP (primary)'); assert.strictEqual(rec.to, 'lsp LSP-TP (secondary)');
    lab.sim.applyChange({ type: 'rollback_change', change_id: rec.id }, 'agent'); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'primary');
    lab.sim.applyChange(sdpAct(undefined, 'sr-isis'), 'op'); assert.strictEqual(svcOf(lab, 'S-TP').transport, 'sr-isis'); assert.deepStrictEqual(lab.sim.s.sdp, {});
    assert(!lab.callTool('check_guardrails', { action: sdpAct('terziario') }).ok, 'percorso inesistente');
    assert(!lab.callTool('check_guardrails', { action: { type: 'set_sdp_transport', service: 'S-SCADA', transport: 'lsp', path: 'primary' } }).ok, 'SCADA non ha LSP');
    assert.strictEqual(lab.callTool('apply_change', { action: { type: 'set_sdp_transport', service: 'S-SCADA', transport: 'lsp' }, approved: true }).status, 'blocked_by_guardrails');
    assert(lab.callTool('check_guardrails', { action: sdpAct('secondary') }).ok);
  });
  await t('latenza su L4 (l\'altro link dell\'anello): stessa riconvergenza, nessun change', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('latency_up', 'L4', { ms: 12 }); await drain(lab, 80);
    assert.strictEqual(lab.agent.incidents[0].status, 'resolved'); assert.strictEqual(lab.sim.s.changes.length, 0); assert(svcOf(lab, 'S-TP').latency <= 8);
  });
  await t('driver reale: con una sessione MD-CLI esclusiva aperta le scritture falliscono ma il driver lo segnala (router bloccato) e RIPROVA da solo appena si libera; il ripristino fallito non resta a metà', async () => {
    let lockOn = true; const lockErr = 'MGMT_CORE #2052: Exclusive datastore access unavailable - the MD-CLI has exclusive lock on configuration';
    const m = mkDrv({ retryMs: 0, failErr: lockErr, failWhen: (cmd, args) => lockOn && args.join(' ').includes(`${mgmt('ACCESS1-1')}:57400`) && args.includes('set') });
    const orig = m.drv; await orig.init(); m.lab.inject('latency_up', 'L3', { ms: 12 }); await orig.idle();
    assert(orig.status().locked.includes('ACCESS1-1') && !orig.status().ok, 'router bloccato segnalato'); assert(orig.status().log.some((x) => /lock esclusivo MD-CLI su ACCESS1-1/.test(x.detail)));
    assert.strictEqual(orig.status().active.delay, 1, 'solo ACCESS1-2 ha il ritardo: ACCESS1-1 è rimasto indietro');
    lockOn = false; m.lab.tick(); await orig.idle(); m.lab.tick(); await orig.idle();   // la sessione è stata chiusa: al tick successivo il driver ripete la differenza
    assert.strictEqual(orig.status().active.delay, 2, 'ora il ritardo è su entrambi i router'); assert.deepStrictEqual(orig.status().locked, []);
    lockOn = true; m.lab.clear('latency_up', 'L3'); await orig.idle(); assert.strictEqual(orig.status().active.delay, 1, 'ripristino bloccato: resta da fare'); lockOn = false; m.lab.tick(); await orig.idle(); m.lab.tick(); await orig.idle();
    assert.strictEqual(orig.status().active.delay, 0, 'il ripristino viene ripetuto e completato');
  });
  await t('driver reale: dopo aver cambiato il ritardo fa eseguire il ricalcolo esplicito degli LSP (tools perform … resignal sr-te-lsp) su entrambi i PE, e di nuovo alla riparazione; non per altri guasti', async () => {
    const inputs = [], { drv, lab } = mkDrv({ inputs }); await drv.init();
    const rs = () => inputs.filter((x) => /resignal sr-te-lsp/.test(x.input));
    lab.inject('latency_up', 'L3', { ms: 3000 }); await drv.idle(); assert.strictEqual(rs().length, 2, JSON.stringify(inputs));
    const a = rs().find((x) => x.args.some((y) => y.includes(mgmt('ACCESS1-1')))), b = rs().find((x) => x.args.some((y) => y.includes(mgmt('ACCESS1-3'))));
    assert(a.input.includes('tools perform router "Base" mpls resignal sr-te-lsp "to-ACCESS1-3" path "delay-dynamic"') && a.cmd === 'sshpass' && a.args.includes('-tt'), a.input); assert(b.input.includes('sr-te-lsp "TO-ACCESS1-1" path "delay-dynamic"'));
    assert(a.input.indexOf('environment more false') < a.input.indexOf('tools perform') && a.input.trimEnd().endsWith('logout'));
    lab.clear('latency_up', 'L3'); await drv.idle(); assert.strictEqual(rs().length, 4, 'anche alla riparazione: l\'LSP torna al percorso migliore');
    lab.inject('link_down', 'L4'); await drv.idle(); assert.strictEqual(rs().length, 4, 'un link down è un evento IGP: non serve il ricalcolo esplicito');
    const off = []; const m = mkDrv({ inputs: off, resignal: false }); await m.drv.init(); m.lab.inject('latency_up', 'L3', { ms: 3000 }); await m.drv.idle();
    assert.strictEqual(off.filter((x) => /resignal/.test(x.input)).length, 0, 'con resignal:false (lab.resignalOnDelayChange=false) non parte nessun ricalcolo');
  });
  await t('driver reale: se il router rifiuta il comando di ricalcolo lo segnala nel log (non passa per riuscito)', async () => {
    const { drv, lab } = mkDrv({ sshOut: 'MINOR: MGMT_CORE #2203: Invalid element - missing required parameters' }); await drv.init(); lab.inject('latency_up', 'L3', { ms: 3000 }); await drv.idle();
    assert(drv.status().log.some((x) => !x.ok && /ricalcolo LSP .*il router ha rifiutato/.test(x.what + ' ' + x.detail)), JSON.stringify(drv.status().log.slice(0, 4)));
  });
  await t('driver reale: all\'avvio e con l\'LSP già legato (configurazione di base) non scrive nulla sull\'SDP; il backup spegne il principale (path delay-dynamic) su entrambi i router e il rollback lo riaccende', async () => {
    const { drv, lab, sets } = mkDrv(); await drv.init(); lab.sync(); await drv.idle(); assert(!sets().some((c) => /sdp\[sdp-id=100\]/.test(c)), 'nessuna scrittura sull\'SDP');
    const rec = lab.sim.applyChange(sdpAct('secondary'), 'agent'); lab.sync(); await drv.idle();
    const off = sets().filter((c) => /primary\[path-name=delay-dynamic\]\/admin-state --update-value disable/.test(c)); assert.strictEqual(off.length, 2, off.join('\n'));
    assert(off.some((c) => c.includes(`${mgmt('ACCESS1-1')}:57400`) && /lsp\[lsp-name=to-ACCESS1-3\]/.test(c)) && off.some((c) => c.includes(`${mgmt('ACCESS1-3')}:57400`) && /lsp\[lsp-name=TO-ACCESS1-1\]/.test(c)));
    assert(!sets().some((c) => /sr-isis/.test(c)), 'l\'SDP non cambia'); assert.strictEqual(drv.status().active.sdp, 2);
    lab.sim.applyChange({ type: 'rollback_change', change_id: rec.id }, 'agent'); lab.sync(); await drv.idle();
    assert.strictEqual(sets().filter((c) => /primary\[path-name=delay-dynamic\]\/admin-state --update-value enable/.test(c)).length, 2); assert.strictEqual(drv.status().active.sdp, 0);
  });
  await t('driver reale: tornare a sr-isis è UNA richiesta atomica (sr-isis true + lsp tolto); se il router la rifiuta non resta nulla a metà', async () => {
    let { drv, lab, sets } = mkDrv(); await drv.init(); lab.sim.applyChange(sdpAct(undefined, 'sr-isis'), 'op'); lab.sync(); await drv.idle();
    const one = sets().filter((c) => /sr-isis --update-value true/.test(c) && /--delete \S*lsp\[lsp-name=[^\]]+\]/.test(c)); assert.strictEqual(one.length, 2, sets().join('\n'));
    lab.sim.applyChange(sdpAct('primary'), 'op'); lab.sync(); await drv.idle(); assert(sets().filter((c) => /sr-isis --update-value false/.test(c) && /lsp-name/.test(c)).length === 2, 'riportato all\'LSP in una sola richiesta'); assert.strictEqual(drv.status().active.sdp, 0);
    const m = mkDrv({ failWhen: (cmd, args) => /sr-isis --update-value true/.test(args.join(' ')) }); await m.drv.init(); m.lab.sim.applyChange(sdpAct(undefined, 'sr-isis'), 'op'); m.lab.sync(); await m.drv.idle();
    assert.strictEqual(m.drv.status().active.sdp, 0); assert(m.drv.status().log.some((x) => !x.ok && /SDP invariato/.test(x.detail)), 'errore segnalato');
  });
  await t('Claude: sul ritardo legge list_lsps, prova entrambi i percorsi sul twin e propone lo standby dell\'LSP; l\'azione passa dall\'approvazione', async () => {
    const log = [], lab = brainLab([
      turn('Elenco gli LSP.', use('a', 'list_lsps', {})),
      turn('Provo il principale.', use('b', 'simulate_change', { actions: [sdpAct('primary')] })),
      turn('Provo lo standby.', use('c', 'simulate_change', { actions: [sdpAct('secondary')] })),
      turn('Propongo lo standby.', use('d', 'apply_change', { action: sdpAct('secondary') })),
      turn('Verifico.', use('e', 'get_topology', {})),
      fin('resolved')], 'propose', log);
    const s = sc('latency'); lab.inject(s.type, s.target, s.params); await pump(lab, () => lab.agent.active && lab.agent.active.status === 'awaiting_approval', 3);
    const ls = JSON.parse(log[1].last.content.find((c) => c.tool_use_id === 'a').content); assert.strictEqual(ls[0].binding.transport, 'lsp'); assert.strictEqual(ls[0].metric, 'delay');
    assert.strictEqual(lab.sim.s.changes.length, 0, 'nulla prima dell\'approvazione'); assert(lab.agent.approve('prova')); await pump(lab, () => closed(lab));
    assert.strictEqual(lab.agent.incidents[0].status, 'resolved'); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary'); assert(svcOf(lab, 'S-TP').latency <= 8);
    const sp = require('../lib/brain').systemPrompt(lab.sim.cfg); assert(/list_lsps/.test(sp) && /Flex-Algo/.test(sp) && /autocorregg|si corregge da sola/.test(sp), 'il prompt spiega il Flex-Algo e l\'autoguarigione');
  });

  await t('configurazione del lab: bin/lab-config.js genera il piano da config.json (7 router di base, 2 PE con LSP e SDP) e senza --yes non esegue nulla', async () => {
    const cp = require('child_process'), env = { ...process.env, GNMIC_BIN: '/bin/false', NET_ACCESS: 'host' };
    const plan = cp.execFileSync('node', ['bin/lab-config.js', 'plan'], { cwd: path.join(__dirname, '..'), env }).toString();
    for (const n of cfg.nodes) assert(plan.includes(`# fase foundation — ${n.id} `), `foundation ${n.id}`); assert(!/fase lsp — (dc1|dc2|SR1)/.test(plan), 'LSP solo sui PE');
    assert(/flex-algo\[flex-algo-name=Flex-Algo-128\]\/metric-type = delay/.test(plan) && /exclude\/admin-group\[group-name=high-jitter\]/.test(plan) && /ipv4-node-sid\/label = 21010/.test(plan));
    for (const ctx of ['mpls', 'rsvp']) assert(cfg.links.every((l) => new RegExp(`fase foundation — ${l.a} [^#]*${ctx}/interface\\[interface-name=${l.ifA}\\]/admin-state = enable`).test(plan) && new RegExp(`fase foundation — ${l.b} [^#]*${ctx}/interface\\[interface-name=${l.ifB}\\]/admin-state = enable`).test(plan)), `${ctx}: interfaccia di link abilitata su ogni router`);
    assert(cfg.links.every((l) => new RegExp(`fase foundation — ${l.a} [^#]*mpls/interface\\[interface-name=${l.ifA}\\]/admin-state = enable`).test(plan) && new RegExp(`fase foundation — ${l.b} [^#]*mpls/interface\\[interface-name=${l.ifB}\\]/admin-state = enable`).test(plan)), 'MPLS abilitato su ogni interfaccia di link di ogni router (serve al CSPF)');
    assert(cfg.nodes.every((n) => new RegExp(`fase foundation — ${n.id} [^#]*traffic-engineering-options/advertise-delay = true`).test(plan)), 'ogni router annuncia il ritardo in IS-IS TE');
    assert(/interface-name=TO-ACCESS1-2\]\/if-attribute\/delay\/static = 600/.test(plan), 'ritardo statico in µs'); assert(/lsp\[lsp-name=to-ACCESS1-3\]\/metric-type = delay/.test(plan) && /hop\[hop-index=1\]\/ip-address = 100.0.0.2/.test(plan) && /delete .*primary\[path-name=to-ACCESS1-3\]/.test(plan));
    assert(/delete .*isis\[isis-instance=1\]\/interface\[interface-name=TO-ACCESS1-2\]\/level\[level-number=2\]\/metric/.test(plan), 'le metriche IS-IS residue si tolgono');
    assert(cfg.links.every((l) => new RegExp(`fase p2p — ${l.a} [^#]*interface-name=${l.ifA}\\]/interface-type = point-to-point`).test(plan)), 'p2p su ogni interfaccia di link');
    assert(/fase trigger — ACCESS1-1 [^#]*delay-metric-limit = 5000/.test(plan) && !/fase lsp — ACCESS1-1 [^#]*delay-metric-limit/.test(plan), 'il limite di ritardo è nella fase trigger, non in lsp');
    assert(/primary\[path-name=delay-dynamic\]\/delay-metric-limit = 5000/.test(plan) && /sr-te-resignal\/resignal-on-igp-event = true/.test(plan), 'innesco del ricalcolo dell\'LSP su variazione di ritardo');
    assert(/sdp\[sdp-id=100\]\/sr-isis = false/.test(plan) && /lsp\[lsp-name=TO-ACCESS1-1\]\/lsp-name = TO-ACCESS1-1/.test(plan));
    const dc1 = cp.execFileSync('node', ['bin/lab-config.js', 'apply', '--phase', 'foundation', '--only', 'dc1'], { cwd: path.join(__dirname, '..'), env }).toString();
    assert(dc1.includes('ipv4-node-sid/label --update-value "21001"'), 'l\'etichetta SID (int64) va inviata come stringa JSON'); assert(/delay\/static --update-value 300(\s|$)/.test(dc1) && /participate --update-value true/.test(dc1), 'gli altri numeri e booleani restano tali');
    const md = cp.execFileSync('node', ['bin/lab-config.js', 'mdcli', '--only', 'ACCESS1-1', '--phase', 'sdp'], { cwd: path.join(__dirname, '..'), env }).toString(); assert(/\/configure service sdp 100 sr-isis false/.test(md) && /lsp "to-ACCESS1-3" lsp-name "to-ACCESS1-3"/.test(md) && /commit/.test(md), md);
    const dry = cp.execFileSync('node', ['bin/lab-config.js', 'apply', '--phase', 'sdp'], { cwd: path.join(__dirname, '..'), env }).toString(); assert(/prova: aggiungi --yes/.test(dry) && !/Fatto/.test(dry), 'senza --yes è una prova');
    assert.throws(() => cp.execFileSync('node', ['bin/lab-config.js', 'apply', '--phase', 'sdp', '--only', 'ACCESS1-1', '--yes'], { cwd: path.join(__dirname, '..'), env, stdio: 'pipe' }), 'con --yes e l\'LSP non operativo (gnmic finto) si ferma prima di toccare l\'SDP');
    assert.throws(() => cp.execFileSync('node', ['bin/lab-config.js', 'apply', '--phase', 'lsp', '--yes'], { cwd: path.join(__dirname, '..'), env, stdio: 'pipe' }), /point-to-point|foundation|broadcast/, 'lsp senza p2p/foundation non parte');
    const rb = cp.execFileSync('node', ['bin/lab-config.js', 'rollback', '--phase', 'sdp'], { cwd: path.join(__dirname, '..'), env }).toString(); assert(/sr-isis --update-value true/.test(rb) && /--delete \/configure\/service\/sdp\[sdp-id=100\]\/lsp\[lsp-name=to-ACCESS1-3\]/.test(rb));
  });
  await t('percorso REALE dell\'LSP: il driver legge gli hop dai router (gNMI) e la dashboard li adotta invece di inventare il ricalcolo; se il router non ricalcola lo dice', async () => {
    const hops = { 'LSP-TP:0': ['100.10.0.2', '100.10.0.3'], 'LSP-TP:1': ['100.10.0.2', '100.10.0.1'] };
    let state = { 'LSP-TP:0': ['100.10.0.2', '100.10.0.3'], 'LSP-TP:1': ['100.10.0.2', '100.10.0.1'] }, oper = 'up';
    const flat = (lspKey, idx) => (state[lspKey] || []).map((rid, i) => `state/router[router-name=Base]/mpls/actual-route-hop-list[hop-index=${i + 1}][hop-list-index=${idx}]/nokia-state:hop-index: ${i + 1}\nstate/router[router-name=Base]/mpls/actual-route-hop-list[hop-index=${i + 1}][hop-list-index=${idx}]/nokia-state:hop-list-index: ${idx}\nstate/router[router-name=Base]/mpls/actual-route-hop-list[hop-index=${i + 1}][hop-list-index=${idx}]/nokia-state:router-id: ${rid}`).join('\n');
    const run = async (cmd, args) => { const j = args.join(' '); if (!cmd.endsWith('gnmic') || !args.includes('get')) return { ok: true, out: '', err: '' };
      const end = j.includes(mgmt('ACCESS1-1')) ? 0 : 1, key = `LSP-TP:${end}`, name = end ? 'TO-ACCESS1-1' : 'to-ACCESS1-3';
      if (j.includes('mpls/lsp[lsp-name=')) return { ok: true, err: '', out: `state/router[router-name=Base]/mpls/lsp[lsp-name=${name}]/nokia-state:active-path: delay-dynamic\nstate/router[router-name=Base]/mpls/lsp[lsp-name=${name}]/nokia-state:oper-state: ${oper}\nstate/router[router-name=Base]/mpls/lsp[lsp-name=${name}]/nokia-state:primary.0/ar-hop-list-index: ${end + 1}\nstate/router[router-name=Base]/mpls/lsp[lsp-name=${name}]/nokia-state:primary.0/path-name: delay-dynamic\n` };
      if (j.includes('actual-route-hop-list')) return { ok: true, err: '', out: flat(key, end + 1) + '\n' };
      return { ok: true, out: '', err: '' }; };
    const drv = require('../lib/drivers/clab').create(cfg, { execute: true, run, stateFile: path.join(os.tmpdir(), `lab-state-obs-${process.pid}.json`), pollMs: 0, retryMs: 0 });
    const lab = new Lab(cfg, { driver: drv }); await drv.init(); await drv.poll();
    assert.deepStrictEqual(drv.observations()['LSP-TP:0'].nodes, ['ACCESS1-1', 'ACCESS1-2', 'ACCESS1-3']); assert.deepStrictEqual(drv.observations()['LSP-TP:1'].nodes, ['ACCESS1-3', 'ACCESS1-2', 'ACCESS1-1']);
    lab.inject('latency_up', 'L3', { ms: 12 }); for (let i = 0; i < cfg.flexalgo.reoptS + 6; i++) lab.tick();   // il simulatore ricalcolerebbe: il router no
    let v = lab.sim.view(), tp = v.services.find((x) => x.id === 'S-TP');
    assert.deepStrictEqual(tp.links, ['L3', 'L4'], 'il percorso resta quello REALE del router, non quello ipotizzato'); assert(tp.latency > tp.sla, 'e quindi lo SLA è violato, come sul lab');
    assert.strictEqual(tp.tunnel.ends[0].source, 'router'); assert(tp.tunnel.ends[0].mismatch && tp.tunnel.ends[0].predicted.join() === 'ACCESS1-1,SR1-ACC1,SR1-ACC2,ACCESS1-3', 'avviso: il CSPF sceglierebbe un altro percorso'); assert.deepStrictEqual(v.pathChanges, [], 'nessun cambio inventato');
    state = { 'LSP-TP:0': ['100.0.0.1', '100.0.0.2', '100.10.0.3'], 'LSP-TP:1': ['100.0.0.2', '100.0.0.1', '100.10.0.1'] }; await drv.poll(); lab.tick();   // ora il router ricalcola davvero
    v = lab.sim.view(); tp = v.services.find((x) => x.id === 'S-TP'); assert.deepStrictEqual(tp.links, ['L5', 'L7', 'L6']); assert(tp.latency <= tp.sla && !tp.tunnel.ends[0].mismatch);
    assert(v.pathChanges[0].cause.kind === 'router' && /router/.test(v.pathChanges[0].cause.text), JSON.stringify(v.pathChanges[0]));
    oper = 'down'; await drv.poll(); lab.tick(); assert(!svcOf(lab, 'S-TP').up, 'LSP down sul router → SDP down nella dashboard'); void hops;
  });
  await t('percorso REALE: una risposta senza stato valido non fa dichiarare l\'LSP giù; in prova a secco non si legge nulla e vale il simulatore', async () => {
    const drv = require('../lib/drivers/clab').create(cfg, { execute: true, run: async () => ({ ok: true, out: '', err: '' }), stateFile: path.join(os.tmpdir(), `lab-state-obs2-${process.pid}.json`), pollMs: 0 });
    await drv.init(); await drv.poll(); assert.deepStrictEqual(drv.observations(), {});
    const dry = require('../lib/drivers/clab').create(cfg, { execute: false, stateFile: path.join(os.tmpdir(), `lab-state-obs3-${process.pid}.json`), pollMs: 0 }); await dry.init(); await dry.poll(); assert.deepStrictEqual(dry.observations(), {});
    const lab = new Lab(cfg, { driver: dry }); lab.inject('latency_up', 'L3', { ms: 12 }); for (let i = 0; i < cfg.flexalgo.reoptS + 1; i++) lab.tick(); assert.deepStrictEqual(svcOf(lab, 'S-TP').links, ['L5', 'L7', 'L6']); assert.strictEqual(lab.sim.view().services[0].tunnel.ends[0].source, 'simulato');
  });
  // ---- ripristino dopo la riparazione ---------------------------------------------------------
  const revs = (lab) => lab.agent.incidents.filter((x) => x.kind === 'revert');
  await t('ripristino: riparato il guasto, l\'agente annulla il suo change (percorso primario dell\'LSP di nuovo acceso) con un incidente «Ripristino»; non prima della riparazione', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('link_degrade', 'L3'); await drain(lab, 60);
    assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary', 'il change dell\'agente c\'è'); await run(lab, 25); assert.strictEqual(revs(lab).length, 0, 'a guasto presente non si ripristina');
    lab.clear('link_degrade', 'L3'); await run(lab, 2); assert.strictEqual(revs(lab).length, 0, 'serve un breve periodo di calma (agent.revertAfterTicks)'); await run(lab, 12);
    const r = revs(lab)[0]; assert(r && r.status === 'resolved', r && r.status); assert(/Ripristino: annullo CHG-001/.test(r.title), r.title);
    assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'primary'); assert(lab.sim.s.changes.find((c) => c.id === 'CHG-001').rolledBack); assert.strictEqual(lab.sim.s.changes.at(-1).type, 'rollback_change');
    assert(r.steps.some((x) => x.phase === 'twin') && r.steps.some((x) => x.phase === 'guardrails'), 'anche il ripristino passa da twin e guardrail');
    assert.strictEqual(lab.agent.incidents.filter((x) => x.kind !== 'revert').length, 1); await run(lab, 10); assert.strictEqual(revs(lab).length, 1, 'un solo ripristino');
    assert.strictEqual(lab.tickets.view().at(-1).status, 'resolved');
  });
  await t('ripristino: in «proponi» attende l\'approvazione dell\'operatore e non annulla nulla prima; «rifiuta» lascia il change; in «osserva» non c\'è nulla da annullare', async () => {
    const lab = new Lab(cfg); lab.inject('link_degrade', 'L3'); await drain(lab, 60); assert(lab.agent.approve('t')); await drain(lab, 40); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary');
    lab.clear('link_degrade', 'L3'); await run(lab, 12); const r = revs(lab)[0]; assert(r && r.status === 'awaiting_approval', r && r.status); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary', 'prima dell\'approvazione il change resta');
    assert(lab.agent.approve('t')); await run(lab, 8); assert.strictEqual(r.status, 'resolved'); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'primary');
    const o = new Lab(cfg); o.agent.setAutonomy('observe'); o.inject('link_degrade', 'L3'); await drain(o, 40); o.clear('link_degrade', 'L3'); await run(o, 15); assert.strictEqual(revs(o).length, 0);
  });
  await t('ripristino: vale per latenza (standby statico), jitter e limite di banda del picco SCADA; il picco finito riporta la banda di base', async () => {
    const lab = new Lab(staticCfg()); lab.agent.setAutonomy('auto'); lab.inject('latency_up', 'L3', { ms: 12 }); await drain(lab, 80); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary');
    lab.clear('latency_up', 'L3'); await run(lab, 14); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'primary'); assert.strictEqual(revs(lab).length, 1);
    const b = new Lab(cfg); b.agent.setAutonomy('auto'); const s = sc('burst'); b.inject(s.type, s.target); await drain(b, 80); assert(Object.keys(b.sim.s.rateLimit).length === 1, 'limite applicato');
    await run(b, 20); assert.strictEqual(revs(b).length, 0, 'il picco dura ancora (anche se il limite lo ha già abbassato sotto soglia): niente ripristino');
    b.clear(s.type, s.target); await run(b, 14); assert.deepStrictEqual(b.sim.s.rateLimit, {}); assert.strictEqual(revs(b).length, 1);
    const j = new Lab(cfg); j.agent.setAutonomy('auto'); j.inject('jitter_up', 'L3', { ms: 3 }); await drain(j, 60); j.clear('jitter_up', 'L3'); await run(j, 14); assert.strictEqual(revs(j).length, 0, 'senza change dell\'agente (lo ha fatto la rete) non c\'è nulla da annullare');
  });
  await t('ripristino con il driver reale: alla riparazione il primario dell\'LSP si riaccende su entrambi i PE (admin-state enable)', async () => {
    const { drv, lab, sets } = mkDrv(); await drv.init(); lab.agent.setAutonomy('auto'); lab.inject('link_degrade', 'L3'); for (let i = 0; i < 40; i++) { lab.tick(); let g = 0; while (await lab.agent.advance() && g++ < 30); await drv.idle(); }
    assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary'); const off = () => sets().filter((c) => /primary\[path-name=delay-dynamic\]\/admin-state --update-value disable/.test(c)).length, on = () => sets().filter((c) => /primary\[path-name=delay-dynamic\]\/admin-state --update-value enable/.test(c)).length;
    assert.strictEqual(off(), 2); assert.strictEqual(on(), 0, 'finché il guasto c\'è il primario resta spento');
    lab.clear('link_degrade', 'L3'); for (let i = 0; i < 16; i++) { lab.tick(); let g = 0; while (await lab.agent.advance() && g++ < 30); await drv.idle(); }
    assert.strictEqual(on(), 2, sets().join('\n')); assert.strictEqual(drv.status().active.sdp, 0);
  });
  // ---- tunnel/LSP attivi e cambi di percorso -----------------------------------------------------
  await t('tunnel: a riposo S-TP è su LSP a ritardo minimo con Flex-Algo 128 (principale, entrambi i versi); S-SCADA ha l\'auto-bind sr-isis; nessun cambio registrato', async () => {
    const lab = new Lab(cfg), v = lab.sim.view(), tp = v.services.find((x) => x.id === 'S-TP'), sc2 = v.services.find((x) => x.id === 'S-SCADA');
    assert.deepStrictEqual(v.pathChanges, []); assert.strictEqual(tp.tunnel.type, 'lsp'); assert.strictEqual(tp.tunnel.metric, 'delay'); assert.strictEqual(tp.tunnel.flexalgo.id, 128);
    assert.deepStrictEqual(tp.tunnel.ends.map((e) => [e.node, e.lsp, e.role, e.path]), [['ACCESS1-1', 'to-ACCESS1-3', 'primary', 'delay-dynamic'], ['ACCESS1-3', 'TO-ACCESS1-1', 'primary', 'delay-dynamic']]);
    assert.deepStrictEqual(tp.tunnel.ends[0].nodes, ['ACCESS1-1', 'ACCESS1-2', 'ACCESS1-3']); assert(/auto-bind/.test(sc2.tunnel.binding) && sc2.tunnel.type === 'sr-isis');
  });
  await t('cambi di percorso: taglio fibra → «guasto/TI-LFA» con percorso prima e dopo; ripristino → ritorno al percorso a ritardo minimo', async () => {
    const lab = new Lab(cfg); lab.inject('link_down', 'L4'); let c = lab.sim.view().pathChanges.find((x) => x.svc === 'S-TP');
    assert(c && c.cause.kind === 'guasto' && /TI-LFA/.test(c.cause.text)); assert.deepStrictEqual(c.from.nodes, ['ACCESS1-1', 'ACCESS1-2', 'ACCESS1-3']); assert.deepStrictEqual(c.to.nodes, ['ACCESS1-1', 'SR1-ACC1', 'SR1-ACC2', 'ACCESS1-3']);
    lab.clear('link_down', 'L4'); await tick(lab, fa.reoptS + 1); c = lab.sim.view().pathChanges[0]; assert.strictEqual(c.svc, 'S-TP'); assert.deepStrictEqual(c.to.nodes, ['ACCESS1-1', 'ACCESS1-2', 'ACCESS1-3']); assert.strictEqual(c.cause.kind, 'flexalgo');
  });
  await t('cambi di percorso: un change dell\'operatore/agente (standby dell\'LSP) è registrato con il suo ID, a percorso invariato anche solo se cambia il tunnel; il rollback lo registra di nuovo', async () => {
    const lab = new Lab(cfg); lab.sim.applyChange(sdpAct('secondary'), 'agent'); let c = lab.sim.view().pathChanges[0];
    assert(c.cause.kind === 'change' && /CHG-001 \(agent\): SDP → lsp LSP-TP \(secondary\)/.test(c.cause.text), c.cause.text); assert.deepStrictEqual(c.to.lsp.map((x) => x.role), ['secondary', 'secondary']); assert.deepStrictEqual(c.to.nodes, ['ACCESS1-1', 'SR1-ACC1', 'SR1-ACC2', 'ACCESS1-3']);
    lab.sim.applyChange({ type: 'rollback_change', change_id: 'CHG-001' }, 'op'); c = lab.sim.view().pathChanges[0]; assert(c.cause.kind === 'change' && /rollback di CHG-001/.test(c.cause.text) && c.to.lsp[0].role === 'primary');
    const lab2 = new Lab(cfg); lab2.sim.applyChange(sdpAct(undefined, 'sr-isis'), 'op'); const d = lab2.sim.view().pathChanges[0]; assert(d && d.from.transport === 'lsp' && d.to.transport === 'sr-isis'); assert.deepStrictEqual(d.from.nodes, d.to.nodes);
  });
  await t('accesso ai router (macOS/OrbStack): auto sceglie l\'host se risponde, docker exec se solo il container risponde, host se nessuno; la modalità si può forzare', async () => {
    const NA = require('../lib/netaccess'), mk = (m, env) => NA.create({ gnmic: '/usr/local/bin/gnmic', pass: 'pw', env: env || {}, mode: m }), probe = ['get', '--path', '/x'];
    const fake = (hostOk, dockOk) => async (cmd) => ({ ok: cmd === 'docker' ? dockOk : hostOk, out: '', err: '' });
    assert.strictEqual(await mk().detect(fake(true, true), probe), 'host'); assert.strictEqual(await mk().detect(fake(false, true), probe), 'docker');
    assert.strictEqual(await mk().detect(fake(false, false), probe), 'host'); assert.strictEqual(await mk('docker').detect(fake(true, true), probe), 'docker'); assert.strictEqual(await mk('host').detect(fake(false, true), probe), 'host');
    assert.strictEqual(await mk(undefined, { NET_ACCESS: 'docker' }).detect(fake(true, true), probe), 'docker', 'NET_ACCESS=docker');
    const h = mk('host'); assert.deepStrictEqual(h.translate('/usr/local/bin/gnmic', ['get'], 'i'), ['/usr/local/bin/gnmic', ['get'], 'i']);
    const d = mk('docker'), g = d.translate('/usr/local/bin/gnmic', ['-a', '1.2.3.4:57400', 'get'], undefined); assert.deepStrictEqual(g.slice(0, 2), ['docker', ['exec', '-i', 'gnmic', '/app/gnmic', '-a', '1.2.3.4:57400', 'get']]);
    const sx = d.translate('sshpass', ['-p', 'pw', 'ssh', '-tt', '-o', 'X=1', 'admin@1.2.3.4'], 'cmd\n'); assert.strictEqual(sx[0], 'docker'); assert.strictEqual(sx[2], 'cmd\n');
    assert(sx[1].includes('SSH_ASKPASS_REQUIRE=force') && sx[1].includes('SSHPW=pw') && sx[1].includes('RTU1') && !sx[1].includes('sshpass') && sx[1].slice(-5).join(' ') === 'ssh -tt -o X=1 admin@1.2.3.4' && !sx[1].includes('-p'), sx[1].join(' '));
    assert.deepStrictEqual(d.translate('docker', ['exec', 'x'], undefined).slice(0, 2), ['docker', ['exec', 'x']], 'i comandi docker restano com\'erano');
    assert.throws(() => NA.create({ gnmic: 'g', pass: 'p', env: { NET_CONTAINER: 'a; rm -rf /' } }), /non valido/);
  });
  await t('driver reale in modalità docker: gnmic nel container, netem con «docker exec <router> tc» (niente sudo/nsenter/PID), ricalcolo LSP con ssh e SSH_ASKPASS', async () => {
    const inputs = [], m = mkDrv({ net: 'docker', inputs }); await m.drv.init(); assert.strictEqual(m.drv.status().access, 'docker');
    m.lab.inject('latency_up', 'L3', { ms: 3000 }); await m.drv.idle(); const c = m.calls;
    assert(c.some((x) => x[0] === 'docker' && x[1] === 'exec' && x[3] === 'gnmic' && x[4] === '/app/gnmic' && x.includes('set')), 'gnmic via docker exec');
    assert(!c.some((x) => x[0] === 'sudo' || x.includes('nsenter') || (x[0] === 'docker' && x[1] === 'inspect')), 'niente sudo/nsenter/docker inspect');
    m.lab.inject('link_degrade', 'L3'); for (let i = 0; i < 12; i++) { m.lab.tick(); await m.drv.idle(); }
    assert(c.some((x) => x[0] === 'docker' && x[1] === 'exec' && /^(dc1|dc2|SR1-ACC1|SR1-ACC2|ACCESS1-\d)$/.test(x[2]) && x[3] === 'tc' && x[4] === 'qdisc' && x.includes('netem')), 'netem nel container del router: ' + c.filter((x) => x.includes('tc')).map((x) => x.join(' ')).join(' | '));
    const rs = inputs.filter((x) => /resignal sr-te-lsp/.test(x.input)); assert(rs.length >= 2 && rs.every((x) => x.cmd === 'docker' && x.args.includes('SSH_ASKPASS_REQUIRE=force')), JSON.stringify(rs[0]));
    assert(c.some((x) => x[0] === 'docker' && x.includes('sh') && x.join(' ').includes('/tmp/.askpass')), 'lo script askpass viene preparato nel container ssh');
  });
  const ending = (text) => () => ({ stop_reason: 'end_turn', usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 10 }, content: [{ type: 'text', text }] });
  await t('chiedi a Claude: risposta con soli strumenti di lettura (nessun apply_change/finish/ticket), tracciati come «claude-chat»; la storia si accumula', async () => {
    const seen = [], FCs = require('./fake-claude'), steps = [(p) => { seen.push(JSON.parse(JSON.stringify(p))); return FCs.turn('Controllo la topologia.', FCs.use('t1', 'get_topology', {}), FCs.use('t2', 'router_state', { node: 'dc1', topic: 'isis' }))(p); }, (p) => { seen.push(JSON.parse(JSON.stringify(p))); return ending('Tutto up: nessun link è giù.')(p); }, (p) => { seen.push(JSON.parse(JSON.stringify(p))); return ending('Sì.')(p); }];
    const lab = new Lab(cfg, { llmClient: FCs.script(steps) }); lab.agent.setBrain('claude');
    const r = await lab.ask('  I link sono tutti su?  ');
    assert.strictEqual(r.a, 'Tutto up: nessun link è giù.'); assert.deepStrictEqual(r.tools.map((x) => x.name), ['get_topology', 'router_state']); assert.strictEqual(r.usage.calls, 2);
    const names = seen[0].tools.map((x) => x.name); for (const bad of ['apply_change', 'finish_incident', 'open_ticket', 'update_ticket', 'simulate_change', 'check_guardrails']) assert(!names.includes(bad), 'strumento di scrittura esposto: ' + bad);
    assert(names.includes('router_state') && names.includes('get_topology')); assert(/SOLA LETTURA/.test(seen[0].system) && /NON è collegato/.test(seen[0].system), 'senza driver il prompt dichiara dati simulati');
    const tr = seen[1].messages.slice(-1)[0].content; assert(tr.length === 2 && tr[0].type === 'tool_result' && /"t"/.test(tr[0].content)); assert(/lab reale non collegato/.test(tr[1].content), 'router_state senza driver: errore chiaro');
    assert(lab.toolLog.some((x) => x.by === 'claude-chat' && x.name === 'get_topology') && lab.toolLog.some((x) => x.by === 'claude-chat' && x.name === 'router_state'));
    await lab.ask('e le porte?'); assert.strictEqual(lab.chat.length, 2); assert.strictEqual(seen[2].messages.length, 3, 'la domanda precedente (solo testo) arriva come contesto'); assert.strictEqual(seen[2].messages[0].content, 'I link sono tutti su?');
  });
  await t('chiedi a Claude: rifiuta se il cervello non è Claude, domanda vuota o troppo lunga, e una seconda domanda mentre ce n\'è una in corso', async () => {
    const FCs = require('./fake-claude'), lab = new Lab(cfg, { llmClient: FCs.script([ending('ok')]) });
    await assert.rejects(lab.ask('ciao'), /seleziona prima Claude/); lab.agent.setBrain('claude'); await assert.rejects(lab.ask('   '), /scrivi una domanda/); await assert.rejects(lab.ask('x'.repeat(2001)), /troppo lunga/);
    let release; const slow = () => new Promise((ok) => { release = () => ok(ending('fatto')()); }); const lab2 = new Lab(cfg, { llmClient: FCs.script([slow]) }); lab2.agent.setBrain('claude');
    const p1 = lab2.ask('uno'); await new Promise((r) => setTimeout(r, 20)); await assert.rejects(lab2.ask('due'), /già in corso/); release(); assert.strictEqual((await p1).a, 'fatto');
    const bad = new Lab(cfg, { llmClient: FCs.script([new Error('boom')]) }); bad.agent.setBrain('claude'); await assert.rejects(bad.ask('x'), /boom/); assert.strictEqual(bad.asking, false, 'dopo un errore si può riprovare');
  });
  await t('chiedi a Claude con il lab reale: router_state legge solo con gNMI «get» su /state/, argomenti pronti compattati; percorsi fuori da /state/ e router sconosciuti respinti', async () => {
    const FCs = require('./fake-claude'), m = mkDrv({ stateOut: 'state/router[router-name=Base]/isis[isis-instance=1]/oper-state: up\nstate/router[router-name=Base]/isis[isis-instance=1]/interface[interface-name=TO-DC2]/nokia-state:oper-state: up\n' }); await m.drv.init();
    const seen = [], steps = [FCs.turn('Leggo.', FCs.use('a', 'router_state', { node: 'dc1', topic: 'isis' }), FCs.use('b', 'router_state', { node: 'dc1', path: '/configure/system' }), FCs.use('c', 'router_state', { node: 'zz', topic: 'ports' }), FCs.use('d', 'router_state', { node: 'dc1', topic: 'inventato' })), (p) => { seen.push(JSON.parse(JSON.stringify(p))); return ending('ok')(p); }];
    const lab = new Lab(cfg, { driver: m.drv, llmClient: FCs.script(steps) }); lab.agent.setBrain('claude'); await lab.ask('stato isis dc1');
    const res = seen[0].messages.slice(-1)[0].content.map((x) => JSON.parse(x.content)); assert.deepStrictEqual(res[0].lines, ['isis[isis-instance=1]/oper-state: up', 'isis[isis-instance=1]/interface[interface-name=TO-DC2]/oper-state: up'], JSON.stringify(res[0]));
    assert(/\/state\/ \(sola lettura\)/.test(res[1].error) && /router sconosciuto/.test(res[2].error) && /argomento sconosciuto/.test(res[3].error));
    const gets = m.calls.filter((c) => c.includes('--format') && c.includes('/state/router[router-name=Base]/isis[isis-instance=1]/oper-state')); assert.strictEqual(gets.length, 1); assert(gets[0].includes('get') && !gets[0].includes('set') && gets[0].includes(`${mgmt('dc1')}:57400`));
    assert(!m.calls.some((c) => c.includes('/configure/system')), 'nessuna lettura fuori da /state/'); assert(/Per lo stato REALE dei router usa router_state/.test(seen[0].system) && !/NON è collegato/.test(seen[0].system), 'con il driver reale il prompt indica router_state');
    const dry = mkDrv({ execute: false }); assert(/prova a secco/.test((await dry.drv.query('dc1', { topic: 'ports' })).error));
  });
  await t('chiedi a Claude: la pagina ha la sezione prompt (visibile solo con Claude) e i percorsi /api/ask e /api/chat', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8'), srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    for (const id of ['ask', 'askLog', 'askq', 'askgo', 'askex']) assert(html.includes(`id="${id}"`), id); assert(/id="ask" hidden/.test(html) && /box\.hidden=!on/.test(html)); assert(srv.includes("'/api/ask'") && srv.includes("'/api/chat'"));
  });
  await t('design Smart Grid e Home: pagine, librerie locali e rimandi dall\'intestazione; niente window.__resources (romperebbe le tabelle)', async () => {
    const { spawn } = require('child_process'), port = 3300 + (process.pid % 50), base = `http://127.0.0.1:${port}`;
    const root = path.join(__dirname, '..', 'public'), html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    for (const h of ['/design/teleprotezioni.dc.html', '/design/architettura.dc.html', 'https://claude.ai/code/artifact/1e7bd459-6c67-4de3-a428-bf382d54ca2e']) assert(html.includes(`href="${h}"`), h);
    for (const f of ['teleprotezioni', 'architettura']) {
      const d = fs.readFileSync(path.join(root, 'design', f + '.dc.html'), 'utf8');
      assert(!/window\.__resources\s*=/.test(d.replace(/<!--[\s\S]*?-->/g, '')), f + ': __resources disattiva la correzione delle tabelle');
      for (const v of ['react.production.min.js', 'react-dom.production.min.js', 'babel.min.js']) assert(d.includes(`./vendor/${v}`), f + ' ' + v);
    }
    const srv = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CLAB_EXEC: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise((ok, ko) => { const to = setTimeout(() => ko(new Error('server non partito')), 8000); srv.stdout.on('data', (d) => { if (String(d).includes('Agentic IP Lab')) { clearTimeout(to); ok(); } }); });
      const get = (p) => fetch(base + p);
      for (const [p, ct] of [['/design/teleprotezioni.dc.html', 'text/html'], ['/design/architettura.dc.html', 'text/html'], ['/design/support.js', 'text/javascript'], ['/design/vendor/babel.min.js', 'text/javascript'], ['/design/_ds/modernist-80dd28de-1e9c-4084-b55b-adb84ca57f77/styles.css', 'text/css']]) {
        const r = await get(p); assert.strictEqual(r.status, 200, p); assert(r.headers.get('content-type').startsWith(ct), p + ' ' + r.headers.get('content-type'));
      }
      assert.strictEqual((await get('/design/non-esiste.html')).status, 404);
      const home = await get('/'); assert.strictEqual(home.status, 200); const ht = await home.text(); assert(/<title>Smart Grid su IP\/MPLS · Ingresso/.test(ht), '«/» è la Home');
      for (const h of ['/design/teleprotezioni.dc.html', '/design/architettura.dc.html', 'href="/lab"', 'id="dash-link"']) assert(ht.includes(h), 'home: ' + h);
      const lab = await get('/lab'); assert.strictEqual(lab.status, 200); assert(/id="askq"/.test(await lab.text()), '«/lab» è l\'Agentic IP Lab');
      const old = await fetch(base + '/home', { redirect: 'manual' }); assert(old.status === 301 && old.headers.get('location') === '/', '/home reindirizza a /');
      const l2 = await fetch(base + '/lab/', { redirect: 'manual' }); assert(l2.status === 301 && l2.headers.get('location') === '/lab');
      for (const f of ['teleprotezioni', 'architettura']) { const d = await (await get(`/design/${f}.dc.html`)).text(); assert(d.includes('href="/"') && d.includes('href="/lab"'), f + ': rimandi a Home e Lab'); }
      assert(/src="\/ports\.js"/.test(ht) && /portUrl\(3000\)/.test(ht), 'home: link alla dashboard');
      const { portUrl } = require('../public/ports.js');
      assert.strictEqual(portUrl(3000, { protocol: 'http:', hostname: '192.0.2.10' }), 'http://192.0.2.10:3000/');
      assert.strictEqual(portUrl(3000, { protocol: 'https:', hostname: 'fuzzy-lamp-x7q9-3100.app.github.dev' }), 'https://fuzzy-lamp-x7q9-3000.app.github.dev/');
      const dash = await (await get('/api/dashboard')).json(); assert(typeof dash.up === 'boolean' && typeof dash.pce === 'boolean', '/api/dashboard');
      const tr = await new Promise((ok) => require('http').get({ host: '127.0.0.1', port, path: '/design/../server.js' }, (res) => { res.resume(); ok(res.statusCode); }));
      assert(tr === 403 || tr === 404 || tr === 400, 'traversal: ' + tr);
    } finally { srv.kill(); }
  });
  for (const [n, r] of results) console.log((r === 'OK' ? '✔' : '✘'), n, r === 'OK' ? '' : r);
  console.log(`\n${results.filter((r) => r[1] === 'OK').length}/${results.length} test superati`);
})();

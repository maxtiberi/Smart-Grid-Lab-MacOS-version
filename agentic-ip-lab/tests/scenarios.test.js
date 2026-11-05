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
    const expected = { degrade: 'resolved', latency: 'resolved', cut: 'escalated', bad_change: 'resolved', burst: 'resolved', node: 'escalated' };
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
    assert.strictEqual(lab.sim.s.metricOv.L3, 500);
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
    assert.strictEqual(lab.agent.active.status, 'awaiting_approval'); assert(!lab.sim.s.metricOv.L3);
    assert(lab.agent.approve('test')); await drain(lab, 40); assert.strictEqual(lab.agent.incidents[0].status, 'resolved'); assert.strictEqual(lab.sim.s.metricOv.L3, 500);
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
    for (let i = 0; i < 60 && !lab.sim.s.metricOv.L3; i++) { lab.tick(); let g = 0; while (await lab.agent.advance() && g++ < 30); }
    assert.strictEqual(lab.sim.s.metricOv.L3, 500, 'drenaggio applicato');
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
    const run = async (cmd, args) => { calls.push([cmd, ...args]); const j = args.join(' ');
      if (cmd.endsWith('gnmic') && j.includes('oper-name') && o.unreachable && o.unreachable.some((h) => j.includes(h))) return { ok: false, out: '', err: 'timeout' };
      if (cmd.endsWith('gnmic') && j.includes('admin-state') && args.includes('get')) return { ok: true, out: `configure/port[port-id=x]/admin-state: ${o.prev || 'enable'}\n`, err: '' };
      if (cmd === 'docker' && args[0] === 'inspect') return { ok: true, out: '4242\n', err: '' };
      if (o.failWhen && o.failWhen(cmd, args)) return { ok: false, out: '', err: 'SVCMGR #7720 (prova)' };
      return { ok: true, out: '', err: '' }; };
    const drv = require('../lib/drivers/clab').create(cfg, { execute: o.execute !== false, run, stateFile: sf });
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
    assert.strictEqual(sets().filter((c) => /sdp\[sdp-id=100\]\/sr-isis --update-value true/.test(c)).length, 2, 'forceClean riporta anche gli SDP su sr-isis');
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
      const html = await fetch(base + '/').then((r) => r.text());
      assert(html.includes('/api/config') && html.includes('/api/history') && !/\bL13\b|S-VIDEO|CORE-A|AGG-N\b|SUB-1\b/.test(html), 'la pagina contiene ID della vecchia topologia');
    } finally { srv.kill(); }
  });
  // ---- aumento di latenza tra due router ---------------------------------------------------------
  await t('latenza L3 +12 ms: link su e senza errori, solo la teleprotezione sfora lo SLA; allarmi DELAY_HIGH e SLA_BREACH, nessun link down', async () => {
    const s = sc('latency'), lab = new Lab(cfg); lab.inject(s.type, s.target, s.params);
    const tp = svcOf(lab, 'S-TP'), scada = svcOf(lab, 'S-SCADA'), l3 = lab.sim.view().links.find((x) => x.id === 'L3');
    assert(l3.up && l3.err < 20 && l3.rx > -10, 'il link è sano'); assert(l3.owdMs - l3.baseDelayMs > 11.9, `owd ${l3.owdMs}`);
    assert(tp.latency > tp.sla && tp.violations.some((v) => v.type === 'LATENCY') && tp.protected, `S-TP ${tp.latency} ms`); assert(!scada.violations.length, 'SCADA ha SLA 50 ms');
    const act = lab.sim.view().alarms.filter((a) => a.state === 'active').map((a) => a.type).sort(); assert.deepStrictEqual(act, ['DELAY_HIGH', 'SLA_BREACH']);
    assert(lab.sim.view().alarms.find((a) => a.type === 'DELAY_HIGH').root, 'DELAY_HIGH è un segnale di partenza');
    assert.deepStrictEqual(lab.sim.view().faults, [{ type: 'latency_up', target: 'L3', ms: 12 }]);
    lab.clear('latency_up', 'L3'); assert.strictEqual(svcOf(lab, 'S-TP').violations.length, 0); assert.strictEqual(lab.sim.view().faults.length, 0);
  });
  await t('latenza: l\'agente porta l\'SDP della teleprotezione sull\'LSP pre-configurato (backup, principale escluso), SLA rispettato e ancora protetta', async () => {
    const s = sc('latency'), lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject(s.type, s.target, s.params); await drain(lab, 80);
    assert.strictEqual(lab.agent.incidents.length, 1); const inc = lab.agent.incidents[0]; assert.strictEqual(inc.kind, 'latency'); assert.strictEqual(inc.status, 'resolved');
    assert.deepStrictEqual(lab.sim.s.metricOv, {}, 'la metrica IS-IS non si tocca: basta l\'LSP'); assert.deepStrictEqual(lab.sim.s.sdp['S-TP'], { transport: 'lsp', path: 'secondary', lsp: 'LSP-TP' });
    const ch = lab.sim.s.changes[0]; assert.strictEqual(ch.type, 'set_sdp_transport'); assert.strictEqual(ch.from, 'sr-isis'); const tp = svcOf(lab, 'S-TP');
    assert.strictEqual(tp.transport, 'lsp'); assert.deepStrictEqual(tp.lspName, ['to-ACCESS1-3 (backup)', 'TO-ACCESS1-1 (backup)']);
    assert.deepStrictEqual(tp.links, ['L5', 'L7', 'L6']); assert(tp.latency <= tp.sla && tp.protected && !tp.violations.length, `S-TP ${tp.latency} ms`); assert.strictEqual(tp.disruptionMs, 0, 'spostamento pianificato, senza interruzione');
    const tw = inc.steps.find((x) => x.phase === 'twin'); assert(tw.twin.resolved.some((v) => v.svc === 'S-TP' && v.type === 'LATENCY') && tw.twin.newViolations.length === 0 && tw.twin.critDelta[0].delta < -10, JSON.stringify(tw.twin));
    assert(inc.steps.some((x) => x.title === 'Causa radice' && /ritardo one-way/.test(x.detail) && /S-TP/.test(x.detail) && /sr-isis/.test(x.detail)));
    assert(inc.steps.some((x) => x.title === 'Contesto dall\'ontologia' && /LSP pre-configurati/.test(x.detail) && x.calls.some((c) => c.name === 'list_lsps')), 'inventario LSP');
    const pl = inc.steps.find((x) => x.phase === 'plan'); assert(/principale[^;]*non risolve/.test(pl.detail) && /backup[^;]*risolve/.test(pl.detail) && pl.calls.length === 2, pl.detail);
    assert.strictEqual(lab.agent.incidents.length, 1, 'nessun secondo incidente a guasto ancora presente');
  });
  await t('latenza: con autonomia «proponi» attende l\'approvazione; «osserva» non agisce; senza servizi critici sul link nessun re-route', async () => {
    const s = sc('latency'); let lab = new Lab(cfg); lab.inject(s.type, s.target, s.params); await drain(lab, 60);
    assert.strictEqual(lab.agent.active.status, 'awaiting_approval'); assert.strictEqual(lab.sim.s.changes.length, 0); assert.strictEqual(svcOf(lab, 'S-TP').links.join(), 'L3,L4'); assert.strictEqual(svcOf(lab, 'S-TP').transport, 'sr-isis');
    lab = new Lab(cfg); lab.agent.setAutonomy('observe'); lab.inject(s.type, s.target, s.params); await drain(lab, 60);
    assert.strictEqual(lab.agent.incidents[0].status, 'escalated'); assert.strictEqual(lab.sim.s.changes.length, 0);
    lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('latency_up', 'L1', { ms: 12 }); await drain(lab, 60);   // L1 non porta la teleprotezione
    assert.strictEqual(lab.sim.s.changes.length, 0, 'nessun change inutile'); assert(!lab.sim.cur.violations.length);
  });
  await t('driver reale: il ritardo diventa netem delay su entrambe le porte (+12 ms per verso), clear lo toglie; insieme alla perdita si combinano', async () => {
    const { drv, lab, calls } = mkDrv(); await drv.init(); lab.inject('latency_up', 'L3', { ms: 12 }); await drv.idle();
    const nd = calls.filter((c) => c.includes('netem') && c.includes('delay')); assert.strictEqual(nd.length, 2, nd.join('\n'));
    assert(nd.every((c) => c[c.indexOf('delay') + 1] === '12ms' && c.includes('4242')) && nd.some((c) => c.includes('e1-1-c1-1')));
    assert.strictEqual(drv.status().active.netem, 2);
    lab.inject('link_degrade', 'L3'); await drv.idle(); assert(calls.some((c) => c.includes('delay') && c.includes('loss')), 'ritardo e perdita insieme');
    lab.clear('link_degrade', 'L3'); lab.clear('latency_up', 'L3'); await drv.idle(); assert.strictEqual(drv.status().active.netem, 0); assert(calls.some((c) => c.includes('del') && c.includes('qdisc')));
  });
  await t('Claude: sul ritardo propone la metrica sul link lento, il twin mostra la latenza della teleprotezione prima/dopo, l\'azione passa dall\'approvazione', async () => {
    const log = [], lab = brainLab([
      turn('Controllo i link.', use('a', 'get_topology', {})),
      turn('Verifico il re-route sul twin.', use('b', 'simulate_change', { actions: [metric500] })),
      turn('Propongo il re-route.', use('c', 'apply_change', { action: metric500 })),
      turn('Verifico.', use('d', 'get_topology', {})),
      fin('resolved')], 'propose', log);
    const s = sc('latency'); lab.inject(s.type, s.target, s.params);
    await pump(lab, () => lab.agent.active && lab.agent.active.status === 'awaiting_approval');
    const topo = JSON.parse(log[1].last.content.find((c) => c.tool_use_id === 'a').content); const l3 = topo.links.find((x) => x.id === 'L3');
    assert(l3.owd_ms > l3.base_owd_ms + 10, 'Claude vede il ritardo del link'); assert(topo.services.find((x) => x.id === 'S-TP').latency_ms > 8);
    const sim = JSON.parse(log[2].last.content.find((c) => c.tool_use_id === 'b').content); assert(sim.critDelta[0].after < sim.critDelta[0].before && sim.newViolations.length === 0);
    assert.strictEqual(agentChanges(lab).length, 0); assert(lab.agent.approve('prova')); await pump(lab, () => closed(lab));
    assert.strictEqual(lab.agent.incidents[0].status, 'resolved'); assert.strictEqual(lab.sim.metric(lab.sim.links.L3), 500); assert(svcOf(lab, 'S-TP').latency <= 8);
    assert(/owd_ms/.test(require('../lib/brain').systemPrompt(lab.sim.cfg)), 'il prompt di sistema spiega il caso');
  });
  // ---- SDP su LSP pre-configurato ------------------------------------------------------------------
  const sdpAct = (path) => ({ type: 'set_sdp_transport', service: 'S-TP', transport: 'lsp', lsp: 'LSP-TP', path });
  await t('LSP: legando l\'SDP al percorso principale il ritardo resta (passa da ACCESS1-2); il backup lo evita; senza guasto l\'SDP su LSP non peggiora nulla', async () => {
    const lab = new Lab(cfg), s = sc('latency'); lab.inject(s.type, s.target, s.params);
    const p = lab.callTool('simulate_change', { actions: [sdpAct('primary')] }), b = lab.callTool('simulate_change', { actions: [sdpAct('secondary')] });
    assert(p.resolved.length === 0 && p.critDelta[0].after > 8, JSON.stringify(p.critDelta)); assert(b.resolved.length === 1 && b.critDelta[0].after < 2 && !b.newViolations.length, JSON.stringify(b.critDelta));
    const lab2 = new Lab(cfg); lab2.sim.applyChange(sdpAct('primary'), 'op'); assert.deepStrictEqual(svcOf(lab2, 'S-TP').links, ['L3', 'L4'], 'a riposo il principale coincide con l\'IGP');
    const lt = lab.callTool('list_lsps', {}); assert.strictEqual(lt[0].binding.transport, 'sr-isis'); assert(lt[0].ends[1].paths.find((x) => x.role === 'secondary' && !x.configured), 'il backup di ritorno è segnato «da creare»');
    assert(lt[0].ends[0].paths.find((x) => x.role === 'primary').latency_ms > 12, 'il principale passa dal link lento');
  });
  await t('LSP: se il percorso dell\'LSP cade, con «principale» subentra lo standby; con «backup» e link giù l\'SDP è giù (nessun ripiego sull\'IGP)', async () => {
    let lab = new Lab(cfg); lab.sim.applyChange(sdpAct('primary'), 'op'); lab.inject('node_down', 'ACCESS1-2');   // l'hop del principale non esiste più
    assert(svcOf(lab, 'S-TP').up && svcOf(lab, 'S-TP').links.join() === 'L5,L7,L6', 'standby subentrato');
    lab = new Lab(cfg); lab.sim.applyChange(sdpAct('secondary'), 'op'); lab.inject('node_down', 'SR1-ACC1');
    assert(!svcOf(lab, 'S-TP').up, 'LSP backup senza percorso: SDP giù'); assert(lab.sim.view().alarms.some((a) => a.type === 'SERVICE_DOWN'));
  });
  await t('LSP: rollback ripristina sr-isis; guardrail bloccano LSP o percorso inesistente; nessun LSP → il servizio SCADA non è legabile', async () => {
    const lab = new Lab(cfg), rec = lab.sim.applyChange(sdpAct('secondary'), 'agent'); assert.strictEqual(rec.to, 'lsp LSP-TP (secondary)');
    lab.sim.applyChange({ type: 'rollback_change', change_id: rec.id }, 'agent'); assert.strictEqual(svcOf(lab, 'S-TP').transport, 'sr-isis'); assert.deepStrictEqual(lab.sim.s.sdp, {});
    assert(!lab.callTool('check_guardrails', { action: { ...sdpAct('terziario') } }).ok, 'percorso inesistente');
    assert(!lab.callTool('check_guardrails', { action: { type: 'set_sdp_transport', service: 'S-SCADA', transport: 'lsp', path: 'primary' } }).ok, 'SCADA non ha LSP');
    assert.strictEqual(lab.callTool('apply_change', { action: { type: 'set_sdp_transport', service: 'S-SCADA', transport: 'lsp' }, approved: true }).status, 'blocked_by_guardrails');
    assert(lab.callTool('check_guardrails', { action: sdpAct('secondary') }).ok);
  });
  await t('latenza senza LSP configurati: l\'agente ripiega sulla metrica IS-IS (come prima)', async () => {
    const c = JSON.parse(JSON.stringify(cfg)); delete c.lsps; const lab = new Lab(c); lab.agent.setAutonomy('auto'); lab.inject('latency_up', 'L3', { ms: 12 }); await drain(lab, 80);
    assert.strictEqual(lab.agent.incidents[0].status, 'resolved'); assert.strictEqual(lab.sim.s.metricOv.L3, 500); assert.deepStrictEqual(lab.sim.s.sdp, {});
  });
  await t('latenza su L4 (l\'altro link dell\'anello): stesso rimedio, il backup via SR1-ACC1/SR1-ACC2 evita entrambi', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('latency_up', 'L4', { ms: 12 }); await drain(lab, 80);
    assert.strictEqual(lab.agent.incidents[0].status, 'resolved'); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary'); assert(svcOf(lab, 'S-TP').latency <= 8);
  });
  await t('driver reale: SDP→LSP legato sui due router via gNMI (lsp + primario spento dove c\'è il backup + sr-isis false), rollback ripristina tutto', async () => {
    const { drv, lab, sets } = mkDrv(); await drv.init(); lab.inject('latency_up', 'L3', { ms: 12 }); const rec = lab.sim.applyChange(sdpAct('secondary'), 'agent'); lab.sync(); await drv.idle();
    const a1 = sets().filter((c) => c.includes(`${mgmt('ACCESS1-1')}:57400`)), a3 = sets().filter((c) => c.includes(`${mgmt('ACCESS1-3')}:57400`));
    assert(a1.some((c) => /lsp\[lsp-name=to-ACCESS1-3\]\/lsp-name/.test(c)) && a1.some((c) => /lsp\[lsp-name=to-ACCESS1-3\]\/primary\[path-name=to-ACCESS1-3\]\/admin-state --update-value disable/.test(c)) && a1.some((c) => /sdp\[sdp-id=100\]\/sr-isis --update-value false/.test(c)), a1.join('\n'));
    assert(a3.some((c) => /lsp\[lsp-name=TO-ACCESS1-1\]\/lsp-name/.test(c)) && a3.some((c) => /sr-isis --update-value false/.test(c)), 'ritorno legato'); assert(!a3.some((c) => /primary\[path-name/.test(c)), 'il backup di ritorno non esiste sul lab: il principale non si spegne');
    assert(drv.status().log.some((x) => !x.ok && /backup non configurato/.test(x.detail)), 'segnalato'); assert.strictEqual(drv.status().active.sdp, 2);
    lab.sim.applyChange({ type: 'rollback_change', change_id: rec.id }, 'agent'); lab.sync(); await drv.idle();
    assert(sets().filter((c) => /sr-isis --update-value true/.test(c)).length === 2 && sets().some((c) => /primary\[path-name=to-ACCESS1-3\]\/admin-state --update-value enable/.test(c)) && sets().filter((c) => /--delete \S*lsp\[lsp-name=/.test(c)).length === 2);
    assert.strictEqual(drv.status().active.sdp, 0);
  });
  await t('driver reale: legame SDP→LSP in UNA sola richiesta atomica (sr-isis false + lsp); se il router lo rifiuta sr-isis torna true e il principale non si spegne', async () => {
    let { drv, lab, calls, sets } = mkDrv(); await drv.init(); lab.sim.applyChange(sdpAct('secondary'), 'agent'); lab.sync(); await drv.idle();
    const one = sets().filter((c) => /sr-isis --update-value false/.test(c) && /lsp\[lsp-name=to-ACCESS1-3\]\/lsp-name/.test(c)); assert.strictEqual(one.length, 1, 'sr-isis false e lsp nella stessa richiesta');
    assert(!sets().some((c) => /sr-isis --update-value false/.test(c) && !/lsp-name/.test(c)), 'mai sr-isis false da solo');
    const failing = (cmd, args) => /lsp\[lsp-name=[^\]]+\]\/lsp-name/.test(args.join(' '));      // il router rifiuta il legame
    const m = mkDrv({ failWhen: failing }); await m.drv.init(); m.lab.sim.applyChange(sdpAct('secondary'), 'agent'); m.lab.sync(); await m.drv.idle();
    assert(m.sets().some((c) => /sr-isis --update-value true/.test(c)), 'sr-isis ripristinato'); assert(!m.sets().some((c) => /primary\[path-name=[^\]]+\]\/admin-state --update-value disable/.test(c)), 'principale non toccato');
    assert.strictEqual(m.drv.status().active.sdp, 0); assert(m.drv.status().log.some((x) => !x.ok && /SDP invariato/.test(x.detail)), 'errore segnalato');
  });
  await t('Claude: sul ritardo legge list_lsps, prova entrambi i percorsi sul twin e propone l\'SDP sul backup; l\'azione passa dall\'approvazione', async () => {
    const log = [], lab = brainLab([
      turn('Elenco gli LSP.', use('a', 'list_lsps', {})),
      turn('Provo il principale.', use('b', 'simulate_change', { actions: [sdpAct('primary')] })),
      turn('Provo il backup.', use('c', 'simulate_change', { actions: [sdpAct('secondary')] })),
      turn('Propongo il backup.', use('d', 'apply_change', { action: sdpAct('secondary') })),
      turn('Verifico.', use('e', 'get_topology', {})),
      fin('resolved')], 'propose', log);
    const s = sc('latency'); lab.inject(s.type, s.target, s.params); await pump(lab, () => lab.agent.active && lab.agent.active.status === 'awaiting_approval');
    const ls = JSON.parse(log[1].last.content.find((c) => c.tool_use_id === 'a').content); assert.strictEqual(ls[0].binding.transport, 'sr-isis');
    assert.strictEqual(lab.sim.s.changes.length, 0, 'nulla prima dell\'approvazione'); assert(lab.agent.approve('prova')); await pump(lab, () => closed(lab));
    assert.strictEqual(lab.agent.incidents[0].status, 'resolved'); assert.strictEqual(lab.sim.s.sdp['S-TP'].path, 'secondary'); assert(svcOf(lab, 'S-TP').latency <= 8);
    assert(/list_lsps/.test(require('../lib/brain').systemPrompt(lab.sim.cfg)));
  });
  // ---- tunnel/LSP attivi e cambi di percorso -----------------------------------------------------
  await t('tunnel: a riposo S-TP segue sr-isis (LSP disponibili ma non in uso), nessun cambio registrato; S-SCADA ha l\'auto-bind', async () => {
    const lab = new Lab(cfg), v = lab.sim.view(), tp = v.services.find((x) => x.id === 'S-TP'), sc2 = v.services.find((x) => x.id === 'S-SCADA');
    assert.deepStrictEqual(v.pathChanges, []); assert.strictEqual(tp.tunnel.type, 'sr-isis'); assert.deepStrictEqual(tp.tunnel.spare, ['to-ACCESS1-3', 'TO-ACCESS1-1']);
    assert.deepStrictEqual(tp.tunnel.ends[0].nodes, ['ACCESS1-1', 'ACCESS1-2', 'ACCESS1-3']); assert(/auto-bind/.test(sc2.tunnel.binding) && !sc2.tunnel.spare.length);
  });
  await t('cambi di percorso: taglio fibra → «guasto/TI-LFA» con percorso prima e dopo; ripristino → «riconvergenza»', async () => {
    const lab = new Lab(cfg); lab.inject('link_down', 'L4'); let c = lab.sim.view().pathChanges.find((x) => x.svc === 'S-TP');
    assert(c && c.cause.kind === 'guasto' && /TI-LFA/.test(c.cause.text)); assert.deepStrictEqual(c.from.nodes, ['ACCESS1-1', 'ACCESS1-2', 'ACCESS1-3']); assert.deepStrictEqual(c.to.nodes, ['ACCESS1-1', 'SR1-ACC1', 'SR1-ACC2', 'ACCESS1-3']);
    lab.clear('link_down', 'L4'); c = lab.sim.view().pathChanges[0]; assert.strictEqual(c.svc, 'S-TP'); assert.deepStrictEqual(c.to.nodes, ['ACCESS1-1', 'ACCESS1-2', 'ACCESS1-3']);
  });
  await t('cambi di percorso: l\'agente porta S-TP su LSP → un cambio con causa il change, SDP sr-isis→LSP e latenza 13,3→1,45 ms; il rollback lo registra di nuovo', async () => {
    const lab = new Lab(cfg); lab.agent.setAutonomy('auto'); lab.inject('latency_up', 'L3', { ms: 12 }); await drain(lab, 80);
    const v = lab.sim.view(), c = v.pathChanges.find((x) => x.svc === 'S-TP'), tp = v.services.find((x) => x.id === 'S-TP');
    assert(c && c.cause.kind === 'change' && /CHG-001 \(agent\): SDP → lsp LSP-TP \(secondary\)/.test(c.cause.text), JSON.stringify(c && c.cause));
    assert.strictEqual(c.from.transport, 'sr-isis'); assert.strictEqual(c.to.transport, 'lsp'); assert.deepStrictEqual(c.to.lsp.map((x) => x.role), ['secondary', 'secondary']); assert.strictEqual(c.latencyBefore, 13.3); assert.strictEqual(c.latency, 1.45);
    assert.strictEqual(tp.tunnel.type, 'lsp'); assert.deepStrictEqual(tp.tunnel.ends.map((e) => e.lsp), ['to-ACCESS1-3', 'TO-ACCESS1-1']); assert.deepStrictEqual(tp.tunnel.ends[0].nodes, ['ACCESS1-1', 'SR1-ACC1', 'SR1-ACC2', 'ACCESS1-3']);
    lab.sim.applyChange({ type: 'rollback_change', change_id: 'CHG-001' }, 'op'); const r = lab.sim.view().pathChanges[0]; assert(r.cause.kind === 'change' && /rollback di CHG-001/.test(r.cause.text) && r.to.transport === 'sr-isis');
  });
  await t('cambi di percorso: legare l\'SDP al principale (stessi link dell\'IGP) viene registrato lo stesso, perché cambia il tunnel', async () => {
    const lab = new Lab(cfg); lab.sim.applyChange(sdpAct('primary'), 'operator'); const c = lab.sim.view().pathChanges[0];
    assert(c && c.svc === 'S-TP' && c.from.transport === 'sr-isis' && c.to.transport === 'lsp' && c.to.lsp[0].role === 'primary'); assert.deepStrictEqual(c.from.nodes, c.to.nodes);
  });
  for (const [n, r] of results) console.log((r === 'OK' ? '✔' : '✘'), n, r === 'OK' ? '' : r);
  console.log(`\n${results.filter((r) => r[1] === 'OK').length}/${results.length} test superati`);
})();

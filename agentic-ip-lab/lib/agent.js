'use strict';
// Agente deterministico: macchina a stati che implementa il ciclo di controllo del white paper
// (rileva → correla → arricchisci con l'ontologia → impatto → causa radice → piano → prova sul twin → guardrail →
//  approvazione → applica → verifica → chiudi, con rollback ed escalation).
// Nessun LLM è necessario: un LLM opzionale può solo riformulare la spiegazione (lib/llm.js).
const llm = require('./llm');
const brain = require('./brain');
const PRIO = { bad_change: 0, node_down: 1, link_down: 2, latency: 3, jitter: 3, degradation: 4, congestion: 5 };

class Agent {
  constructor({ lab, cfg }) {
    this.lab = lab; this.cfg = cfg; this.autonomy = cfg.agent.defaultAutonomy;
    this.incidents = []; this.active = null; this.handled = new Set(); this.seq = 0; this.enabled = true;
    this.reverts = [];   // change dell'agente da annullare quando il guasto che li ha motivati è stato riparato
    this.brain = 'deterministic'; this.brainError = null;   // 'claude': un modello decide gli strumenti da chiamare (lib/brain.js)
  }
  get sim() { return this.lab.sim; }
  call(name, args) { return this.lab.callTool(name, args, 'agent', { autonomy: this.autonomy }); }

  // ---------- rilevazione ----------
  issues() {
    const sim = this.sim, th = sim.cfg.thresholds, ag = this.cfg.agent, out = [];
    const adm = sim.s.changes.filter((c) => c.type === 'admin_down_link' && !c.rolledBack);
    for (const l of sim.cfg.links) {
      const t = sim.tel[l.id], deg = sim.s.degr[l.id];
      const a = adm.find((c) => c.link === l.id);
      if (a) { out.push({ key: `bad_change:${l.id}`, kind: 'bad_change', link: l.id, change: a }); continue; }
      if (sim.s.linkDown[l.id] && !sim.s.nodeDown[l.a] && !sim.s.nodeDown[l.b]) {
        if (deg && sim.s.changes.some((c) => c.by === 'agent' && !c.rolledBack && (c.link === l.id || c.type === 'set_sdp_transport'))) continue; // già drenato dall'agente (metrica o LSP di standby)
        out.push({ key: `link_down:${l.id}`, kind: 'link_down', link: l.id }); continue;
      }
      if (t.up && t.owd - l.delay > (th.latencyMs || 2)) out.push({ key: `latency:${l.id}`, kind: 'latency', link: l.id });
      else if (t.up && t.jit - (l.jitter || 0.05) > (th.jitterMs || 1)) out.push({ key: `jitter:${l.id}`, kind: 'jitter', link: l.id });
      else if (t.up && (t.rx < th.rxBaseline - ag.rxDropTriggerDb || t.err > ag.errTrigger)) out.push({ key: `degradation:${l.id}`, kind: 'degradation', link: l.id });
      else if (t.up && t.util > th.util) out.push({ key: `congestion:${l.id}`, kind: 'congestion', link: l.id });
    }
    for (const n of sim.cfg.nodes) if (sim.s.nodeDown[n.id]) out.push({ key: `node_down:${n.id}`, kind: 'node_down', node: n.id });
    return out;
  }

  onTick() {
    if (!this.enabled) return;
    const iss = this.issues(), keys = new Set(iss.map((i) => i.key));
    for (const k of [...this.handled]) if (!keys.has(k)) this.handled.delete(k);
    if (this.active) { if (this.active.waitTicks > 0) this.active.waitTicks--; return; }
    const cand = iss.filter((i) => !this.handled.has(i.key)).sort((a, b) => PRIO[a.kind] - PRIO[b.kind])[0];
    if (cand) this.open(cand); else this.checkReverts();
  }

  // ---------- ripristino dopo la riparazione ----------
  // Un change dell'agente (SDP sullo standby, metrica, limite di banda) serve finché dura il guasto. Quando il guasto è riparato e resta tale per
  // `agent.revertAfterTicks` secondi, l'agente apre un incidente di ripristino e annulla il change (rollback), passando da twin, guardrail e
  // approvazione come ogni altra azione. In «osserva» non agisce, quindi non c'è nulla da annullare.
  trackRevert(inc) {
    const ch = inc.ctx.change, k = inc.kind, el = inc.issue.link;
    if (!ch || ch.type === 'rollback_change' || k === 'revert') return;
    const fault = k === 'degradation' ? { types: ['link_degrade'], target: el } : k === 'latency' ? { types: ['latency_up'], target: el }
      : k === 'jitter' ? { types: ['jitter_up'], target: el } : k === 'congestion' ? { types: ['congestion'], target: ch.service } : null;
    if (fault) this.reverts.push({ changeId: ch.id, fault, calm: 0, title: inc.title });
  }
  checkReverts() {
    if (!this.reverts.length || this.autonomy === 'observe') return;
    const faults = this.sim.faults(), need = this.cfg.agent.revertAfterTicks ?? 3;
    for (const r of [...this.reverts]) {
      const ch = this.sim.s.changes.find((c) => c.id === r.changeId);
      if (!ch || ch.rolledBack) { this.reverts = this.reverts.filter((x) => x !== r); continue; }
      if (faults.some((f) => r.fault.types.some((t) => f.type.startsWith(t)) && f.target === r.fault.target)) { r.calm = 0; continue; }
      if (++r.calm < need) continue;
      this.reverts = this.reverts.filter((x) => x !== r);
      this.open({ key: `revert:${ch.id}`, kind: 'revert', link: ch.link, change: ch, origin: r.title }); return;
    }
  }

  open(issue) {
    const sim = this.sim, inc = {
      id: `AGT-${String(++this.seq).padStart(3, '0')}`, issue, kind: issue.kind, t0: sim.s.t, status: 'running', autonomy: this.autonomy,
      steps: [], queue: [], waitTicks: 0, ctx: {}, title: ''
    };
    inc.brain = this.brain;
    const rv = issue.kind === 'revert';
    if (rv) inc.brain = 'deterministic';
    const q = rv ? ['detect', 'plan'] : this.brain === 'claude' ? ['detect', 'claude'] : ['detect', 'correlate', 'enrich', 'impact', 'rca', 'plan'];
    inc.queue = q; this.active = inc; this.incidents.push(inc); if (this.incidents.length > 12) this.incidents.shift();
    this.handled.add(issue.key); this.emit();
  }

  emit() { this.lab.emit('agent', this.view()); }
  addStep(inc, phase, title, detail, calls = [], extra = {}) {
    inc.steps.push({ n: inc.steps.length + 1, t: this.sim.s.t, phase, title, detail, calls, ...extra }); this.emit();
  }
  rec(name, args) { const r = this.call(name, args); return { call: { name, args, summary: summarize(name, r) }, result: r }; }

  // ---------- esecuzione di un passo ----------
  async advance() {
    const inc = this.active; if (!inc || inc.status === 'awaiting_approval' || inc.waitTicks > 0) return false;
    const phase = inc.queue.shift(); if (!phase) return false;
    await this['p_' + phase](inc);
    if (this.active === inc && !inc.queue.length && inc.status === 'running') this.finish(inc, 'resolved');
    return true;
  }

  // ---------- cervello Claude ----------
  // Ogni passo è UNA chiamata al modello: Claude risponde con un breve commento e gli strumenti che vuole usare; il codice li esegue
  // (tracciati come gli altri), gli restituisce i risultati e ripete. Twin, guardrail e autonomia li applica questo codice, non il modello.
  setBrain(mode) {
    if (!['deterministic', 'claude'].includes(mode)) throw new Error('cervello non valido');
    if (mode === 'claude') { const a = brain.availability(this.lab.llmClient); if (!a.ok) throw new Error('Claude non disponibile: ' + a.why); }
    this.brain = mode; this.brainError = null; this.emit();
  }
  llmClient() { return this.lab.llmClient ? this.lab.llmClient() : (this._client = this._client || brain.makeClient()); }

  async p_claude(inc) {
    const L = inc.llm = inc.llm || { messages: [{ role: 'user', content: brain.firstMessage(inc, this.autonomy, inc.ctx.rawAlarms) }], turns: 0, nudged: false, held: null, usage: { calls: 0, input: 0, output: 0, cached: 0 },
      system: brain.systemPrompt(this.sim.cfg), tools: brain.toolDefs(this.lab.tools) };
    inc.ctx.element = inc.ctx.element || inc.issue.link || inc.issue.node;
    if (L.turns >= brain.MAX_TURNS) return this.claudeGiveUp(inc, 'limite di passi raggiunto');
    let r;
    try {
      r = await this.llmClient().messages.create({ model: brain.model(), max_tokens: 8000, system: L.system, tools: L.tools, messages: L.messages,
        thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: brain.effort() } }, { timeout: 90000 });
    } catch (e) { return this.claudeGiveUp(inc, e.status ? `errore API ${e.status}: ${e.message}` : e.message); }
    L.turns++;
    const us = r.usage || {}, step = { input: (us.input_tokens || 0) + (us.cache_creation_input_tokens || 0), output: us.output_tokens || 0, cached: us.cache_read_input_tokens || 0 };
    L.usage.calls++; L.usage.input += step.input; L.usage.output += step.output; L.usage.cached += step.cached;
    if (r.stop_reason === 'refusal' || r.stop_reason === 'max_tokens') return this.claudeGiveUp(inc, r.stop_reason === 'refusal' ? 'richiesta rifiutata dal modello' : 'risposta troncata');
    L.messages.push({ role: 'assistant', content: r.content });
    const text = r.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
    const think = r.content.filter((b) => b.type === 'thinking' && b.thinking).map((b) => b.thinking).join(' ').trim();
    const uses = r.content.filter((b) => b.type === 'tool_use'), source = `Claude · ${brain.model()}`;
    if (!uses.length) {
      if (r.stop_reason === 'pause_turn') { inc.queue.push('claude'); return; }
      if (L.nudged) return this.claudeGiveUp(inc, 'il modello non ha chiuso con finish_incident');
      L.nudged = true; L.messages.push({ role: 'user', content: 'Concludi chiamando finish_incident (outcome, root_cause, summary).' });
      this.addStep(inc, 'rca', 'Analisi', text || think || '(nessun commento)', [], { source, tokens: step }); inc.queue.push('claude'); return;
    }
    const calls = [], results = [], extra = {}; let phase = null, finish = null, held = null;
    for (const u of uses) {
      phase = phase || brain.PHASE[u.name] || 'rca';
      if (u.name === 'finish_incident') { finish = u.input || {}; continue; }
      let res, err = false;
      try {
        if (u.name === 'apply_change') {
          const x = this.llmApply(inc, u.input || {}, calls, extra);
          if (x.pending) { held = u; continue; }
          res = x.result;
        } else { const rr = this.rec(u.name, u.input || {}); calls.push(rr.call); res = brain.compact(u.name, rr.result); }
      } catch (e) { res = { error: e.message }; err = true; calls.push({ name: u.name, args: u.input, summary: 'errore' }); }
      results.push({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(res), is_error: err });
    }
    if (finish) {
      const o = finish.outcome === 'resolved' ? 'resolved' : 'escalate';
      inc.ctx.rca = String(finish.root_cause || ''); inc.ctx.noAction = !inc.ctx.change;
      const still = this.issues().some((i) => i.key === inc.issue.key);
      inc.ctx.escalate = o === 'escalate' || (!inc.ctx.change && (still || !!inc.ctx.proposalOnly));
      if (inc.ctx.proposalOnly && !inc.ctx.change) inc.ctx.rca += ` Proposta non applicata (autonomia «osserva»): ${JSON.stringify(inc.ctx.proposalOnly)}.`;
      inc.ctx.action = inc.ctx.action || { type: 'nessuna', note: 'la protezione esistente ha messo in sicurezza i servizi' };
      inc.queue = ['verify', 'close'];
      this.addStep(inc, 'close', 'Conclusione', `${text ? text + ' ' : ''}Causa radice: ${finish.root_cause}. ${finish.summary}`, calls, { source, thinking: think || undefined, tokens: step, ...extra });
      return;
    }
    this.addStep(inc, phase, brain.TITLE[phase] || 'Analisi', text || think || '(nessun commento)', calls, { source, thinking: text && think ? think : undefined, tokens: step, ...extra });
    if (held) {
      inc.llm.held = { id: held.id, action: held.input.action, results };
      inc.status = 'awaiting_approval'; inc.proposal = held.input.action; inc.queue = ['claude_apply', 'claude'];
      this.addStep(inc, 'approval', 'In attesa di approvazione', 'Azione proposta da Claude, provata sul twin e conforme ai guardrail. Un operatore deve approvare o rifiutare: Claude non può approvare da solo.', [], { source: 'agente' });
      return;
    }
    L.messages.push({ role: 'user', content: results }); inc.queue.push('claude');
  }

  // L'azione proposta da Claude passa SEMPRE da twin e guardrail, valutati qui; poi dal livello di autonomia.
  llmApply(inc, input, calls, extra) {
    const action = input.action;
    if (!action || !action.type) return { result: { error: 'azione mancante o senza «type»' } };
    const tw = this.rec('simulate_change', { actions: [action] }), g = this.rec('check_guardrails', { action });
    calls.push(tw.call, g.call); inc.ctx.twin = tw.result; inc.ctx.action = action; inc.ctx.guard = g.result;
    extra.twin = { rerouted: tw.result.rerouted, newViolations: tw.result.newViolations, resolved: tw.result.resolved, critDelta: tw.result.critDelta, maxUtilBefore: tw.result.maxUtilBefore, maxUtilAfter: tw.result.maxUtilAfter };
    extra.guard = g.result;
    if (!g.result.ok) { inc.ctx.blockedAction = action; return { result: { status: 'blocked_by_guardrails', failed: g.result.checks.filter((c) => !c.ok) } }; }
    if (this.autonomy === 'observe') { inc.ctx.proposalOnly = action; return { result: { status: 'observe_only', message: 'Autonomia «osserva»: la proposta è registrata nel ticket, non viene applicata.' } }; }
    if (this.autonomy === 'propose') return { pending: true };
    const a = this.rec('apply_change', { action, approved: true, by: 'agent' }); calls.push(a.call);
    if (a.result.status !== 'applied') return { result: { status: a.result.status } };
    inc.ctx.change = a.result.change; inc.waitTicks = this.cfg.agent.verifyTicks;
    return { result: { status: 'applied', change: a.result.change.id, note: 'applicato in autonomia «auto»; gli effetti si vedono tra qualche secondo' } };
  }

  p_claude_apply(inc) {
    const L = inc.llm, h = L.held; L.held = null;
    const a = this.rec('apply_change', { action: h.action, approved: true, by: 'agent' }), x = a.result; let res;
    if (x.status === 'applied') {
      inc.ctx.change = x.change; inc.waitTicks = this.cfg.agent.verifyTicks;
      res = { status: 'applied', change: x.change.id, note: `approvato da ${inc.approvedBy || 'operatore'} e applicato; gli effetti si vedono tra qualche secondo` };
      this.addStep(inc, 'apply', 'Applicazione', `Change ${x.change.id} applicato dopo l'approvazione (tracciato e reversibile).`, [a.call], { source: 'agente' });
    } else {
      res = { status: x.status };
      this.addStep(inc, 'apply', 'Applicazione fallita', `Esito: ${x.status}.`, [a.call], { source: 'agente' });
    }
    h.results.push({ type: 'tool_result', tool_use_id: h.id, content: JSON.stringify(res) });
    L.messages.push({ role: 'user', content: h.results });
  }

  // Errore, rifiuto o limite di passi: l'incidente non resta appeso. Senza change applicati si torna al ragionamento deterministico.
  claudeGiveUp(inc, reason) {
    this.brainError = reason;
    if (inc.ctx.change) {
      inc.ctx.escalate = true; inc.ctx.rca = inc.ctx.rca || `Claude non ha concluso (${reason}).`; inc.queue = ['verify', 'close'];
      this.addStep(inc, 'verify', 'Cervello Claude interrotto', `${reason}. Un change è già applicato: lo verifico e passo la mano all'operatore.`, [], { source: 'agente' }); return;
    }
    this.brain = 'deterministic'; inc.brain = 'deterministic'; inc.llm = null;
    this.addStep(inc, 'rca', 'Claude non disponibile', `${reason}. Passo al ragionamento deterministico per questo incidente e per i prossimi (riattiva Claude dall'interfaccia).`, [], { source: 'agente' });
    inc.queue = ['correlate', 'enrich', 'impact', 'rca', 'plan']; this.emit();
  }

  // Token consumati da Claude su questo incidente (nessuno con il cervello deterministico).
  tokens(inc) {
    const u = inc.llm && inc.llm.usage; if (!u || !u.calls) return null;
    return { calls: u.calls, input: u.input, output: u.output, cached: u.cached, total: u.input + u.output + u.cached };
  }
  tokenNote(inc) {
    const k = this.tokens(inc); if (!k) return '';
    const n = (v) => v.toLocaleString('it-IT');
    return ` Token usati da Claude: ${n(k.total)} in ${k.calls} chiamate (${n(k.input)} in ingresso, ${n(k.output)} in uscita${k.cached ? `, ${n(k.cached)} letti dalla cache` : ''}).`;
  }

  p_detect(inc) {
    const sim = this.sim, raw = sim.s.alarms.filter((a) => a.state === 'active'), r = this.rec('get_alarms', {});
    const sig = { bad_change: 'link spento da un change dell\'operatore', link_down: 'link down', node_down: 'nodo irraggiungibile', revert: 'guasto riparato: il change dell\'agente non serve più', degradation: 'deriva anomala della telemetria ottica (nessun allarme di link down)', latency: 'ritardo one-way del link oltre la baseline (link su, nessun errore)', jitter: 'jitter del link oltre la soglia (link su, nessun errore)', congestion: 'utilizzo oltre soglia' }[inc.kind];
    inc.title = { revert: `Ripristino: annullo ${(inc.issue.change || {}).id} dopo la riparazione`, bad_change: `Change errato su ${inc.issue.link}`, link_down: `Link ${inc.issue.link} down`, node_down: `Nodo ${inc.issue.node} down`, degradation: `Degrado silenzioso su ${inc.issue.link}`, latency: `Aumento di latenza su ${inc.issue.link}`, jitter: `Aumento di jitter su ${inc.issue.link}`, congestion: `Congestione su ${inc.issue.link}` }[inc.kind];
    inc.severity = ['bad_change', 'node_down'].includes(inc.kind) ? 'major' : 'minor';
    if (inc.kind === 'revert') inc.ctx.rca = `${inc.issue.origin || 'Incidente precedente'}: il guasto è stato riparato e resta tale; il change ${inc.issue.change.id} (${inc.issue.change.type}) non serve più.`;
    const tk = this.call('open_ticket', { title: inc.title, severity: inc.severity, body: `Aperto dall'agente (${inc.id}). Segnale: ${sig}.` });
    inc.ticket = tk.id; inc.ctx.rawAlarms = raw.length;
    this.addStep(inc, 'detect', 'Rilevazione', `Segnale: ${sig}. Allarmi grezzi attivi: ${raw.length}. Aperto ticket ${tk.id}.`, [r.call, { name: 'open_ticket', args: { title: inc.title }, summary: tk.id }]);
  }

  p_correlate(inc) {
    const sim = this.sim, el = inc.issue.link || inc.issue.node, raw = sim.s.alarms.filter((a) => a.state === 'active');
    const adj = new Set(inc.issue.node ? Object.values(sim.links).filter((l) => l.a === el || l.b === el).map((l) => l.id) : []);
    const rel = raw.filter((a) => a.link === el || a.node === el || adj.has(a.link));
    const related = rel.length || (inc.kind === 'degradation' ? 0 : raw.length);
    const msg = inc.kind === 'jitter'
      ? `${raw.length} allarmi grezzi, nessuno di link down: ${el} è su e senza errori, ma il jitter è salito (${sim.tel[el].jit} ms contro ${sim.links[el].jitter || 0.05} ms di baseline). La teleprotezione è sensibile a delay e jitter.`
      : inc.kind === 'latency'
      ? `${raw.length} allarmi grezzi, ma nessuno di link down: ${el} è su e senza errori, è il ritardo one-way a essere salito (${sim.tel[el].owd} ms contro ${sim.links[el].delay} ms di baseline). L'IGP non lo vede.`
      : inc.kind === 'degradation'
      ? `${raw.length ? raw.length + ' allarmi grezzi' : 'Nessun allarme'}: il guasto è ancora silenzioso, l'agente lo vede dalla telemetria (RX ${sim.tel[el].rx} dBm, errori ${sim.tel[el].err}/s).`
      : `${related || raw.length} allarmi grezzi correlati in 1 incidente con un'unica causa candidata: ${el}.`;
    inc.ctx.element = el;
    this.addStep(inc, 'correlate', 'Correlazione', msg, [{ name: 'get_alarms', args: {}, summary: `${raw.length} attivi` }]);
  }

  p_enrich(inc) {
    const el = inc.ctx.element, r = this.rec('query_ontology', { id: el }), e = r.result;
    inc.ctx.entity = e;
    let txt;
    if (e.type === 'Link') {
      const carries = e.rel.filter((x) => x.rel === 'carries').map((x) => x.to), mod = e.rel.filter((x) => x.rel === 'modified_by').map((x) => x.to);
      txt = `Link ${el} (${e.attrs.a} ↔ ${e.attrs.b}, metrica ${e.attrs.metric}, ${e.attrs.bwMbps} Mbps) trasporta: ${carries.join(', ') || 'nessun servizio'}${mod.length ? `. Modificato da: ${mod.join(', ')}` : ''}.`;
    } else {
      const adj = e.rel.filter((x) => x.rel === 'adjacent_via').map((x) => x.to);
      txt = `Nodo ${el} (ruolo ${e.attrs.role}), adiacente tramite ${adj.join(', ')}.`;
    }
    const calls = [r.call];
    if (inc.kind === 'latency') {
      const lr = this.rec('list_lsps', {}), t = lr.result.map((x) => `${x.service}: SDP ${x.sdp} ${x.binding.transport === 'lsp' ? 'su LSP' : 'segue l\'IGP (sr-isis)'}; LSP ${x.ends.map((e) => `${e.lsp}@${e.node}`).join(' / ')}`);
      calls.push(lr.call); if (t.length) txt += ` LSP pre-configurati: ${t.join('; ')}.`;
    }
    this.addStep(inc, 'enrich', 'Contesto dall\'ontologia', txt, calls);
  }

  p_impact(inc) {
    const el = inc.ctx.element, r = this.rec('analyze_impact', { elements: [el] }), svcs = r.result.services;
    inc.ctx.impact = svcs;
    const lines = svcs.map((s) => `${s.id}${s.critical ? ' (CRITICO)' : ''}${s.role === 'backup' ? ` [${el} è nel suo percorso di backup]` : ''}: intento «${s.intent.text}» → ${s.up ? (s.protected ? 'ok, protetto' : 'ok ma NON protetto') : 'FUORI'}`);
    this.addStep(inc, 'impact', 'Impatto sui servizi', svcs.length ? lines.join(' · ') : 'Nessun servizio trasportato da questo elemento: impatto nullo.', [r.call]);
  }

  p_rca(inc) {
    const sim = this.sim, el = inc.ctx.element; let txt, calls = [];
    if (inc.kind === 'jitter') {
      const r = this.rec('get_telemetry', { link: el, last: 8 }), h = r.result; calls.push(r.call); const b = h[h.length - 1], fa = sim.fa();
      const hit = (inc.ctx.impact || []).filter((x) => x.critical && x.role !== 'backup').map((x) => { const e = sim.cur.svc[x.id]; return `${x.id} jitter ${e.jitter == null ? '—' : e.jitter.toFixed(2)} ms su SLA ${sim.services[x.id].jitterSla || '—'} ms`; });
      txt = `Causa probabile: jitter elevato su ${el} (${b ? b.jit : '?'} ms, baseline ${sim.links[el].jitter || 0.05} ms) con link su, RX ed errori normali: congestione a monte, buffer o tratta di trasporto instabile. La metrica IS-IS non lo vede. Il Flex-Algo ${fa.id} esclude i link oltre ${fa.maxJitterMs} ms (admin-group ${fa.excludeAdminGroup}).${hit.length ? ` Servizi critici colpiti: ${hit.join(', ')}.` : ''} Confidenza alta.`;
    } else if (inc.kind === 'latency') {
      const r = this.rec('get_telemetry', { link: el, last: 8 }), h = r.result; calls.push(r.call);
      const base = sim.links[el].delay, a = h[0], b = h[h.length - 1];
      const hit = (inc.ctx.impact || []).filter((x) => x.critical && x.role !== 'backup').map((x) => { const e = sim.cur.svc[x.id]; return `${x.id} ${e.latency == null ? '—' : e.latency.toFixed(1)} ms su SLA ${sim.services[x.id].sla} ms`; });
      txt = `Causa probabile: aumento di ritardo one-way su ${el} (${a && b && a.owd !== b.owd ? `${a.owd} → ${b.owd}` : (b ? b.owd : '?')} ms, baseline ${base} ms), con link su, RX e errori normali: non è un guasto ottico ma un problema di prestazioni (tratta in apparato di trasporto, protezione del circuito o buffer). La metrica IS-IS resta ${sim.metric(sim.links[el])} e l'IGP non vede il ritardo; l'SDP segue l'LSP, calcolato sul ritardo (Flex-Algo ${sim.fa().id}).${hit.length ? ` Servizi critici colpiti: ${hit.join(', ')}.` : ''} Confidenza alta.`;
    } else if (inc.kind === 'degradation') {
      const r = this.rec('get_telemetry', { link: el, last: 8 }), h = r.result; calls.push(r.call);
      const a = h[0], b = h[h.length - 1];
      txt = `Causa probabile: degrado ottico progressivo (SFP/fibra) su ${el}. RX ${a ? a.rx : '?'} → ${b ? b.rx : '?'} dBm, errori ${a ? a.err : '?'} → ${b ? b.err : '?'}/s. Tendenza: rottura entro pochi minuti. Confidenza alta.`;
    } else if (inc.kind === 'bad_change') {
      const r = this.rec('list_changes', {}); calls.push(r.call); const c = inc.issue.change;
      txt = `Correlazione con change: ${c.id} (${c.by}, t=${c.t}s) ha messo ${el} in admin-down («${c.note}»). Il link è spento per configurazione, non per un guasto fisico. Confidenza alta.`;
    } else if (inc.kind === 'link_down') txt = `Causa probabile: perdita fisica su ${el} (BFD e IS-IS down su entrambe le estremità, nessun change correlato). Serve intervento sul campo.`;
    else if (inc.kind === 'node_down') txt = `Causa probabile: nodo ${el} fuori servizio (tutte le adiacenze cadute insieme).`;
    else txt = `Causa probabile: picco di traffico su ${el}. Servizi non critici sul link contribuiscono al carico.`;
    inc.ctx.rca = txt;
    const llmCtx = { kind: inc.kind, element: el, evidence: txt, impact: inc.ctx.impact };
    return llm.explain(llmCtx, txt).then((x) => this.addStep(inc, 'rca', 'Causa radice', x.text, calls, { source: x.source }));
  }

  p_plan(inc) {
    const sim = this.sim, el = inc.ctx.element; let action = null, why;
    const critOn = () => (inc.ctx.impact || []).filter((x) => x.critical && x.role !== 'backup').map((x) => x.id);
    if (inc.kind === 'revert') {
      const c = inc.issue.change; action = { type: 'rollback_change', change_id: c.id, note: `ripristino: guasto riparato, annullo ${c.id}` };
      why = `Il guasto che aveva motivato ${c.id} (${c.type}${c.to !== undefined ? `, ${typeof c.to === 'object' ? JSON.stringify(c.to) : c.to}` : ''}) è stato riparato: annullo il change per riportare la rete alla configurazione di base (percorso primario dell'LSP riacceso, metrica o limite di banda ripristinati).`;
    } else if (inc.kind === 'degradation') {
      const crit = critOn(), lp = crit.length ? this.planLsp(inc, crit) : null;   // l'LSP segue il ritardo, non la metrica IS-IS: serve il percorso standby
      if (lp) { action = lp.action; why = lp.why; inc.ctx.planCalls = lp.calls; }
      else { action = { type: 'set_isis_metric', link: el, to: 500, note: `drenaggio preventivo traffico da ${el} (degrado ottico)` }; why = `Drenare il traffico da ${el} alzando la metrica IS-IS a 500 PRIMA che il link cada: i servizi si spostano senza interruzioni.`; }
    }
    else if (inc.kind === 'latency' || inc.kind === 'jitter') {
      const crit = critOn(), dyn = crit.find((id) => sim.isDynLsp(sim.services[id])), fa = sim.fa();
      if (dyn && !inc.ctx.healWaited) {   // l'LSP è calcolato sul ritardo (Flex-Algo): la rete si corregge da sola, l'agente attende e verifica
        inc.ctx.healWaited = true; inc.ctx.healSvc = dyn; inc.waitTicks = (fa.reoptS || 4) + 1; inc.queue.push('selfheal');
        const sv = sim.cur.svc[dyn], what = inc.kind === 'jitter' ? `il link ${el} supera ${fa.maxJitterMs} ms di jitter e viene escluso dal Flex-Algo (admin-group ${fa.excludeAdminGroup})` : `il CSPF a ritardo minimo vede il ritardo su ${el} e sposta l'LSP`;
        this.addStep(inc, 'plan', 'Piano', `${dyn} è su LSP SR-TE a ritardo minimo (Flex-Algo ${fa.id}): ${what}. Nessun change da fare ora; attendo la riconvergenza (~${fa.reoptS || 4} s) e verifico. Prima del ricalcolo ${dyn}: ${sv.latency == null ? '—' : sv.latency.toFixed(1)} ms, jitter ${sv.jitter == null ? '—' : sv.jitter.toFixed(2)} ms.`, []);
        return;
      }
      const lp = crit.length ? this.planLsp(inc, crit) : null;
      if (lp) { action = lp.action; why = lp.why; inc.ctx.planCalls = lp.calls; }
      else if (crit.length) { action = { type: 'set_isis_metric', link: el, to: 500, note: `re-route dei servizi critici (${crit.join(', ')}) fuori da ${el}: ritardo oltre baseline` }; why = `Nessun LSP pre-configurato risolve: alzo la metrica IS-IS di ${el} a 500, il traffico critico (${crit.join(', ')}) passa sul percorso alternativo a latenza minore, senza attendere un guasto.`; }
      else why = `Nessun servizio critico passa da ${el}: l'aumento di ritardo non viola intenti. Lo segnalo nel ticket.`;
    }
    else if (inc.kind === 'bad_change') { const c = inc.issue.change; action = { type: 'rollback_change', change_id: c.id, note: `rollback di ${c.id}` }; why = `Annullare ${c.id}: riportare ${el} in admin-up ripristina la protezione.`; }
    else if (inc.kind === 'congestion') {
      const l = sim.links[el], load = sim.cur.link[el].load;
      const cands = sim.cfg.services.filter((s) => !s.critical && (sim.cur.svc[s.id].path || { links: [] }).links.includes(el)).sort((a, b) => (sim.cur.svc[b.id].eff || 0) - (sim.cur.svc[a.id].eff || 0));
      const s = cands[0];
      if (s) { const other = load - (sim.cur.svc[s.id].eff || 0), mbps = Math.max(0, Math.floor((0.8 * l.bw - other) / 50) * 50); action = { type: 'apply_rate_limit', service: s.id, mbps, note: `limite di banda su ${s.id} per liberare ${el}` }; why = `Limitare ${s.id} (non critico) a ${mbps} Mbps per riportare ${el} sotto l'80%.`; }
      else why = 'Nessun servizio non critico limitabile.';
    }
    if (!action) {
      inc.ctx.noAction = true;
      const prot = !sim.cur.violations.some((x) => x.type === 'UNPROTECTED' || x.type === 'DOWN');
      inc.queue.push('verify', 'close');
      const msg = inc.kind === 'link_down' || inc.kind === 'node_down'
        ? `Nessuna azione di configurazione risolve un guasto fisico. ${prot ? 'La protezione TI-LFA ha già messo in sicurezza i servizi.' : 'ATTENZIONE: almeno un servizio critico non è più protetto.'} Richiedo intervento sul campo e lo traccio nel ticket.`
        : why;
      this.addStep(inc, 'plan', 'Piano', msg, []); inc.ctx.escalate = true; return;
    }
    inc.ctx.action = action; inc.queue.push('twin', 'guardrails', 'approval', 'apply', 'verify', 'close');
    this.addStep(inc, 'plan', 'Piano di rimedio', `${why} Azione: ${JSON.stringify(action)}`, inc.ctx.planCalls || []);
  }

  // Latenza: se un servizio critico ha LSP pre-configurati, prova sul twin ogni percorso (principale, poi standby) e sceglie il primo
  // che toglie la violazione di latenza senza crearne di nuove. L'SDP viene legato all'LSP su entrambe le estremità.
  planLsp(inc, crit) {
    const sim = this.sim; const svId = crit.find((id) => sim.lspOf(sim.services[id])); if (!svId) return null;
    const l = sim.lspOf(sim.services[svId]), calls = [], tried = [];
    const nm = (w) => l.ends.map((e) => e[w].name).join(' / '), via = (w) => [...new Set(l.ends.flatMap((e) => e[w].via || []))].join('/') || 'IGP';
    for (const which of ['primary', 'secondary']) {
      const a = { type: 'set_sdp_transport', service: svId, transport: 'lsp', lsp: l.id, path: which, note: `SDP ${l.sdp} di ${svId} dal percorso IGP all'LSP pre-configurato (${which === 'primary' ? 'principale' : 'backup'}): evita il ritardo su ${inc.ctx.element}` };
      const r = this.rec('simulate_change', { actions: [a] }), tw = r.result, cd = tw.critDelta.find((c) => c.id === svId); calls.push(r.call);
      const avoids = !(((tw.after.svc[svId] || {}).links) || []).includes(inc.ctx.element);
      const ok = tw.applied[0].ok && !tw.newViolations.length && (tw.resolved.some((v) => v.svc === svId && ['LATENCY', 'JITTER'].includes(v.type)) || avoids);
      tried.push(`${which === 'primary' ? 'principale' : 'backup'} «${nm(which)}» (via ${via(which)}): ${cd && cd.after != null ? cd.after + ' ms' : 'non utilizzabile'}${ok ? ' → risolve' : ' → non risolve'}`);
      if (ok) return { action: a, calls, why: `Provati sul twin i percorsi degli LSP pre-configurati di ${svId} (SDP ${l.sdp}): ${tried.join('; ')}. Scelgo il ${which === 'primary' ? 'principale' : 'backup (principale escluso, subentra lo standby)'}: SDP legato all'LSP su ${l.ends.map((e) => e.node).join(' e ')}.` };
    }
    return null;
  }

  // Dopo l'attesa: se la rete ha già riportato il servizio nell'intento l'agente non cambia nulla e lo documenta; altrimenti ripianifica.
  p_selfheal(inc) {
    const sim = this.sim, id = inc.ctx.healSvc, bad = sim.cur.violations.filter((v) => v.svc === id), sv = sim.cur.svc[id];
    const r = this.rec('get_topology', {}), ch = sim.s.pathLog.filter((c) => c.svc === id && c.t >= inc.t0).pop();
    if (!bad.length) {
      const move = ch ? ` L'LSP è passato da ${(ch.from.nodes || []).join(' › ')} a ${(ch.to.nodes || []).join(' › ')} alle t=${ch.t} s (${ch.cause.text}).` : '';
      inc.ctx.noAction = true; inc.ctx.selfHealed = true; inc.ctx.action = { type: 'nessuna', note: 'percorso LSP ricalcolato dal Flex-Algo' };
      inc.ctx.rca = `${inc.title}: la rete ha ripristinato l'intento da sola.${move} ${id}: ${sv.latency.toFixed(2)} ms, jitter ${sv.jitter.toFixed(2)} ms.`;
      this.addStep(inc, 'verify', 'Verifica', `Intenti rispettati senza change: ${id} ${sv.latency.toFixed(2)} ms, jitter ${sv.jitter.toFixed(2)} ms, protetto.${move} L'agente non modifica nulla e documenta nel ticket.`, [r.call]);
      inc.queue.push('close'); return;
    }
    this.addStep(inc, 'verify', 'Verifica', `Dopo l'attesa ${id} è ancora fuori intento (${bad.map((v) => v.type).join(', ')}): la riconvergenza automatica non basta. Passo al piano di rimedio.`, [r.call]);
    inc.queue.unshift('plan');
  }

  p_twin(inc) {
    const r = this.rec('simulate_change', { actions: [inc.ctx.action] }), tw = r.result; inc.ctx.twin = tw;
    const crit = tw.critDelta.map((c) => `${c.id}: ${c.before}→${c.after} ms`).join(', ');
    const txt = `Provato sul digital twin (rete reale invariata). Nuove violazioni: ${tw.newViolations.length}. Risolte: ${tw.resolved.length}. Servizi spostati: ${tw.rerouted.join(', ') || 'nessuno'}. Latenza critici: ${crit}. Utilizzo massimo ${(tw.maxUtilBefore * 100).toFixed(0)}% → ${(tw.maxUtilAfter * 100).toFixed(0)}%.`;
    this.addStep(inc, 'twin', 'Prova sul digital twin', txt, [r.call], { twin: { rerouted: tw.rerouted, newViolations: tw.newViolations, resolved: tw.resolved, critDelta: tw.critDelta, maxUtilBefore: tw.maxUtilBefore, maxUtilAfter: tw.maxUtilAfter } });
  }

  p_guardrails(inc) {
    const r = this.rec('check_guardrails', { action: inc.ctx.action }), g = r.result; inc.ctx.guard = g;
    const bad = g.checks.filter((c) => !c.ok);
    this.addStep(inc, 'guardrails', 'Guardrail', g.ok ? `Tutti i ${g.checks.length} controlli superati.` : `BLOCCATO: ${bad.map((c) => `${c.name} (${c.detail})`).join('; ')}.`, [r.call], { guard: g });
    if (!g.ok) { inc.queue = []; inc.ctx.blocked = true; this.escalate(inc, 'Azione bloccata dai guardrail: serve decisione umana.'); }
  }

  p_approval(inc) {
    if (this.autonomy === 'observe') { inc.queue = []; this.addStep(inc, 'approval', 'Livello: osservazione', 'Autonomia «osserva»: l\'agente non agisce, registra la proposta nel ticket.', []); this.escalate(inc, 'Autonomia «osserva»: proposta registrata, nessuna azione eseguita.'); return; }
    if (this.autonomy === 'auto') { this.addStep(inc, 'approval', 'Approvazione automatica', 'Autonomia «auto» + twin ok + guardrail ok: procedo senza attendere l\'umano.', []); return; }
    inc.status = 'awaiting_approval'; inc.proposal = inc.ctx.action;
    this.addStep(inc, 'approval', 'In attesa di approvazione', 'Azione pronta, provata e conforme ai guardrail. Un operatore deve approvare o rifiutare.', []);
  }
  approve(by = 'operatore') {
    const inc = this.active; if (!inc || inc.status !== 'awaiting_approval') return false;
    inc.status = 'running'; inc.approvedBy = by; this.addStep(inc, 'approval', 'Approvato', `Azione approvata da ${by}.`, []); return true;
  }
  reject(by = 'operatore') {
    const inc = this.active; if (!inc || inc.status !== 'awaiting_approval') return false;
    inc.status = 'running'; inc.queue = []; this.addStep(inc, 'approval', 'Rifiutato', `Azione rifiutata da ${by}.`, []);
    this.escalate(inc, `Azione rifiutata da ${by}.`); return true;
  }

  p_apply(inc) {
    const r = this.rec('apply_change', { action: inc.ctx.action, approved: true, by: 'agent' }), x = r.result;
    if (x.status !== 'applied') { inc.queue = []; this.addStep(inc, 'apply', 'Applicazione fallita', `Esito: ${x.status}.`, [r.call]); this.escalate(inc, `Applicazione non riuscita (${x.status}).`); return; }
    inc.ctx.change = x.change; inc.waitTicks = this.cfg.agent.verifyTicks;
    this.addStep(inc, 'apply', 'Applicazione', `Change ${x.change.id} applicato dall'agente (tracciato e reversibile).`, [r.call]);
  }

  p_verify(inc) {
    const sim = this.sim, v = sim.cur.violations;
    if (inc.ctx.noAction) {
      const bad = v;
      this.addStep(inc, 'verify', 'Verifica', bad.length ? `Violazioni attive: ${bad.map((x) => x.svc + ':' + x.type).join(', ')}.` : 'Nessuna violazione di intento: i servizi rispettano SLA e protezione.', [{ name: 'get_topology', args: {}, summary: `${v.length} violazioni` }]);
      if (bad.length) inc.ctx.degraded = true; return;
    }
    // Si giudica solo il change: violazioni NUOVE rispetto a prima, o violazioni che il twin prevedeva di risolvere e invece restano.
    // Quelle già presenti per altre cause (es. un taglio fibra precedente) non sono colpa del change e non lo fanno annullare.
    const r = this.rec('get_topology', {}), tw = inc.ctx.twin, key = (x) => `${x.svc}:${x.type}`, now = new Set(v.map(key));
    const pre = new Set(((tw && tw.before && tw.before.violations) || []).map(key));
    const introduced = v.filter((x) => !pre.has(key(x))), notResolved = ((tw && tw.resolved) || []).filter((x) => now.has(key(x)));
    const th = this.cfg.thresholds, el = inc.ctx.element;
    const stillHot = inc.kind === 'congestion' && sim.cur.link[el] && sim.cur.link[el].util > th.util;
    const ok = !introduced.length && !notResolved.length && !stillHot;
    if (ok) { this.addStep(inc, 'verify', 'Verifica', `Intenti rispettati dopo il change: nessuna violazione nuova${v.length ? `; restano ${v.length} violazioni preesistenti non legate a questo incidente (${v.map(key).join(', ')})` : ''}. ${v.some((x) => x.type === 'UNPROTECTED') ? 'Attenzione: protezione ancora ridotta per un altro guasto.' : 'Servizi critici protetti.'}`, [r.call]); return; }
    const why = [introduced.length ? `violazioni introdotte: ${introduced.map(key).join(', ')}` : '', notResolved.length ? `non risolte: ${notResolved.map(key).join(', ')}` : '', stillHot ? `${el} ancora oltre soglia` : ''].filter(Boolean).join('; ');
    this.addStep(inc, 'verify', 'Verifica FALLITA', `${why}. Eseguo rollback automatico del mio change.`, [r.call]);
    inc.queue = []; const ch = inc.ctx.change;
    if (ch) { const rb = this.rec('apply_change', { action: { type: 'rollback_change', change_id: ch.id }, approved: true, by: 'agent' }); this.addStep(inc, 'verify', 'Rollback', rb.result.status === 'applied' ? `Change ${ch.id} annullato.` : `Rollback di ${ch.id} NON eseguito: ${rb.result.status}. Serve un intervento umano.`, [rb.call]); }
    this.escalate(inc, 'Verifica fallita dopo il change; rollback eseguito.');
  }

  p_close(inc) {
    if (inc.ctx.escalate) {
      this.call('update_ticket', { id: inc.ticket, text: `Richiesto intervento sul campo su ${inc.ctx.element}. ${inc.ctx.rca}${this.tokenNote(inc)}`, status: 'escalated' });
      this.addStep(inc, 'close', 'Passaggio all\'umano', `Ticket ${inc.ticket} escalato per intervento sul campo. Servizi ${inc.ctx.degraded ? 'DEGRADATI' : 'in sicurezza'}.${this.tokenNote(inc)}`, []);
      inc.status = 'escalated'; inc.closedAt = this.sim.s.t; this.active = null; this.emit(); return;
    }
    const secs = this.sim.s.t - inc.t0, s = this.sim.view().services.reduce((a, x) => a + x.disruptionMs, 0);
    this.call('update_ticket', { id: inc.ticket, text: `Risolto da ${inc.id}: ${JSON.stringify(inc.ctx.action)}. Tempo: ${secs}s. ${inc.ctx.rca}${this.tokenNote(inc)}`, status: 'resolved' });
    this.addStep(inc, 'close', 'Chiusura', `Incidente risolto in ${secs} s simulati. Ticket ${inc.ticket} chiuso con la documentazione completa.${this.tokenNote(inc)}`, []);
    inc.status = 'resolved'; inc.closedAt = this.sim.s.t; inc.mttr = secs; this.active = null; this.trackRevert(inc); this.emit();
  }

  escalate(inc, reason) {
    this.call('update_ticket', { id: inc.ticket, text: `ESCALATION: ${reason}${this.tokenNote(inc)}`, status: 'escalated' });
    this.addStep(inc, 'close', 'Escalation', `${reason} Ticket ${inc.ticket} passato a un operatore con tutto il contesto raccolto.${this.tokenNote(inc)}`, []);
    inc.status = 'escalated'; inc.closedAt = this.sim.s.t; this.active = null; this.emit();
  }
  finish(inc, st) { inc.status = st; this.active = null; this.emit(); }

  setAutonomy(a) { if (!['observe', 'propose', 'auto'].includes(a)) throw new Error('livello non valido'); this.autonomy = a; this.emit(); }
  reset() { this.reverts = []; this.brainError = null; this.incidents = []; this.active = null; this.handled = new Set(); this.seq = 0; this.emit(); }
  view() {
    const lite = (i) => ({ id: i.id, kind: i.kind, title: i.title, status: i.status, t0: i.t0, closedAt: i.closedAt, mttr: i.mttr, ticket: i.ticket, brain: i.brain, tokens: this.tokens(i), proposal: i.proposal, autonomy: i.autonomy, steps: i.steps, waiting: i.waitTicks > 0 });
    const av = brain.availability(this.lab.llmClient);
    return { autonomy: this.autonomy, enabled: this.enabled, brain: this.brain, brainAvailable: av.ok, brainWhy: av.ok ? null : av.why, brainModel: av.model || brain.model(), brainError: this.brainError, active: this.active ? this.active.id : null, incidents: this.incidents.map(lite).reverse() };
  }
}

function summarize(name, r) {
  if (Array.isArray(r)) return `${r.length} elementi`;
  if (r && r.status) return r.status;
  if (r && r.id) return r.id;
  if (r && r.applied) return `twin: ${r.newViolations.length} nuove violazioni`;
  if (r && r.checks) return r.ok ? 'ok' : 'bloccato';
  if (r && r.services) return `${r.services.length} servizi`;
  if (r && r.t !== undefined && r.links) return `t=${r.t}s`;
  return 'ok';
}
module.exports = { Agent };

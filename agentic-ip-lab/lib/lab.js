'use strict';
// Orchestratore: unisce simulatore, strumenti MCP, ticketing, agente e (opzionale) driver Containerlab.
const { Sim, prepareConfig } = require('./sim');
const { Tickets } = require('./ticketing');
const { makeTools, jsonrpc } = require('./tools');
const { Agent } = require('./agent');

class Lab {
  constructor(rawCfg, opts = {}) {
    this.raw = rawCfg; this.cfg = prepareConfig(rawCfg); this.listeners = []; this.toolLog = [];
    this.driver = opts.driver || null; this.llmClient = opts.llmClient || null; this.seed = opts.seed || 7; this.noise = opts.noise !== false;
    this.build();
  }
  build() {
    this.sim = new Sim(this.cfg, null, { seed: this.seed, noise: this.noise });
    this.tickets = new Tickets(); this.toolLog = []; this.chat = []; this.asking = false;
    this.tools = makeTools({ sim: () => this.sim, tickets: this.tickets, mirror: (a, r) => this.mirror(a, r) });
    this.agent = new Agent({ lab: this, cfg: this.cfg });
  }
  on(fn) { this.listeners.push(fn); }
  emit(type, data) { for (const f of this.listeners) { try { f(type, data); } catch (e) { /* listener */ } } }
  logTool(by, name, write, args) { this.toolLog.push({ t: this.sim.s.t, by, name, write, args }); if (this.toolLog.length > 100) this.toolLog.shift(); this.emit('tool', this.toolLog.slice(-1)[0]); }
  // Domanda dell'operatore a Claude (sola lettura): richiede il cervello Claude attivo. Storia breve in this.chat.
  async ask(prompt) {
    const { ask, MAX_PROMPT } = require('./ask'), brain = require('./brain');
    prompt = String(prompt || '').trim();
    if (!prompt) throw new Error('scrivi una domanda');
    if (prompt.length > MAX_PROMPT) throw new Error(`domanda troppo lunga (massimo ${MAX_PROMPT} caratteri)`);
    if (this.agent.brain !== 'claude') throw new Error('seleziona prima Claude come cervello dell\'agente');
    if (this.asking) throw new Error('una domanda è già in corso: attendi la risposta');
    this.asking = true;
    try {
      const r = await ask(this, prompt, this.chat, this.agent.llmClient());
      const e = { ts: Date.now(), q: prompt, a: r.answer, tools: r.tools, usage: r.usage, model: r.model };
      this.chat.push(e); if (this.chat.length > 30) this.chat.shift(); return e;
    } finally { this.asking = false; }
  }
  callTool(name, args, by = 'ui', c = {}) {
    const t = this.tools[name]; if (!t) throw new Error(`strumento sconosciuto: ${name}`);
    const r = t.handler(args || {}, c); this.toolLog.push({ t: this.sim.s.t, by, name, write: t.write, args }); if (this.toolLog.length > 100) this.toolLog.shift();
    this.emit('tool', this.toolLog.slice(-1)[0]); return r;
  }
  // Il driver riconcilia il lab reale con lo stato del simulatore (guasti, change dell'agente, reset): nessun comando a eventi.
  sync() { if (this.driver && this.driver.reconcile) { try { Promise.resolve(this.driver.reconcile(this.sim)).catch((e) => this.emit('driver_error', e.message)); } catch (e) { this.emit('driver_error', e.message); } } }
  mirror() { this.sync(); }
  mcp(body) { return jsonrpc(this.tools, (n, a, by) => this.callTool(n, a, by, { autonomy: 'propose' }), body); }
  inject(type, target, params) {
    const r = this.sim.inject(type, target, params);
    this.sync(); this.emit('state', this.state()); return r;
  }
  clear(type, target) { this.sim.clear(type, target); this.sync(); this.emit('state', this.state()); }
  // Percorsi reali degli LSP (letti dal driver sui router veri): il simulatore li adotta, così la dashboard mostra ciò che fa il lab.
  feedObservations() { if (!(this.driver && this.driver.observations)) return; const o = this.driver.observations(); for (const [k, v] of Object.entries(o)) this.sim.setObserved(k, v); }
  tick() { this.feedObservations(); this.sim.step(); this.agent.onTick(); this.sync(); this.emit('state', this.state()); }
  reset() { const aut = this.agent.autonomy, br = this.agent.brain; this.build(); this.agent.autonomy = aut; this.agent.brain = br; this.sync(); this.emit('state', this.state()); this.emit('agent', this.agent.view()); }
  state() { return { ...this.sim.view(), tickets: this.tickets.view(), toolLog: this.toolLog.slice(-30).reverse(), driver: this.driver ? this.driver.name : 'sim', real: this.driver && this.driver.status ? this.driver.status() : null }; }
}
module.exports = { Lab };

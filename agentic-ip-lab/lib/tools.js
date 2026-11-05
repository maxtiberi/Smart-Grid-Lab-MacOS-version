'use strict';
// Registro di strumenti in stile MCP (Model Context Protocol): l'agente non tocca la rete direttamente,
// ma SOLO tramite questi strumenti, tutti tracciati. Gli stessi strumenti sono esposti via JSON-RPC su /mcp.
const ontology = require('./ontology');
const twin = require('./twin');
const guard = require('./guardrails');

function makeTools(ctx) {
  // ctx: { sim(), tickets, onChange(action,rec), mirror(action) }
  const T = {};
  const def = (name, description, inputSchema, handler, write = false) => (T[name] = { name, description, inputSchema, handler, write });

  def('get_topology', 'Topologia, stato dei link e dei servizi.', { type: 'object', properties: {} }, () => ctx.sim().view());
  def('get_alarms', 'Allarmi attivi (grezzi, non correlati).', { type: 'object', properties: {} },
    () => ctx.sim().s.alarms.filter((a) => a.state === 'active'));
  def('get_telemetry', 'Telemetria recente di un link (potenza RX, errori, utilizzo).', { type: 'object', properties: { link: { type: 'string' }, last: { type: 'integer' } }, required: ['link'] },
    ({ link, last = 10 }) => (ctx.sim().hist[link] || []).slice(-last));
  def('query_ontology', 'Entità e relazioni dell\'ontologia (nodo, porta, link, servizio, intento, change).', { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    ({ id }) => ontology.entity(ctx.sim(), id) || { error: 'entità non trovata' });
  def('analyze_impact', 'Servizi e intenti impattati da una lista di elementi.', { type: 'object', properties: { elements: { type: 'array', items: { type: 'string' } } }, required: ['elements'] },
    ({ elements }) => ontology.impactOf(ctx.sim(), elements));
  def('list_lsps', 'LSP SR-TE pre-configurati per i servizi: per ogni estremità i percorsi (principale/standby), hop, stato e latenza calcolata, e il binding attuale dell\'SDP (sr-isis = segue l\'IGP).', { type: 'object', properties: {} },
    () => { const sim = ctx.sim(); return sim.cfg.services.map((sv) => sim.lspTable(sv)).filter(Boolean); });
  def('list_changes', 'Change recenti (operatori e agente).', { type: 'object', properties: {} }, () => ctx.sim().s.changes.slice(-10));
  def('simulate_change', 'Prova una o più azioni sul digital twin, senza toccare la rete.', { type: 'object', properties: { actions: { type: 'array' } }, required: ['actions'] },
    ({ actions }) => twin.simulate(ctx.sim(), actions));
  def('check_guardrails', 'Verifica le policy su un\'azione (usa il twin).', { type: 'object', properties: { action: { type: 'object' } }, required: ['action'] },
    ({ action }) => guard.check(ctx.sim(), action, twin.simulate(ctx.sim(), [action]), ctx.sim().s.changes));
  def('open_ticket', 'Apre un ticket di incident.', { type: 'object', properties: { title: { type: 'string' }, severity: { type: 'string' }, body: { type: 'string' } }, required: ['title'] },
    ({ title, severity = 'major', body = '' }) => ctx.tickets.create(ctx.sim().s.t, title, severity, body), true);
  def('update_ticket', 'Aggiorna/chiude un ticket.', { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' }, status: { type: 'string' } }, required: ['id', 'text'] },
    ({ id, text, status }) => ctx.tickets.update(id, ctx.sim().s.t, text, status), true);
  def('apply_change', 'Applica una modifica alla rete. Passa SEMPRE da twin e guardrail; richiede approvazione umana salvo autonomia "auto".',
    { type: 'object', properties: { action: { type: 'object' }, approved: { type: 'boolean' }, by: { type: 'string' } }, required: ['action'] },
    ({ action, approved, by = 'agent' }, c) => {
      const sim = ctx.sim();
      const tw = twin.simulate(sim, [action]), g = guard.check(sim, action, tw, sim.s.changes);
      if (!g.ok) return { status: 'blocked_by_guardrails', guardrails: g };
      if (!(approved || c.autonomy === 'auto')) return { status: 'approval_required', guardrails: g };
      const rec = sim.applyChange(action, by); ctx.mirror && ctx.mirror(action, rec);
      return { status: 'applied', change: rec };
    }, true);
  return T;
}

function jsonrpc(T, ctxCall, body) {
  const id = body.id === undefined ? null : body.id, ok = (result) => ({ jsonrpc: '2.0', id, result }), err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (body.method === 'initialize') return ok({ protocolVersion: '2024-11-05', serverInfo: { name: 'agentic-ip-lab', version: '1.0.0' }, capabilities: { tools: {} } });
  if (body.method === 'tools/list') return ok({ tools: Object.values(T).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
  if (body.method === 'tools/call') {
    const t = T[body.params && body.params.name]; if (!t) return err(-32602, 'strumento sconosciuto');
    try { const r = ctxCall(t.name, (body.params && body.params.arguments) || {}, 'mcp-client'); return ok({ content: [{ type: 'text', text: JSON.stringify(r) }] }); }
    catch (e) { return err(-32000, e.message); }
  }
  return err(-32601, 'metodo non supportato');
}
module.exports = { makeTools, jsonrpc };

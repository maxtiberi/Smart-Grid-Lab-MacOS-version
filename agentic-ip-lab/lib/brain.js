'use strict';
// Cervello Claude (opzionale): al posto della macchina a stati, un modello Claude decide quali strumenti MCP chiamare e cosa concludere.
// Claude non tocca mai la rete: parla solo con gli strumenti dell'agente (tracciati), e ciò che modifica passa SEMPRE da twin, guardrail
// e livello di autonomia, applicati dal codice dell'agente (lib/agent.js), non dal modello. L'SDK ufficiale è una dipendenza opzionale.
const fs = require('fs'), os = require('os'), path = require('path');

const MAX_TURNS = 14;
const model = () => process.env.AGENT_MODEL || 'claude-opus-5-5';
const effort = () => process.env.AGENT_EFFORT || 'medium';

let SDK;
function loadSdk() {
  if (SDK === undefined) { try { const m = require('@anthropic-ai/sdk'); SDK = m.default || m.Anthropic || m; } catch (e) { SDK = null; } }
  return SDK;
}
// Credenziali come le risolve l'SDK: chiave, token, oppure profilo di «ant auth login».
function hasCredentials() {
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return true;
  try { return fs.readdirSync(path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'anthropic')).length > 0; } catch (e) { return false; }
}
// Il fetch di Node ignora https_proxy: se il server sta dietro un proxy (come questo lab) senza un dispatcher esplicito
// l'SDK fallisce con «Connection error». Si usa undici (dipendenza opzionale) e si rispetta no_proxy per api.anthropic.com.
function proxyUrl() {
  const e = process.env, u = e.HTTPS_PROXY || e.https_proxy; if (!u) return null;
  const no = (e.NO_PROXY || e.no_proxy || '').split(',').map((x) => x.trim()).filter(Boolean);
  const host = new URL(process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').hostname;
  return no.some((n) => n === '*' || host === n || host.endsWith(n.replace(/^\*?\./, '.'))) ? null : u;
}
function makeClient() {
  const A = loadSdk(), opts = {}, px = proxyUrl();
  if (px) { try { opts.fetchOptions = { dispatcher: new (require('undici').ProxyAgent)(px) }; } catch (e) { /* senza undici: connessione diretta */ } }
  return new A(opts);   // credenziali: l'SDK le legge dall'ambiente
}
function availability(custom) {
  if (custom) return { ok: true, model: 'client di prova' };
  if (!loadSdk()) return { ok: false, why: 'SDK non installato (npm install @anthropic-ai/sdk)' };
  if (!hasCredentials()) return { ok: false, why: 'credenziali mancanti: scrivi ANTHROPIC_API_KEY=… nel file agentic-ip-lab/.env (oppure esportala nella shell) e riavvia il server' };
  return { ok: true, model: model() };
}

// ---- strumenti esposti a Claude -----------------------------------------------------------------------------------------------------
const ACTION = {
  type: 'object', description: 'Azione di configurazione.', additionalProperties: false,
  properties: {
    type: { type: 'string', enum: ['set_isis_metric', 'rollback_change', 'apply_rate_limit', 'set_sdp_transport'] },
    link: { type: 'string', description: 'set_isis_metric: id del link (es. L3)' },
    to: { type: 'integer', description: 'set_isis_metric: nuova metrica IS-IS' },
    change_id: { type: 'string', description: 'rollback_change: id del change da annullare (da list_changes)' },
    service: { type: 'string', description: 'apply_rate_limit: id del servizio NON critico; set_sdp_transport: id del servizio' },
    transport: { type: 'string', enum: ['lsp', 'sr-isis'], description: 'set_sdp_transport: lsp = SDP legato all\'LSP pre-configurato su entrambe le estremità; sr-isis = torna a seguire l\'IGP' },
    path: { type: 'string', enum: ['primary', 'secondary'], description: 'set_sdp_transport con lsp: primary = percorso principale dell\'LSP; secondary = principale spento, attivo lo standby' },
    mbps: { type: 'integer', description: 'apply_rate_limit: limite in Mbps' },
    note: { type: 'string', description: 'motivazione, breve' }
  },
  required: ['type']
};
const OVERRIDE = {
  simulate_change: { description: 'Prova un\'azione sul digital twin (la rete reale non cambia). Restituisce nuove violazioni, violazioni risolte, servizi spostati, delta di latenza e utilizzo massimo.', input_schema: { type: 'object', properties: { actions: { type: 'array', items: ACTION } }, required: ['actions'], additionalProperties: false } },
  check_guardrails: { description: 'Verifica le policy su un\'azione (allow-list, range, blast radius, rate-limit dei change, twin).', input_schema: { type: 'object', properties: { action: ACTION }, required: ['action'], additionalProperties: false } },
  apply_change: { description: 'Propone di applicare un\'azione alla rete. Il sistema la prova da solo sul twin e sui guardrail: se li supera, con autonomia «propose» attende l\'approvazione di un operatore (non puoi approvare tu), con «observe» la registra soltanto, con «auto» la applica. L\'esito arriva come risultato dello strumento, anche dopo l\'approvazione.', input_schema: { type: 'object', properties: { action: ACTION }, required: ['action'], additionalProperties: false } }
};
const FINISH = {
  name: 'finish_incident',
  description: 'Chiude il tuo lavoro sull\'incidente. Chiamalo una sola volta, alla fine, dopo aver verificato l\'esito.',
  input_schema: {
    type: 'object', additionalProperties: false,
    properties: {
      outcome: { type: 'string', enum: ['resolved', 'escalate'], description: 'resolved: il tuo intervento (o la protezione già attiva) ha messo in sicurezza i servizi; escalate: serve un umano (guasto fisico, azione rifiutata o bloccata, esito non verificabile)' },
      root_cause: { type: 'string', description: 'causa radice in una frase, con le prove (valori misurati)' },
      summary: { type: 'string', description: 'cosa hai fatto e cosa resta da fare, per il ticket' }
    },
    required: ['outcome', 'root_cause', 'summary']
  }
};
const TOOL_NAMES = ['get_alarms', 'get_topology', 'get_telemetry', 'query_ontology', 'analyze_impact', 'list_lsps', 'list_changes', 'simulate_change', 'check_guardrails', 'apply_change', 'update_ticket'];

function toolDefs(labTools) {
  const out = TOOL_NAMES.filter((n) => labTools[n]).map((n) => {
    const t = labTools[n], o = OVERRIDE[n] || {};
    return { name: n, description: o.description || t.description, input_schema: o.input_schema || t.inputSchema };
  });
  out.push(FINISH);
  return out;
}

// Risultati compatti: Claude legge solo ciò che serve (e il costo resta contenuto).
function compact(name, r) {
  if (name === 'get_alarms') {
    const byLayer = {}; r.forEach((a) => { byLayer[a.layer] = (byLayer[a.layer] || 0) + 1; });
    const list = [...r].sort((a, b) => (b.root ? 1 : 0) - (a.root ? 1 : 0)).slice(0, 30).map((a) => ({ id: a.id, sev: a.sev, layer: a.layer, root: a.root, type: a.type, src: a.src, text: a.text }));
    return { total: r.length, byLayer, shown: list.length, alarms: list };
  }
  if (name === 'get_topology') {
    return {
      t: r.t, nodesDown: r.nodes.filter((n) => !n.up).map((n) => n.id),
      links: r.links.map((l) => ({ id: l.id, a: l.a, b: l.b, up: l.up, util: l.util, rx_dbm: l.rx, err_per_s: l.err, owd_ms: l.owdMs, base_owd_ms: l.baseDelayMs, jitter_ms: l.jitterMs, metric: l.metric, baseMetric: l.baseMetric })),
      services: r.services.map((s) => ({ id: s.id, critical: s.critical, up: s.up, path: s.path, latency_ms: s.latency, sla_ms: s.sla, jitter_ms: s.jitter, jitter_sla_ms: s.jitterSla, protected: s.protected, violations: s.violations }))
    };
  }
  if (name === 'simulate_change') {
    return { applied: r.applied, newViolations: r.newViolations, resolved: r.resolved, rerouted: r.rerouted, critDelta: r.critDelta, maxUtilBefore: r.maxUtilBefore, maxUtilAfter: r.maxUtilAfter };
  }
  return r;
}

function systemPrompt(cfg) {
  const svc = cfg.services.map((s) => `- ${s.id}: ${s.name}; ${s.critical ? 'CRITICO' : 'non critico'}; SLA latenza ${s.sla} ms; ${s.critical ? 'deve restare protetto da TI-LFA' : 'può essere limitato in banda'}`).join('\n');
  const g = cfg.guardrails;
  return `Sei l'agente di rete di un NOC autonomo che gestisce il laboratorio Smart-Grid IP/MPLS (Nokia SR OS, IS-IS con SR-MPLS e protezione TI-LFA). Gestisci un incidente alla volta, per prove.

Rete: ${cfg.nodes.length} router (${cfg.nodes.map((n) => `${n.id}/${n.role}`).join(', ')}), ${cfg.links.length} link (${cfg.links.map((l) => `${l.id} ${l.a}↔${l.b}`).join(', ')}).
Servizi e intenti:
${svc}

Come lavorare:
- Usa gli strumenti e non inventare dati: ogni valore che citi (RX, errori, utilizzo, metriche, latenze) deve venire da un risultato di strumento.
- Gli allarmi sono grezzi e ridondanti (un guasto ne genera decine su più livelli): distingui i segnali di partenza (root) dai sintomi a cascata e ragiona sulla causa, non sui singoli allarmi.
- Raccogli il contesto prima di agire: allarmi, telemetria del link, ontologia (cosa trasporta) e impatto sui servizi.
- Azioni consentite: set_isis_metric (metrica ${g.metricRange[0]}-${g.metricRange[1]}), set_sdp_transport (SDP su LSP pre-configurato), rollback_change, apply_rate_limit (solo servizi non critici, almeno ${g.rateLimitMinMbps} Mbps). Un guasto fisico (link o nodo giù) non si risolve con la configurazione: non proporre azioni, verifica che la protezione abbia messo in sicurezza i servizi ed escala (outcome «escalate») per l'intervento sul campo.
- Ritardo e jitter: la teleprotezione (S-TP) è sensibile a entrambi (SLA di latenza e di jitter in get_topology). Il suo SDP 100 usa un LSP SR-TE a ritardo minimo (Flex-Algo: tool list_lsps, metric delay): quando owd_ms di un link sale (link su, RX ed errori normali) o jitter_ms supera la soglia, la rete si corregge da sola ricalcolando l'LSP dopo qualche secondo (reoptS, con il link con jitter escluso dall'admin-group). La metrica IS-IS non segue il ritardo e non serve. Quindi: non agire subito; controlla con get_topology che S-TP sia rientrato nello SLA dopo la riconvergenza e che il percorso in list_lsps sia cambiato; se è rientrato, chiudi con finish_incident (resolved) senza change e documenta il cambio di percorso. Solo se dopo l'attesa S-TP è ancora fuori intento sposta il traffico sul percorso più veloce. Prima guarda con list_lsps se esiste un LSP pre-configurato il cui percorso evita il link lento: in quel caso la scelta preferita è set_sdp_transport (transport lsp sul servizio, con path primary o secondary secondo quale percorso evita il link; l'SDP oggi segue l'IGP con sr-isis, il principale può passare proprio dal link lento). Solo se nessun LSP serve, alza la metrica del link lento con set_isis_metric. In ogni caso prova con simulate_change e confronta critDelta (latenza prima/dopo) e il percorso scelto. Non limitare la banda: non è un problema di capacità.
- Per un degrado silenzioso agisci PRIMA del guasto, spostando il traffico altrove con la metrica IS-IS; per un change errato dell'operatore usa rollback_change sul change giusto (list_changes); per la congestione limita un servizio non critico.
- Prima di apply_change prova con simulate_change e check_guardrails. apply_change rifà questi controlli da sé e rifiuta ciò che non li supera. Il rimedio può restare in attesa dell'approvazione umana: non puoi approvarlo tu e non devi riprovare.
- Dopo un change controlla l'esito con get_topology (gli effetti sono visibili dopo qualche secondo), poi chiudi con finish_incident: una sola volta, con la causa radice e le prove.
- Rispondi in italiano. Prima di chiamare strumenti scrivi una o due frasi: cosa verifichi e perché. Niente elenchi lunghi.`;
}

function firstMessage(inc, autonomy, rawAlarms) {
  const i = inc.issue;
  return `Nuovo incidente ${inc.id} (ticket ${inc.ticket}), t=${inc.t0}s.
Il rilevatore ha segnalato: ${inc.title} (tipo «${inc.kind}», elemento ${i.link || i.node}).
Allarmi grezzi attivi ora: ${rawAlarms}. Livello di autonomia: «${autonomy}».
Indaga, decidi e chiudi con finish_incident.`;
}

// Fase del ciclo (stepper dell'interfaccia) da associare a un passo, in base agli strumenti chiamati.
const PHASE = { get_alarms: 'correlate', get_topology: 'verify', get_telemetry: 'rca', list_changes: 'rca', list_lsps: 'enrich', query_ontology: 'enrich', analyze_impact: 'impact', simulate_change: 'twin', check_guardrails: 'guardrails', apply_change: 'approval', update_ticket: 'rca', finish_incident: 'close' };
const TITLE = { correlate: 'Allarmi', verify: 'Controllo dello stato', rca: 'Analisi', enrich: 'Contesto dall\'ontologia', impact: 'Impatto sui servizi', twin: 'Prova sul digital twin', guardrails: 'Guardrail', approval: 'Proposta di rimedio', close: 'Conclusione' };

module.exports = { proxyUrl, MAX_TURNS, model, effort, availability, makeClient, toolDefs, compact, systemPrompt, firstMessage, PHASE, TITLE };

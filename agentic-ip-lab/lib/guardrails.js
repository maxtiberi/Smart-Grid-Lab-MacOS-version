'use strict';
// Guardrail: politiche che limitano COSA può fare l'agente, indipendentemente da cosa "pensa" di dover fare.
function check(sim, action, twinRes, history = []) {
  const g = sim.cfg.guardrails, r = [], add = (name, ok, detail) => r.push({ name, ok, detail });
  add('Azione consentita', g.allowedActions.includes(action.type), `azione «${action.type}» ${g.allowedActions.includes(action.type) ? 'in' : 'NON in'} allow-list`);
  if (action.type === 'set_isis_metric') add('Metrica nel range', action.to >= g.metricRange[0] && action.to <= g.metricRange[1], `${action.to} in [${g.metricRange.join(', ')}]`);
  if (action.type === 'apply_rate_limit') {
    const sv = sim.services[action.service];
    add('Solo traffico non critico', !!sv && !sv.critical, sv ? (sv.critical ? `${sv.id} è critico: non limitabile` : `${sv.id} non critico`) : 'servizio sconosciuto');
    add('Limite minimo rispettato', action.mbps >= g.rateLimitMinMbps, `${action.mbps} Mbps ≥ ${g.rateLimitMinMbps} Mbps`);
  }
  if (action.type === 'set_sdp_transport') {
    const sv = sim.services[action.service], l = sv && sim.lspOf(sv), path = action.path || 'primary';
    add('Servizio esistente', !!sv, sv ? `${sv.id}` : 'servizio sconosciuto');
    if (action.transport === 'lsp') {
      add('LSP pre-configurato', !!l, l ? `${l.id}: ${l.ends.map((e) => e.lsp).join(' / ')}` : 'nessun LSP pre-configurato per il servizio');
      add('Percorso LSP esistente', !!l && ['primary', 'secondary'].includes(path) && l.ends.every((e) => e[path]), `percorso «${path}» su entrambe le estremità`);
    } else add('Transport valido', action.transport === 'sr-isis', `«${action.transport}»`);
  }
  const recent = history.filter((c) => c.by === 'agent' && sim.s.t - c.t <= g.windowS).length;
  add('Rate-limit dei change', recent < g.maxAgentChangesPerWindow, `${recent} change agente nella finestra di ${g.windowS}s (max ${g.maxAgentChangesPerWindow})`);
  if (twinRes) {
    add('Twin: nessuna nuova violazione', twinRes.newViolations.length === 0, twinRes.newViolations.length ? twinRes.newViolations.map((v) => `${v.svc}:${v.type}`).join(', ') : 'nessuna nuova violazione');
    add(`Blast radius ≤ ${g.maxBlastRadius} servizi`, twinRes.rerouted.length <= g.maxBlastRadius, `${twinRes.rerouted.length} servizi toccati`);
    const worst = Math.max(0, ...twinRes.critDelta.map((c) => c.delta || 0));
    add(`Latenza critica +${g.maxCriticalLatencyIncreaseMs} ms al massimo`, worst <= g.maxCriticalLatencyIncreaseMs, `peggior delta ${worst.toFixed(2)} ms`);
  }
  return { ok: r.every((x) => x.ok), checks: r };
}
module.exports = { check };

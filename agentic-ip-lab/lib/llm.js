'use strict';
// Hook LLM OPZIONALE (endpoint compatibile OpenAI). Se LLM_URL/LLM_API_KEY non sono impostati, o la chiamata fallisce,
// l'agente usa il testo deterministico: la demo non dipende mai da un servizio esterno.
async function explain(context, fallback) {
  const url = process.env.LLM_URL, key = process.env.LLM_API_KEY;
  if (!url || !key) return { text: fallback, source: 'deterministico' };
  try {
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 6000);
    const r = await fetch(url, {
      method: 'POST', signal: ctl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: process.env.LLM_MODEL || 'gpt-4o-mini', temperature: 0, messages: [
        { role: 'system', content: 'Sei un ingegnere di rete. Spiega in 2 frasi in italiano la causa radice e l\'azione proposta, SOLO sulla base dei fatti forniti. Non inventare dati.' },
        { role: 'user', content: JSON.stringify(context) }] })
    });
    clearTimeout(to);
    const j = await r.json(); const t = j.choices && j.choices[0] && j.choices[0].message.content;
    return t ? { text: t.trim(), source: 'LLM' } : { text: fallback, source: 'deterministico' };
  } catch (e) { return { text: fallback, source: 'deterministico (LLM non raggiungibile)' }; }
}
module.exports = { explain };

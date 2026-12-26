'use strict';
// Server HTTP nativo (zero dipendenze): REST + SSE + endpoint MCP JSON-RPC. Avvio: node server.js
require('./lib/env');   // legge .env (indirizzo, proxy, chiavi)
const http = require('http'), fs = require('fs'), path = require('path');
const { Lab } = require('./lib/lab');
const cfg = require('./config.json');
const PORT = +process.env.PORT || 3100, HOST = process.env.HOST || '127.0.0.1';   // default: solo locale; HOST=<ip> o 0.0.0.0 per esporlo (vedi .env.example)
let driver = null;
if ((process.env.DRIVER || cfg.driver) === 'clab') driver = require('./lib/drivers/clab').create(cfg);
const lab = new Lab(cfg, { driver });
if (driver && driver.init) driver.init().then(() => console.log(`Driver: ${driver.name}`)).catch((e) => console.error('driver:', e.message));
if (process.env.AGENT_BRAIN === 'claude') { try { lab.agent.setBrain('claude'); console.log(`Cervello: Claude (${lab.agent.view().brainModel})`); } catch (e) { console.error('AGENT_BRAIN=claude ignorato:', e.message); } }
const clients = new Set();
lab.on((type, data) => { const m = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(m); });

let stepping = false;
const tickTimer = setInterval(() => lab.tick(), cfg.tickMs);
// Ritmo dell'agente: almeno AGENT_MIN_STEP_MS tra un passo e il successivo, così chi guarda segue ciò che fa. Il primo passo di un
// incidente parte subito; la pausa è misurata dall'ultimo passo eseguito, quindi non dipende da quanto dura il passo stesso.
const AGENT_MIN_STEP_MS = 2000;
const stepMs = Math.max(AGENT_MIN_STEP_MS, +process.env.AGENT_STEP_MS || cfg.agent.stepDelayMs || 0);
let lastStepAt = 0;
const agentTimer = setInterval(async () => {
  if (stepping || Date.now() - lastStepAt < stepMs) return;
  stepping = true;
  try { if (await lab.agent.advance()) lastStepAt = Date.now(); } catch (e) { console.error('agente:', e.message); }
  stepping = false;
}, 200);

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.md': 'text/markdown; charset=utf-8' };
// Errori dell'API Anthropic in italiano, senza il JSON grezzo.
const apiError = (e) => !e.status ? e.message : e.status === 401 ? 'chiave API non valida o scaduta (401): controlla ANTHROPIC_API_KEY nel file .env e riavvia il server'
  : e.status === 403 ? 'accesso negato dall\'API (403): la chiave non ha i permessi per il modello' : e.status === 429 ? 'limite di richieste o crediti esauriti (429): riprova tra poco o controlla il piano nella console Anthropic'
  : `errore API ${e.status}: ${String((e.error && e.error.error && e.error.error.message) || e.message).slice(0, 200)}`;
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
const body = (req) => new Promise((ok) => { let b = ''; req.on('data', (d) => { b += d; if (b.length > 1e6) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { ok({}); } }); });

// Stato della dashboard (porta 3000) per la Home, chiesto da qui: in un Codespace il browser non può leggere un'altra porta.
const DASH = { host: !process.env.DASH_HOST || process.env.DASH_HOST === '0.0.0.0' ? '127.0.0.1' : process.env.DASH_HOST, port: 3000 };
const dashGet = (p) => new Promise((ok) => {
  const r = http.get({ ...DASH, path: p, timeout: 2500 }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { /* non JSON */ } ok({ status: res.statusCode, json: j }); }); });
  r.on('timeout', () => r.destroy()); r.on('error', () => ok(null));
});

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), p = url.pathname;
  try {
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(`event: state\ndata: ${JSON.stringify(lab.state())}\n\nevent: agent\ndata: ${JSON.stringify(lab.agent.view())}\n\n`);
      clients.add(res); req.on('close', () => clients.delete(res)); return;
    }
    if (req.method === 'GET' && p === '/api/chat') return json(res, 200, { chat: lab.chat, busy: lab.asking, max: require('./lib/ask').MAX_PROMPT });
    if (req.method === 'GET' && p === '/api/dashboard') {
      const [h, pce] = await Promise.all([dashGet('/health'), dashGet('/api/pce/health')]);
      return json(res, 200, { up: !!h, pce: !!(pce && pce.status === 200 && pce.json && pce.json.pola_up) });
    }
    if (req.method === 'GET' && p === '/api/state') return json(res, 200, lab.state());
    if (req.method === 'GET' && p === '/api/agent') return json(res, 200, lab.agent.view());
    if (req.method === 'GET' && p === '/api/config') return json(res, 200, { name: cfg.name, links: lab.cfg.links.map((l) => l.id), nodes: cfg.nodes.map((n) => n.id), services: cfg.services.map((s) => s.id), scenarios: cfg.scenarios, thresholds: cfg.thresholds, flexalgo: cfg.flexalgo, agentTrigger: { rxDropDb: cfg.agent.rxDropTriggerDb, errPerSec: cfg.agent.errTrigger }, frrMs: cfg.frrMs, agentStepMs: stepMs, guardrails: cfg.guardrails });
    if (req.method === 'GET' && p.startsWith('/api/history/')) return json(res, 200, lab.sim.hist[decodeURIComponent(p.slice(13))] || []);   // telemetria recente di un link (1 campione/s)
    if (req.method === 'GET' && p === '/api/tools') return json(res, 200, Object.values(lab.tools).map(({ name, description, inputSchema, write }) => ({ name, description, inputSchema, write })));
    if (req.method === 'GET' && p.startsWith('/api/entity/')) return json(res, 200, lab.callTool('query_ontology', { id: decodeURIComponent(p.slice(12)) }, 'ui'));
    if (req.method === 'POST') {
      const b = await body(req);
      if (p === '/api/inject') return json(res, 200, lab.inject(b.type, b.target, b.params || {}));
      if (p === '/api/clear') { lab.clear(b.type, b.target); return json(res, 200, { ok: true }); }
      if (p === '/api/autonomy') { lab.agent.setAutonomy(b.level); return json(res, 200, { ok: true, level: b.level }); }
      if (p === '/api/brain') { lab.agent.setBrain(b.mode); return json(res, 200, { ok: true, brain: lab.agent.brain }); }
      if (p === '/api/agent/enabled') { lab.agent.enabled = !!b.enabled; lab.agent.emit(); return json(res, 200, { ok: true }); }
      if (p === '/api/approve') return json(res, 200, { ok: lab.agent.approve(b.by || 'operatore') });
      if (p === '/api/reject') return json(res, 200, { ok: lab.agent.reject(b.by || 'operatore') });
      if (p === '/api/ask') { try { return json(res, 200, await lab.ask(b.prompt)); } catch (e) { return json(res, e.status ? 502 : 400, { error: apiError(e) }); } }
      if (p === '/api/reset') { lab.reset(); return json(res, 200, { ok: true }); }
      if (p === '/api/mcp' || p === '/mcp') return json(res, 200, lab.mcp(b));
    }
    if (req.method === 'GET') {
      // «/» = Home del progetto (pagina d'ingresso); l'Agentic IP Lab sta su «/lab»; «/home» resta come vecchio indirizzo della Home.
      if (p === '/home') { res.writeHead(301, { location: '/' }); return res.end(); }
      if (p === '/lab/') { res.writeHead(301, { location: '/lab' }); return res.end(); }
      const f = path.join(__dirname, 'public', p === '/' ? 'home.html' : p === '/lab' ? 'index.html' : p);
      if (!f.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
      fs.readFile(f, (e, d) => { if (e) { res.writeHead(404); return res.end('non trovato'); } res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', ...(p.startsWith('/design/') ? { 'cache-control': 'public, max-age=3600' } : {}) }); res.end(d); });
      return;
    }
    json(res, 404, { error: 'non trovato' });
  } catch (e) { json(res, 400, { error: e.message }); }
}).listen(PORT, HOST, () => console.log(`Agentic IP Lab → http://${HOST}:${PORT}  (driver: ${driver ? driver.name : 'sim'})`));

// Uscita pulita: ferma i tick (altrimenti il riconciliatore riapplicherebbe i guasti) e riporta il lab com'era.
let closing = false;
async function bye(sig) {
  if (closing) return; closing = true; clearInterval(tickTimer); clearInterval(agentTimer);
  if (driver && driver.shutdown) {
    console.log(`${sig}: ripristino il lab (porte, metriche, perdite, traffico)…`);
    const ok = await Promise.race([driver.shutdown(), new Promise((r) => setTimeout(() => r(false), 30000))]).catch(() => false);
    console.log(ok ? 'Lab ripristinato.' : 'ATTENZIONE: ripristino incompleto: eseguire «node bin/restore-lab.js --force».');
  }
  process.exit(0);
}
process.on('SIGINT', () => bye('SIGINT')); process.on('SIGTERM', () => bye('SIGTERM'));

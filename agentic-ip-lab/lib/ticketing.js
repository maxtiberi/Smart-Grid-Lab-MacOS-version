'use strict';
// Ticketing/ITSM minimale: ogni azione dell'agente è tracciata.
class Tickets {
  constructor() { this.list = []; this.seq = 0; }
  create(t, title, severity, body) { const tk = { id: `INC-${String(++this.seq).padStart(4, '0')}`, openedAt: t, title, severity, status: 'open', updates: [{ t, text: body }] }; this.list.push(tk); return tk; }
  update(id, t, text, status) { const tk = this.list.find((x) => x.id === id); if (!tk) return null; tk.updates.push({ t, text }); if (status) { tk.status = status; if (status === 'resolved' || status === 'escalated') tk.closedAt = t; } return tk; }
  view() { return this.list.slice(-8).reverse(); }
}
module.exports = { Tickets };

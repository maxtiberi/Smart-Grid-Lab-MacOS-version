// topo-map.js — mappa della rete condivisa da pce.html e services.html (stessa grafica della sezione
// «Topologia e servizi» dell'Agentic IP Lab): fasce per livello, router a cerchio con il simbolo di
// instradamento, collegamenti ortogonali con le sigle L1–L8, RTU, LSP con alone, flusso e frecce.
// La topologia arriva da /api/topology (config.json «topology»): niente coordinate nel codice delle pagine.
//
//   await TopoMap.load()                         topologia (una volta)
//   const g = TopoMap.geometry(topo, liveLinks)  geometria dei link (liveLinks: stato dal pce-bridge, facoltativo)
//   TopoMap.path(g, hops, opts) → {under, over}  una LSP o un percorso disegnato sui link
//   TopoMap.render(svg, {topo, geo, ...})        disegna tutto
(function () {
    'use strict';
    const NR = 26, HQ = 20, MW = 880;
    const esc = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const lkey = (a, b) => [a, b].sort().join('~');
    const GLY_R = '<path class="gly" d="M-17 0H-6M-10-4l4 4-4 4M17 0H6M10-4l-4 4 4 4M0-6V-17M-4-13l4-4 4 4M0 6V17M-4 13l4 4 4-4"/>';
    const GLY_RTU = '<circle class="glyd" cx="-10" cy="-9" r="1.7"/><circle class="glyd" cx="-4.5" cy="-9" r="1.7"/><path class="gly" d="M-11-2H11M-11 4H11M-11 10H4"/>';
    const GLY_SCADA = '<rect class="gly" x="-12" y="-10" width="24" height="15" rx="1.5"/><path class="gly" d="M0 5v5M-7 10H7"/>';
    const PALETTE = ['#7b5fd9', '#a8741a', '#3f8a74', '#4a4a68', '#b4541f', '#6a6a8a'];   // colori delle LSP e dei servizi
    let TOPO = null;

    async function load() {
        if (TOPO) return TOPO;
        const r = await fetch('/api/topology');
        if (!r.ok) throw new Error('topologia non disponibile (HTTP ' + r.status + ')');
        TOPO = await r.json();
        return TOPO;
    }
    const tierOf = (topo, id) => Object.keys(topo.tiers || {}).find(t => topo.tiers[t].includes(id)) || 'sub';

    // liveLinks: [{a, b, up, ab}] dal pce-bridge (TED); senza, i link della topologia con stato sconosciuto
    function geometry(topo, liveLinks) {
        const byKey = Object.fromEntries((topo.links || []).map(l => [lkey(l.a, l.b), l]));
        const links = liveLinks && liveLinks.length ? liveLinks.map(l => ({ a: l.a, b: l.b, up: l.up, ab: l.ab }))
                                                    : (topo.links || []).map(l => ({ a: l.a, b: l.b, up: null }));
        const geo = {};
        for (const l of links) {
            const A = topo.map[l.a], B = topo.map[l.b]; if (!A || !B) continue;
            const a = { x: A[0], y: A[1] }, b = { x: B[0], y: B[1] }, dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
            const t = byKey[lkey(l.a, l.b)] || {}, w = ((t.gbps || 1) >= 10 ? 3 : 2) + (l.up === false ? 1 : 0);
            geo[lkey(l.a, l.b)] = { l, id: t.id || '', a, b, w, px: -dy / len, py: dx / len, ux: dx / len, uy: dy / len };
        }
        return geo;
    }

    const chevron = (x, y, ang, col, sz, k) => `<path opacity="${k}" d="M${-sz} ${-sz * .85}L${sz * .75} 0L${-sz} ${sz * .85}Z" transform="translate(${x} ${y}) rotate(${ang})" fill="${col}" stroke="var(--surface)" stroke-width="1.4" stroke-linejoin="round"/>`;

    // Disegna un percorso (lista di nodi) sui link. style: 'flow' (LSP: alone, flusso, frecce), 'dotted' (LSP dei router),
    // 'igp' (tratteggio). hit: {attr, title} aggiunge una linea invisibile cliccabile per segmento.
    function path(geo, hops, o) {
        const out = { under: [], over: [] }, col = o.color, k = o.k == null ? 1 : o.k, off = o.offset || 0, wide = !!o.selected;
        for (let j = 0; j < hops.length - 1; j++) {
            const g = geo[lkey(hops[j], hops[j + 1])]; if (!g) continue;
            const fwd = g.l.a === hops[j], x1 = g.a.x + g.px * off, y1 = g.a.y + g.py * off, x2 = g.b.x + g.px * off, y2 = g.b.y + g.py * off;
            if (o.style === 'dotted') out.over.push(`<line class="rtl" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="3" opacity="${.75 * k}"/>`);
            else if (o.style === 'igp') out.over.push(`<line class="igp${o.live ? (fwd ? ' live' : ' live rev') : ''}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="3" opacity="${k}"/>`);
            else {
                out.under.push(`<line class="lsp-halo" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="${wide ? 12 : 9}" opacity="${.24 * k}"/>`);
                out.over.push(`<line class="flow${fwd ? '' : ' rev'}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="${wide ? 4 : 3}" opacity="${k}"/>`);
                const f = o.chevron == null ? .35 : o.chevron, s = fwd ? g.a : g.b, e = fwd ? g.b : g.a;
                out.over.push(chevron(s.x + (e.x - s.x) * f + g.px * off, s.y + (e.y - s.y) * f + g.py * off, Math.atan2(e.y - s.y, e.x - s.x) * 180 / Math.PI, col, 7, k));
            }
            if (o.hit) out.over.push(`<line class="hit" ${o.hit.attr} x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"><title>${esc(o.hit.title)}</title></line>`);
        }
        return out;
    }

    // percorso IGP stimato (tutti i link hanno la stessa metrica): ricerca in ampiezza sui link attivi
    function igpPath(geo, from, to) {
        const adj = {};
        for (const g of Object.values(geo)) if (g.l.up !== false) { (adj[g.l.a] = adj[g.l.a] || []).push(g.l.b); (adj[g.l.b] = adj[g.l.b] || []).push(g.l.a); }
        const prev = { [from]: null }, q = [from];
        while (q.length) { const n = q.shift(); if (n === to) break; for (const m of (adj[n] || []).sort()) if (!(m in prev)) { prev[m] = n; q.push(m); } }
        if (!(to in prev)) return [];
        const p = []; for (let n = to; n != null; n = prev[n]) p.unshift(n); return p;
    }

    // opts: topo, geo, nodesUp {id: bool}, hosts (mostra gli RTU), labels {tiers:{core,agg,sub,hosts}, down, missing, delay},
    //       under/over/beforeNodes/top (stringhe SVG), linkLabel(g) → SVG o null, linkTitle(g) → riga in più nel tooltip,
    //       nodeSub(id) → testo sotto il nome, nodeTitle(id) → tooltip del router, nodeAttr(id) → attributi in più sul router,
    //       hostSub(host) → testo sotto il nome dell'RTU, hostTitle(host) → tooltip dell'RTU,
    //       scada (topology.scada) → fascia del centro di controllo con i due uplink, scadaAttr → attributi in più sul simbolo
    function render(svg, o) {
        const { topo, geo } = o, L = o.labels || {}, nodesUp = o.nodesUp || {}, MH = o.hosts ? 548 : 440;
        svg.setAttribute('viewBox', `0 0 ${MW} ${MH}`);
        let h = '<defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect class="hbg" width="6" height="6"/><line class="hln" x1="0" y1="0" x2="0" y2="6"/></pattern></defs>';
        const band = (y0, y1, t, sub) => `<rect class="band" x="8" y="${y0}" width="${MW - 16}" height="${y1 - y0}" rx="4"/><text class="tl1" x="26" y="${y0 + 29}">${esc(t)}</text><text class="tl2" x="26" y="${y0 + 46}">${esc(sub)}</text>`;
        const TIERS = [['core', 'Core', 'IP/MPLS'], ['agg', 'Aggregazione', 'PE/P, SR-TE'], ['sub', 'Accesso', 'IS-IS']];
        for (const [role, name, sub] of TIERS) {
            const ys = Object.keys(topo.map).filter(id => tierOf(topo, id) === role).map(id => topo.map[id][1]);
            if (ys.length) h += band(Math.min(...ys) - 52, Math.max(...ys) + (role === 'sub' ? 66 : 52), (L.tiers && L.tiers[role]) || name, sub);
        }
        if (o.scada) {      // come nella mappa dell'Agentic IP Lab: in alto, con gli uplink a gomito verso i due router di core
            const S = o.scada, [sx, sy] = S.pos;
            h += band(8, 86, (L.tiers && L.tiers.scada) || 'Supervisione', 'SCADA');
            S.uplinks.forEach((u, i) => {
                const [nx, ny] = topo.map[u.node], lft = nx < sx, x0 = sx + (lft ? -48 : 48);
                h += `<path class="acc${i ? ' bk' : ''}" d="M${x0} ${sy}H${nx}V${ny - NR}"/><text class="at" x="${x0 + (lft ? -12 : 12)}" y="${sy - 8}" text-anchor="${lft ? 'end' : 'start'}">${esc(u.hostIf)}, ${esc(i ? L.backup || 'backup' : L.primary || 'primario')}</text>`;
            });
        }
        const sites = Object.entries(topo.sites || {}).filter(([k, s]) => !k.startsWith('_') && s.hostPos);
        if (o.hosts) {
            h += band(440, MH - 8, (L.tiers && L.tiers.hosts) || 'Apparati', 'RTU');
            for (const [node, s] of sites) h += `<line class="acc" x1="${s.hostPos[0]}" y1="${s.hostPos[1] - HQ}" x2="${topo.map[node][0]}" y2="${topo.map[node][1] + NR}"/>`;
        }
        for (const g of Object.values(geo)) {
            const { l, a, b, w } = g;
            const extra = o.linkTitle ? o.linkTitle(g) : '';
            h += `<g><title>${esc(l.a)} ↔ ${esc(l.b)}${l.ab ? `\nIGP ${l.ab.igp || '-'} · TE ${l.ab.te || '-'} · ${esc(L.delay || 'ritardo')} ${l.ab.delay_us || '-'} µs` : ''}${extra ? '\n' + esc(extra) : ''}</title>`
               + `<line class="lk${l.up === false ? ' crit' : ''}" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke-width="${w}"${l.up === false ? ' stroke-dasharray="7 5"' : ''}/></g>`;
        }
        h += (o.under || '') + (o.over || '');
        h += '<g class="chip">';
        for (const g of Object.values(geo)) {
            const custom = o.linkLabel ? o.linkLabel(g) : null;
            if (custom != null) { h += custom; continue; }
            const { l, a, b } = g, mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, hz = Math.abs(g.ux) > Math.abs(g.uy);
            if (l.up === false) h += chip(mx, my, `${g.id} ${L.down || 'giù'}`, 'var(--crit)', '✕', 'var(--crit)');
            else h += `<text class="idt" x="${hz ? mx : mx + 16}" y="${hz ? my + 20 : my + 4.5}">${esc(g.id)}</text>`;
        }
        h += '</g>' + (o.beforeNodes || '');
        const side = x => x < 460 ? 'l' : x > 540 ? 'r' : 'b';
        for (const [id, [x, y]] of Object.entries(topo.map)) {
            const up = nodesUp[id] !== false, sd = side(x), tx = sd === 'l' ? x - 36 : sd === 'r' ? x + 36 : x, ty = sd === 'b' ? y + 45 : y + 5, ta = sd === 'l' ? 'end' : sd === 'r' ? 'start' : 'middle';
            const sub = up ? (o.nodeSub ? o.nodeSub(id) : '') : '';
            h += `<g class="node ${tierOf(topo, id)}${up ? '' : ' down'}"${o.nodeAttr ? ' ' + o.nodeAttr(id) : ''}><title>${esc(o.nodeTitle ? o.nodeTitle(id) : id)}</title><circle class="body" cx="${x}" cy="${y}" r="${NR}"/><g transform="translate(${x} ${y})">${GLY_R}</g>`
               + `<text class="nn" x="${tx}" y="${ty}" text-anchor="${ta}">${esc(id)}</text>`
               + (sub ? `<text class="ns" x="${tx}" y="${ty + 15}" text-anchor="${ta}">${esc(sub)}</text>` : '')
               + (up ? '' : `<text class="nd" x="${tx}" y="${ty + 15}" text-anchor="${ta}"><tspan style="fill:var(--crit)">✕</tspan> ${esc(L.missing || 'assente dal TED')}</text>`) + '</g>';
        }
        if (o.hosts) for (const [, s] of sites) {
            const [x, y] = s.hostPos, lft = x < 500;
            const hx = lft ? x + 30 : x - 30, ha = lft ? 'start' : 'end', sub = o.hostSub ? o.hostSub(s.host) : '';
            h += `<g class="node"><title>${esc(o.hostTitle ? o.hostTitle(s.host) : s.host)}</title><rect class="body" x="${x - HQ}" y="${y - HQ}" width="${2 * HQ}" height="${2 * HQ}" rx="5"/><g transform="translate(${x} ${y})">${GLY_RTU}</g><text class="hn" x="${hx}" y="${sub ? y - 2 : y + 5}" text-anchor="${ha}">${esc(s.host)}</text>`
               + (sub ? `<text class="ns" x="${hx}" y="${y + 14}" text-anchor="${ha}">${esc(sub)}</text>` : '')
               + (o.hostBadge && o.hostBadge(s.host) ? arduino(x - HQ, y - HQ) : '') + '</g>';
        }
        if (o.scada) {
            const [x, y] = o.scada.pos;
            h += `<g class="node" ${o.scadaAttr || ''}><rect class="body" x="${x - 48}" y="${y - 19}" width="96" height="38" rx="5"/><g transform="translate(${x - 28} ${y + 1})">${GLY_SCADA}</g><text class="hn" x="${x - 10}" y="${y + 5}" style="stroke:none">${esc(o.scada.host)}</text></g>`;
        }
        h += o.top || '';
        svg.innerHTML = h;
    }
    // etichetta di link a «chip» (metriche, link giù), come nella mappa dell'Agentic IP Lab
    // simbolo Arduino (∞ con − e +) sull'angolo di un RTU servito dalla scheda fisica (Arduino UNO Q)
    function arduino(x, y, r = 9) {
        const k = r / 8, w = 1.2 * k;
        return `<g class="arduino-badge" transform="translate(${x} ${y})"><circle r="${r}" fill="#00979D" stroke="#fff" stroke-width="${w}"/>`
            + `<circle cx="${-2.6 * k}" r="${2.6 * k}" fill="none" stroke="#fff" stroke-width="${w}"/><circle cx="${2.6 * k}" r="${2.6 * k}" fill="none" stroke="#fff" stroke-width="${w}"/>`
            + `<path d="M${-3.7 * k} 0H${-1.5 * k}M${1.5 * k} 0H${3.7 * k}M${2.6 * k} ${-1.1 * k}V${1.1 * k}" stroke="#fff" stroke-width="${0.8 * k}"/></g>`;
    }
    function chip(mx, my, txt, stroke, icon, iconColor) {
        const w = Math.max(64, txt.length * 6.9 + 34);
        return `<g aria-hidden="true"><rect class="chipbg" x="${mx - w / 2}" y="${my - 12}" width="${w}" height="24" rx="3" stroke="${stroke}"/><text class="chipt" x="${mx}" y="${my + 4.5}"><tspan fill="${iconColor}">${icon}</tspan> ${esc(txt)}</text></g>`;
    }
    const swatch = (c, extra) => `<svg viewBox="0 0 34 10" aria-hidden="true"><line x1="2" y1="5" x2="32" y2="5" stroke="${c}" stroke-width="3" stroke-linecap="round" ${extra || ''}/></svg>`;
    const swatchLsp = c => `<svg viewBox="0 0 34 14" aria-hidden="true"><line x1="2" y1="7" x2="32" y2="7" stroke="${c}" stroke-width="11" opacity=".24" stroke-linecap="round"/><line x1="3" y1="7" x2="31" y2="7" stroke="${c}" stroke-width="3" stroke-dasharray="9 8"/></svg>`;

    window.TopoMap = { load, geometry, path, igpPath, render, chip, arduino, swatch, swatchLsp, lkey, esc, PALETTE, NR, HQ };
})();

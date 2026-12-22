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

    const chevron = (x, y, ang, col, sz) => `<path d="M${-sz} ${-sz * .85}L${sz * .75} 0L${-sz} ${sz * .85}Z" transform="translate(${x} ${y}) rotate(${ang})" fill="${col}" stroke="var(--surface)" stroke-width="1.4" stroke-linejoin="round"/>`;

    // Disegna un percorso (lista di nodi) sui link. style: 'flow' (LSP: alone, flusso, frecce), 'dotted' (LSP dei router),
    // 'igp' (tratteggio). hit: {attr, title} aggiunge una linea invisibile cliccabile per segmento.
    function path(geo, hops, o) {
        const out = { under: [], over: [] }, col = o.color, k = o.k == null ? 1 : o.k, off = o.offset || 0, wide = !!o.selected;
        for (let j = 0; j < hops.length - 1; j++) {
            const g = geo[lkey(hops[j], hops[j + 1])]; if (!g) continue;
            const fwd = g.l.a === hops[j], x1 = g.a.x + g.px * off, y1 = g.a.y + g.py * off, x2 = g.b.x + g.px * off, y2 = g.b.y + g.py * off;
            if (o.style === 'dotted') out.over.push(`<line class="rtl" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="3" opacity="${.75 * k}"/>`);
            else if (o.style === 'igp') out.over.push(`<line class="igp" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="3" opacity="${k}"/>`);
            else {
                out.under.push(`<line class="lsp-halo" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="${wide ? 12 : 9}" opacity="${.24 * k}"/>`);
                out.over.push(`<line class="flow${fwd ? '' : ' rev'}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="${wide ? 4 : 3}" opacity="${k}"/>`);
                const f = o.chevron == null ? .35 : o.chevron, s = fwd ? g.a : g.b, e = fwd ? g.b : g.a;
                out.over.push(chevron(s.x + (e.x - s.x) * f + g.px * off, s.y + (e.y - s.y) * f + g.py * off, Math.atan2(e.y - s.y, e.x - s.x) * 180 / Math.PI, col, 7));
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

    // ── stile «cometa luminosa» (services.html): corsie, tracciati arrotondati, scia animata in CSS ──
    const r1 = n => Math.round(n * 10) / 10;
    // polilinea spostata di lato di «off» px (positivo = a destra nel senso di marcia); agli spigoli segue la bisettrice
    function offsetPts(pts, off) {
        const n = [];
        for (let i = 0; i < pts.length - 1; i++) { const dx = pts[i + 1][0] - pts[i][0], dy = pts[i + 1][1] - pts[i][1], l = Math.hypot(dx, dy) || 1; n.push([-dy / l, dx / l]); }
        return pts.map((p, i) => {
            if (i === 0) return [p[0] + n[0][0] * off, p[1] + n[0][1] * off];
            if (i === pts.length - 1) return [p[0] + n[i - 1][0] * off, p[1] + n[i - 1][1] * off];
            const a = n[i - 1], b = n[i];
            if (Math.abs(a[0] * b[1] - a[1] * b[0]) < 1e-6) return [p[0] + b[0] * off, p[1] + b[1] * off];
            const k = off / (1 + a[0] * b[0] + a[1] * b[1]);
            return [p[0] + (a[0] + b[0]) * k, p[1] + (a[1] + b[1]) * k];
        });
    }
    // tracciato SVG con gli spigoli arrotondati (raggio rad)
    function pathD(pts, rad) {
        let d = `M${r1(pts[0][0])} ${r1(pts[0][1])}`;
        for (let i = 1; i < pts.length - 1; i++) {
            const p = pts[i], a = pts[i - 1], b = pts[i + 1], u = [p[0] - a[0], p[1] - a[1]], v = [b[0] - p[0], b[1] - p[1]], lu = Math.hypot(...u), lv = Math.hypot(...v);
            if (!rad || Math.abs(u[0] * v[1] - u[1] * v[0]) < 1e-6) { d += ` L${r1(p[0])} ${r1(p[1])}`; continue; }
            const r = Math.min(rad, lu / 2, lv / 2);
            d += ` L${r1(p[0] - u[0] / lu * r)} ${r1(p[1] - u[1] / lu * r)} Q${r1(p[0])} ${r1(p[1])} ${r1(p[0] + v[0] / lv * r)} ${r1(p[1] + v[1] / lv * r)}`;
        }
        const z = pts[pts.length - 1];
        return d + ` L${r1(z[0])} ${r1(z[1])}`;
    }
    const plen = pts => pts.slice(1).reduce((t, p, i) => t + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);
    // condotto di un servizio (sotto): alone morbido e linea centrale (tratteggiata se dashed)
    function tube(pts, o) {
        const d = pathD(pts, 14), k = o.k == null ? 1 : o.k;
        return `<path class="comet-tube" d="${d}" stroke="${o.color}" stroke-width="${o.selected ? 16 : 13}" opacity="${r1(.15 * k * 100) / 100}"/>`
             + `<path class="comet-core" d="${d}" stroke="${o.color}" opacity="${r1(.5 * k * 100) / 100}"${o.dashed ? ' stroke-dasharray="7 6"' : ''}/>`;
    }
    // cometa (sopra): quattro tratti sovrapposti di lunghezza decrescente con la testa allineata = scia sfumata.
    // Animazione SVG nativa (<animate>): i tempi sono relativi all'orologio dell'<svg>, che sopravvive ai ridisegni,
    // quindi aggiornare la mappa non fa ripartire la cometa. Con «riduci movimento» la cometa non viene disegnata.
    const REDUCE = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    function comet(pts, o) {
        if (REDUCE) return '';
        const d = pathD(pts, 14), k = o.k == null ? 1 : o.k, dur = r1(Math.max(1.5, plen(pts) / (o.speed || 140)));
        const begin = r1(-((o.phase || 0) % dur));
        let h = '';
        for (const [len, w, op] of [[90, 4, .18], [45, 4, .38], [18, 4.5, .75], [5, 6, 1]])
            h += `<path class="comet" d="${d}" pathLength="1000" stroke="${o.color}" stroke-width="${w}" opacity="${r1(op * k * 100) / 100}" stroke-dasharray="${len} ${1000 - len}" stroke-dashoffset="${len}">`
               + `<animate attributeName="stroke-dashoffset" from="${len}" to="${len - 1000}" dur="${dur}s" begin="${begin}s" repeatCount="indefinite"/></path>`;
        return h;
    }

    // opts: topo, geo, nodesUp {id: bool}, hosts (mostra gli RTU), labels {tiers:{core,agg,sub,hosts}, down, missing, delay},
    //       under/over/beforeNodes/top (stringhe SVG), linkLabel(g) → SVG o null, linkTitle(g) → riga in più nel tooltip,
    //       nodeSub(id) → testo sotto il nome, nodeTitle(id) → tooltip del router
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
            h += `<g class="node ${tierOf(topo, id)}${up ? '' : ' down'}"><title>${esc(o.nodeTitle ? o.nodeTitle(id) : id)}</title><circle class="body" cx="${x}" cy="${y}" r="${NR}"/><g transform="translate(${x} ${y})">${GLY_R}</g>`
               + `<text class="nn" x="${tx}" y="${ty}" text-anchor="${ta}">${esc(id)}</text>`
               + (sub ? `<text class="ns" x="${tx}" y="${ty + 15}" text-anchor="${ta}">${esc(sub)}</text>` : '')
               + (up ? '' : `<text class="nd" x="${tx}" y="${ty + 15}" text-anchor="${ta}"><tspan style="fill:var(--crit)">✕</tspan> ${esc(L.missing || 'assente dal TED')}</text>`) + '</g>';
        }
        if (o.hosts) for (const [, s] of sites) {
            const [x, y] = s.hostPos, lft = x < 500;
            h += `<g class="node"><rect class="body" x="${x - HQ}" y="${y - HQ}" width="${2 * HQ}" height="${2 * HQ}" rx="5"/><g transform="translate(${x} ${y})">${GLY_RTU}</g><text class="hn" x="${lft ? x + 30 : x - 30}" y="${y + 5}" text-anchor="${lft ? 'start' : 'end'}">${esc(s.host)}</text></g>`;
        }
        h += o.top || '';
        svg.innerHTML = h;
    }
    // etichetta di link a «chip» (metriche, link giù), come nella mappa dell'Agentic IP Lab
    function chip(mx, my, txt, stroke, icon, iconColor) {
        const w = Math.max(64, txt.length * 6.9 + 34);
        return `<g aria-hidden="true"><rect class="chipbg" x="${mx - w / 2}" y="${my - 12}" width="${w}" height="24" rx="3" stroke="${stroke}"/><text class="chipt" x="${mx}" y="${my + 4.5}"><tspan fill="${iconColor}">${icon}</tspan> ${esc(txt)}</text></g>`;
    }
    const swatch = (c, extra) => `<svg viewBox="0 0 34 10" aria-hidden="true"><line x1="2" y1="5" x2="32" y2="5" stroke="${c}" stroke-width="3" stroke-linecap="round" ${extra || ''}/></svg>`;
    const swatchLsp = c => `<svg viewBox="0 0 34 14" aria-hidden="true"><line x1="2" y1="7" x2="32" y2="7" stroke="${c}" stroke-width="11" opacity=".24" stroke-linecap="round"/><line x1="3" y1="7" x2="31" y2="7" stroke="${c}" stroke-width="3" stroke-dasharray="9 8"/></svg>`;

    window.TopoMap = { load, geometry, path, igpPath, render, chip, swatch, swatchLsp, lkey, esc, PALETTE, NR, offsetPts, pathD, tube, comet };
})();

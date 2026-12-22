// rtu-fisica.js — marks RTU1 with the Arduino badge when the SCADA channel of RTU1 is served by the
// physical Arduino UNO Q (./lab.sh rtu fisica). Polls /api/rtu1/mode (ping-service.js) every 10 s.
// Works on sinottico.html and smart-grid.html; does nothing if the elements are missing.
(function () {
    const SVGNS = 'http://www.w3.org/2000/svg';
    const TEAL = '#00979D';
    const TIP = 'SCADA channel (IEC 104, 192.168.200.20) served by the physical Arduino UNO Q — GOOSE stays on the RTU1 container';

    function svgBadge(x, y, r) {
        const g = document.createElementNS(SVGNS, 'g');
        g.setAttribute('class', 'arduino-badge');
        g.setAttribute('transform', `translate(${x}, ${y})`);
        const s = r / 8;   // drawn for r = 8
        g.innerHTML =
            `<title>${TIP}</title>` +
            `<circle r="${r}" fill="${TEAL}" stroke="#fff" stroke-width="${1.2 * s}"/>` +
            `<circle cx="${-2.6 * s}" r="${2.6 * s}" fill="none" stroke="#fff" stroke-width="${1.2 * s}"/>` +
            `<circle cx="${2.6 * s}"  r="${2.6 * s}" fill="none" stroke="#fff" stroke-width="${1.2 * s}"/>` +
            `<path d="M${-3.7 * s} 0H${-1.5 * s}M${1.5 * s} 0H${3.7 * s}M${2.6 * s} ${-1.1 * s}V${1.1 * s}" stroke="#fff" stroke-width="${0.8 * s}"/>`;
        return g;
    }
    function svgLabel(x, y, anchor) {
        const t = document.createElementNS(SVGNS, 'text');
        t.setAttribute('class', 'arduino-label');
        t.setAttribute('x', x); t.setAttribute('y', y);
        t.setAttribute('text-anchor', anchor);
        t.setAttribute('fill', TEAL);
        t.setAttribute('font-size', '10');
        t.setAttribute('font-weight', '700');
        t.textContent = 'Arduino UNO Q';
        return t;
    }

    function targets() {
        const out = [];
        // sinottico.html: network view node
        const n1 = document.getElementById('mpls-node-rtu1');
        if (n1) out.push({ el: n1, badge: [-21, -21, 9], label: [-30, 35, 'end'] });
        // smart-grid.html: MPLS view node (the RTU node whose label is RTU1)
        document.querySelectorAll('g.mpls-node-rtu').forEach(g => {
            const lbl = g.querySelector('.mpls-node-label');
            if (lbl && lbl.textContent.trim() === 'RTU1') out.push({ el: g, badge: [-26, -16, 7], label: [-30, 30, 'end'] });
        });
        return out;
    }

    function setPhysical(on) {
        document.body.classList.toggle('rtu1-fisica', on);
        for (const t of targets()) {
            t.el.querySelectorAll('.arduino-badge, .arduino-label').forEach(e => e.remove());
            if (on) {
                t.el.appendChild(svgBadge(...t.badge));
                t.el.appendChild(svgLabel(...t.label));
            }
        }
        // SCADA panel: "RTU1 Slave" card header
        const hdr = document.querySelector('#scada-iec-rtu-card .scada-iec-node-header');
        if (hdr) {
            hdr.querySelectorAll('.arduino-chip').forEach(e => e.remove());
            if (on) {
                const chip = document.createElement('span');
                chip.className = 'arduino-chip';
                chip.title = TIP;
                chip.textContent = '∞ Arduino UNO Q';
                chip.style.cssText = `margin-left:8px;padding:1px 7px;border-radius:9px;background:${TEAL};` +
                                     'color:#fff;font-size:11px;font-weight:700;white-space:nowrap';
                hdr.appendChild(chip);
            }
        }
    }

    let last = null;
    async function poll() {
        try {
            const r = await fetch(`${window.location.origin}/api/rtu1/mode`, { signal: AbortSignal.timeout(6000) });
            const d = await r.json();
            const on = d.mode === 'fisica';
            if (on !== last) { setPhysical(on); last = on; }
        } catch (e) { /* ping-service not reachable: leave as is */ }
    }
    function start() { poll(); setInterval(poll, 10000); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

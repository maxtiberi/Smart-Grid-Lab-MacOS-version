/* Sinottico — annunciator for the Smart Grid control board.
 *
 * The dashboard scripts (smart-grid.js, turbine-control.js) already keep the state of every
 * subsystem in the page. This file only reads that state and shows it in the head of the board,
 * one window per subsystem, following the usual annunciator sequence:
 *
 *   normal  window dark
 *   alarm   window lit and flashing until someone selects it (acknowledge)
 *   acked   window lit, steady, until the condition clears
 *
 * It also dresses the MPLS map: the dashboard scripts mark what happens on the drawing (failed
 * links, the GOOSE path, the SCADA uplink in use) and this file turns those marks into the
 * board's signs: hatched devices, a row of dots beside the links, the path in words.
 *
 * It changes nothing in the lab and makes no network calls.
 */
(function () {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const text = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
    const has = (el, cls) => !!el && el.classList.contains(cls);

    // "25%" while some transmission units have lost their MPLS path, otherwise ''.
    const transmissionLoss = () => {
        const row = $('transmissionReduction');
        return row && row.style.display !== 'none' ? text($('transmissionReductionValue')) : '';
    };

    // Each reader returns [level, state text]; level is normal | idle | warn | alarm.
    const READ = {
        grid() {
            const status = $('gridStatus');
            const loss = transmissionLoss();
            if (text(status) === 'online') {
                const mw = Number(text($('totalOutput'))) || 0;
                return loss ? ['warn', `online, ${loss} transmission lost`]
                            : ['normal', `online, ${mw.toLocaleString('en-US')} MW`];
            }
            if (has(status, 'stat-value-fault')) return ['alarm', 'offline, path lost'];
            return loss ? ['alarm', `${loss} transmission lost`] : ['idle', 'offline'];
        },
        turbine() {
            const button = $('turbineToggleButton');
            if (!button) return ['idle', 'no data'];
            return has(button, 'running')
                ? ['normal', `running, ${text($('turbineRpmValue')).toLowerCase()}`]
                : ['idle', 'stopped'];
        },
        breaker() {
            return has($('teleprotection-state-text'), 'open') ? ['alarm', 'open, comm loss'] : ['normal', 'closed'];
        },
        mpls() {
            if (has($('mpls-sim-badge'), 'mpls-sim-badge-active')) return ['alarm', 'ACCESS1-1 isolated'];
            if (has(document.querySelector('.mpls-section'), 'mpls-comm-loss')) return ['alarm', 'path lost'];
            const down = document.querySelectorAll('.mpls-diagram .mpls-link-fault').length;
            if (down) return ['alarm', `${down} link${down > 1 ? 's' : ''} down`];
            if (transmissionLoss()) return ['alarm', 'access router unreachable'];
            const bar = document.querySelector('#mpls-lspbar .lspbar');
            if (!bar) return ['idle', 'reading'];
            if (has(bar, 'down') || bar.querySelector('.lsp-pill.crit')) return ['alarm', 'LSP down'];
            if (!text(bar).includes('LSP up')) return ['warn', 'LSP state unknown'];
            return has(bar, 'new') ? ['warn', 'LSP rerouted'] : ['normal', 'LSP up'];
        },
        goose() {
            const ind = [$('tpt1-trip-ind'), $('tpt2-trip-ind')];
            const tripped = ['RTU1', 'RTU2'].filter((_, i) => has(ind[i], 'tripped'));
            if (tripped.length) return ['alarm', `${tripped.join(' and ')} tripped`];
            if (ind.some((el) => has(el, 'comm-loss'))) return ['alarm', 'link down'];
            const cards = [$('tpt-card-rtu1'), $('tpt-card-rtu2')];
            const dots = [$('tpt-dot-rtu1'), $('tpt-dot-rtu2')];
            if (dots.every((el) => has(el, 'running'))) return ['normal', 'armed'];
            if (dots.some((el) => has(el, 'running'))) return ['warn', 'one RTU offline'];
            return cards.some((el) => has(el, 'tpt-offline')) ? ['idle', 'daemon offline'] : ['idle', 'not started'];
        },
        scada() {
            const badge = $('scada-session-badge');
            if (has(badge, 'failover')) return ['warn', 'on backup path'];
            if (has(badge, 'up')) return ['normal', 'session up'];
            return /connecting/i.test(text(badge)) ? ['warn', 'connecting'] : ['idle', 'offline'];
        },
        backend() {
            const state = ($('ping-svc-status') || {}).dataset?.state;
            if (state === 'running') return ['normal', `running on port ${location.port || '3000'}`];
            return state === 'offline' ? ['alarm', 'not responding'] : ['idle', 'checking'];
        },
    };

    const windows = [...document.querySelectorAll('.ann[data-ann]')];
    const live = $('ann-live');
    const loadedAt = Date.now();
    const SETTLE_MS = 4000;   // alarms already present when the page opens come up steady, not flashing

    function refresh() {
        for (const win of windows) {
            const read = READ[win.dataset.ann];
            if (!read) continue;
            let level, state;
            try { [level, state] = read(); } catch { [level, state] = ['idle', 'no data']; }

            if (win.dataset.state !== state) {
                win.dataset.state = state;
                win.querySelector('.ann-state').textContent = state;
            }
            const previous = win.dataset.level;
            if (previous === level) continue;
            win.dataset.level = level;

            const legend = text(win.querySelector('.ann-legend'));
            if (level === 'alarm') {
                const settling = Date.now() - loadedAt < SETTLE_MS;
                win.dataset.ack = settling ? 'true' : 'false';
                if (live && !settling) live.textContent = `Alarm: ${legend}, ${state}.`;
            } else {
                delete win.dataset.ack;
                if (live && previous === 'alarm') live.textContent = `${legend} cleared: ${state}.`;
            }
        }
        for (const slider of sliders) slider.style.setProperty('--pct', `${slider.value}%`);
        refreshMap();
    }

    // Selecting a window acknowledges its alarm (and, for links, jumps to the bay).
    for (const win of windows) {
        win.addEventListener('click', () => {
            if (win.dataset.ack === 'false') win.dataset.ack = 'true';
        });
    }

    // Range inputs: expose the value as --pct so the track can show how far it is.
    const sliders = [...document.querySelectorAll('input[type="range"]')];
    for (const slider of sliders) {
        slider.addEventListener('input', () => slider.style.setProperty('--pct', `${slider.value}%`));
    }

    // Anchors must land below the sticky head.
    const head = document.querySelector('.board-head');
    const setHeadHeight = () => {
        if (head) document.documentElement.style.setProperty('--head-h', `${head.offsetHeight}px`);
    };
    setHeadHeight();
    window.addEventListener('resize', setHeadHeight);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(setHeadHeight);

    // ── MPLS map ─────────────────────────────────────────────────────────────────────────────
    const bay = $('bay-mpls');
    const mapSvg = document.querySelector('.net-map');
    const NODE_NAMES = {
        rtu1: 'RTU1', rtu2: 'RTU2', 'a1-1': 'ACCESS1-1', 'a1-2': 'ACCESS1-2', 'a1-3': 'ACCESS1-3',
        acc1: 'SR1-ACC1', acc2: 'SR1-ACC2', dc1: 'dc1', dc2: 'dc2',
    };
    const LINK_ENDS = /^link-(dc[12]|acc[12]|a1-[123]|rtu[12])-(dc[12]|acc[12]|a1-[123]|rtu[12])$/;
    const num = (el, name) => Number(el.getAttribute(name));

    // Every physical link of the drawing, with the two devices it joins.
    const links = mapSvg ? [...mapSvg.querySelectorAll('.net-link')].map((el) => {
        const ends = LINK_ENDS.exec(el.id) || [];
        return { el, a: ends[1], b: ends[2], x1: num(el, 'x1'), y1: num(el, 'y1'), x2: num(el, 'x2'), y2: num(el, 'y2') };
    }) : [];

    // "Show" switches: LSP, traffic, ports and addresses.
    for (const chip of document.querySelectorAll('.net-chip')) {
        chip.addEventListener('click', () => {
            const on = chip.getAttribute('aria-pressed') !== 'true';
            chip.setAttribute('aria-pressed', String(on));
            if (bay) bay.dataset[chip.dataset.layer] = on ? 'on' : 'off';
        });
    }

    const setTag = (el, label, cls) => {
        if (!el) return;
        if (el.textContent !== label) el.textContent = label;
        el.setAttribute('class', `net-uplink-tag${cls ? ' ' + cls : ''}`);
    };

    // Where two straight runs meet, or null when they are parallel.
    function corner(a, b, c, d) {
        const den = (a.x - b.x) * (c.y - d.y) - (a.y - b.y) * (c.x - d.x);
        if (Math.abs(den) < 1e-6) return null;
        const t = ((a.x - c.x) * (c.y - d.y) - (a.y - c.y) * (c.x - d.x)) / den;
        return { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
    }

    // The GOOSE path: smart-grid.js draws one line per hop, from RTU1 to RTU2, on the links.
    // Here the hops become one row of dots running beside the links, and the path in words.
    const TRAFFIC_OFFSET = 10;
    function drawTraffic(hops, noPath) {
        const runs = [];
        const names = [NODE_NAMES.rtu1];
        let at = 'rtu1';
        for (const hop of hops) {
            const x1 = num(hop, 'x1'), y1 = num(hop, 'y1'), x2 = num(hop, 'x2'), y2 = num(hop, 'y2');
            const len = Math.hypot(x2 - x1, y2 - y1) || 1;
            const nx = -(y2 - y1) / len * TRAFFIC_OFFSET, ny = (x2 - x1) / len * TRAFFIC_OFFSET;   // to the right of travel
            runs.push([{ x: x1 + nx, y: y1 + ny }, { x: x2 + nx, y: y2 + ny }]);
            const link = links.find((l) => (l.x1 === x1 && l.y1 === y1 && l.x2 === x2 && l.y2 === y2)
                                        || (l.x1 === x2 && l.y1 === y2 && l.x2 === x1 && l.y2 === y1));
            if (link) {
                at = link.a === at ? link.b : link.a;
                names.push(NODE_NAMES[at] || at);
            }
        }
        const points = [];
        runs.forEach((run, i) => {
            if (i > 0) {
                const bend = corner(runs[i - 1][0], runs[i - 1][1], run[0], run[1]);
                if (bend) points.push(bend);
            }
            points.push(run[0], run[1]);
        });
        const traffic = $('net-traffic');
        if (traffic) traffic.setAttribute('d', points.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(''));

        const path = $('net-path'), where = $('net-path-text'), note = $('net-path-note');
        if (!path || !where || !note) return;
        if (hops.length) {
            const rerouted = hops.some((hop) => has(hop, 'mpls-path-seg-rerouted'));
            path.dataset.level = rerouted ? 'warn' : 'normal';
            where.textContent = names.join(' › ');
            note.textContent = `${hops.length} hops, ${rerouted ? 'rerouted around a failed link' : 'shortest path'}`;
        } else if (noPath) {
            path.dataset.level = 'alarm';
            where.textContent = 'no path between RTU1 and RTU2';
            note.textContent = 'GOOSE comm loss';
        } else {
            path.dataset.level = 'idle';
            where.textContent = 'not shown while the GOOSE daemon is stopped';
            note.textContent = '';
        }
    }

    let trafficKey = null;
    function refreshMap() {
        if (!mapSvg) return;

        // A device whose links are all down is cut off from the network.
        for (const node of mapSvg.querySelectorAll('.net-node[data-node]')) {
            const own = links.filter((l) => l.a === node.dataset.node || l.b === node.dataset.node);
            node.classList.toggle('is-isolated', own.length > 0 && own.every((l) => has(l.el, 'mpls-link-fault')));
        }

        // RTU lamps follow the GOOSE daemons; they light only when something is not normal.
        for (const n of [1, 2]) {
            const node = $(`mpls-node-rtu${n}`), dot = $(`tpt-dot-rtu${n}`);
            if (!node) continue;
            node.dataset.state = has(dot, 'tripped') ? 'trip' : has(dot, 'commloss') ? 'loss' : has(dot, 'running') ? 'ok' : 'off';
        }

        // SCADA: which uplink carries the session, if any.
        const sessionUp = has($('scada-svg-led'), 'mpls-led-ok');
        const onBackup = sessionUp && has($('scada-eth1-link'), 'scada-link-active');
        mapSvg.dataset.scada = !sessionUp ? 'idle' : onBackup ? 'backup' : 'primary';
        setTag($('net-eth1-tag'), !sessionUp ? 'eth1' : onBackup ? 'eth1, in use as backup' : 'eth1, standby', onBackup ? 'is-backup' : '');
        setTag($('net-eth2-tag'), !sessionUp ? 'eth2' : onBackup ? 'eth2, standby' : 'eth2, in use', sessionUp && !onBackup ? 'is-active' : '');

        // GOOSE path: redraw only when the hops or the "no path" notice change.
        const hops = [...mapSvg.querySelectorAll('#mpls-path-highlight line')];
        const group = $('mpls-path-status-group');
        const noPath = !hops.length && !!group && group.getAttribute('visibility') !== 'hidden';
        const key = hops.map((hop) => ['x1', 'y1', 'x2', 'y2', 'class'].map((a) => hop.getAttribute(a)).join(',')).join('|') + `#${noPath}`;
        if (key !== trafficKey) {
            trafficKey = key;
            drawTraffic(hops, noPath);
        }
    }

    refresh();
    setInterval(refresh, 400);
})();

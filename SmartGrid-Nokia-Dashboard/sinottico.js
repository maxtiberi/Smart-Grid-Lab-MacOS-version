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

    refresh();
    setInterval(refresh, 400);
})();

/* @ds-bundle: {"format":4,"namespace":"Modernist_modern","components":[],"sourceHashes":{"smartgrid.js":"2fd6169dbba6"},"inlinedExternals":[],"unexposedExports":[]} */

(() => {

const __ds_ns = (window.Modernist_modern = window.Modernist_modern || {});

const __ds_scope = {};

(__ds_ns.__errors = __ds_ns.__errors || []);

// smartgrid.js
try { (() => {
(() => {
  const $ = id => document.getElementById(id);
  const P = {
    loc: 'L1',
    pos: 90,
    type: '3F',
    scheme: 'POTT',
    chan: 'ok'
  };
  const PRESETS = [{
    loc: 'L1',
    pos: 90,
    type: '3F',
    scheme: 'POTT',
    chan: 'ok'
  }, {
    loc: 'L1',
    pos: 90,
    type: '3F',
    scheme: 'POTT',
    chan: 'failed'
  }, {
    loc: 'L4',
    pos: 90,
    type: '1F',
    scheme: 'DCB',
    chan: 'failed'
  }, {
    loc: 'L1',
    pos: 50,
    type: '2F',
    scheme: '87L',
    chan: 'degraded'
  }];
  const LAT = {
    ok: 8,
    degraded: 35,
    failed: Infinity
  };
  const CCT = {
    '3F': 160,
    '2F': 250,
    '1F': 500
  };
  const VF = {
    '3F': 0.18,
    '2F': 0.52,
    '1F': 0.74
  };
  const TYPE = {
    '3F': 'trifase',
    '2F': 'bifase',
    '1F': 'monofase a terra'
  };
  const TP = 20,
    TZ2 = 400,
    TB = 50,
    TC = 20,
    T0 = -100,
    T1 = 2000;
  const X0 = 156,
    XL = 338;
  let R = null,
    t = T1,
    playing = false,
    raf = 0,
    last = 0;
  function sim(p) {
    const lat = LAT[p.chan],
      ev = [],
      sigs = [];
    const add = (t, txt, alert) => ev.push({
      t,
      txt,
      alert
    });
    const r = {
      ev,
      sigs,
      tripA: Infinity,
      tripB: Infinity,
      over: false,
      ext: p.loc === 'L4',
      story: []
    };
    const chanTxt = p.chan === 'ok' ? '' : p.chan === 'degraded' ? ' (latenza 35 ms)' : '';
    const sig = (from, t0, label) => {
      sigs.push({
        from,
        t0,
        lat
      });
      add(t0, `R-${from} invia segnale di ${label}`);
      if (lat === Infinity) add(t0, `Segnale di ${label} da R-${from} perso: canale interrotto`, true);else add(t0 + lat, `R-${from === 'A' ? 'B' : 'A'} riceve il segnale di ${label}${chanTxt}`);
    };
    if (!r.ext) {
      const dA = p.pos,
        dB = 100 - p.pos,
        z1A = dA <= 80,
        z1B = dB <= 80;
      add(0, `Guasto ${TYPE[p.type]} su L1 al ${dA}% da A`, true);
      add(TP, `R-A vede il guasto in ${z1A ? 'Zona 1' : 'Zona 2'}, R-B in ${z1B ? 'Zona 1' : 'Zona 2'}`);
      let tA = z1A ? TP : TZ2,
        tB = z1B ? TP : TZ2,
        mA = z1A ? 'Zona 1' : 'Zona 2 (ritardata)',
        mB = z1B ? 'Zona 1' : 'Zona 2 (ritardata)';
      const s = r.story;
      s.push(`R-A misura il guasto al ${dA}% della linea: ${z1A ? 'è dentro la sua Zona 1 e scatta subito' : 'è oltre la sua Zona 1 (80%) e lo vede solo in Zona 2'}. R-B lo misura al ${dB}%: ${z1B ? 'è dentro la sua Zona 1 e scatta subito' : 'lo vede solo in Zona 2'}.`);
      const slow = !z1A || !z1B;
      if (p.scheme === 'none') {
        s.push(slow ? 'Senza teleprotezione l\'estremo che vede il guasto in Zona 2 deve attendere il ritardo di 400 ms prima di aprire.' : 'Il guasto è in Zona 1 per entrambi gli estremi: anche senza teleprotezione lo scatto è rapido.');
      } else if (p.scheme === 'POTT') {
        sig('A', TP, 'consenso');
        sig('B', TP, 'consenso');
        if (lat < Infinity) {
          if (TP + lat < tA) {
            tA = TP + lat;
            mA = 'POTT';
          }
          if (TP + lat < tB) {
            tB = TP + lat;
            mB = 'POTT';
          }
        }
        s.push(lat === Infinity ? 'Con lo schema POTT i relè dovrebbero scambiarsi un consenso, ma il canale è interrotto: il segnale non arriva e ' + (slow ? 'l\'estremo in Zona 2 ricade sul ritardo di 400 ms.' : 'restano solo le Zone 1, qui sufficienti.') : `Con lo schema POTT i due relè vedono il guasto in avanti e si scambiano un consenso: scattano appena lo ricevono, dopo ${lat} ms di latenza${p.chan === 'degraded' ? ' (canale degradato)' : ''}.`);
      } else if (p.scheme === 'PUTT') {
        if (z1A) sig('A', TP, 'scatto');
        if (z1B) sig('B', TP, 'scatto');
        if (lat < Infinity) {
          if (z1B && TP + lat < tA) {
            tA = TP + lat;
            mA = 'PUTT';
          }
          if (z1A && TP + lat < tB) {
            tB = TP + lat;
            mB = 'PUTT';
          }
        }
        s.push(lat === Infinity ? 'Con lo schema PUTT l\'estremo in Zona 1 dovrebbe trasmettere l\'ordine di scatto all\'altro, ma il canale è interrotto: ' + (slow ? 'l\'estremo in Zona 2 attende 400 ms.' : 'restano le Zone 1, qui sufficienti.') : `Con lo schema PUTT l'estremo che vede il guasto in Zona 1 trasmette l'ordine di scatto all'altro, che lo riceve dopo ${lat} ms.`);
      } else if (p.scheme === 'DCB') {
        if (TP + TC < tA) {
          tA = TP + TC;
          mA = 'DCB';
        }
        if (TP + TC < tB) {
          tB = TP + TC;
          mB = 'DCB';
        }
        add(TP + TC, 'Nessun segnale di blocco ricevuto entro 20 ms: scatto accelerato consentito');
        s.push('Con lo schema DCB ogni relè scatta dopo 20 ms se non riceve un segnale di blocco. Per un guasto interno nessuno invia il blocco, quindi lo scatto rapido non dipende dallo stato del canale.');
      } else {
        sigs.push({
          from: 'A',
          t0: 0,
          lat
        }, {
          from: 'B',
          t0: 0,
          lat
        });
        if (lat < Infinity) {
          tA = tB = TP + 5 + lat;
          mA = mB = '87L';
          add(TP + 5 + lat, `Correnti dei due estremi confrontate: differenza ≠ 0, guasto interno${chanTxt}`);
          s.push(`La protezione differenziale 87L confronta le correnti ai due estremi tramite il canale. La misura arriva con ${lat} ms di ritardo${p.chan === 'degraded' ? ', quindi anche lo scatto rallenta' : ''}: entrambi gli estremi aprono insieme.`);
        } else {
          add(5, 'Canale interrotto: 87L bloccata, interviene la protezione di riserva 21', true);
          s.push('La protezione differenziale 87L senza canale non può confrontare le correnti e si blocca. Interviene la protezione distanziometrica di riserva, ' + (slow ? 'con il ritardo di Zona 2 su un estremo.' : 'qui in Zona 1 su entrambi gli estremi.'));
        }
      }
      r.tripA = tA;
      r.tripB = tB;
      add(tA, `R-A comanda lo scatto (${mA})`);
      add(tB, `R-B comanda lo scatto (${mB})`);
      add(tA + TB, 'Interruttore A di L1 aperto');
      add(tB + TB, 'Interruttore B di L1 aperto');
      r.clear = Math.max(tA, tB) + TB;
      add(r.clear, 'Guasto eliminato: L1 fuori servizio, L2 trasporta tutta la potenza');
    } else {
      add(0, `Guasto ${TYPE[p.type]} su L4, linea adiacente (esterno a L1)`, true);
      add(TP, 'R-A vede il guasto in Zona 2 in avanti; R-B lo vede all\'indietro');
      add(TP, 'Protezione di L4 interviene in Zona 1');
      r.clear = TP + TB;
      add(r.clear, 'Interruttori di L4 aperti: guasto eliminato');
      const s = r.story;
      s.push('Il guasto è sulla linea L4, oltre la stazione B. R-A lo vede in Zona 2 (la Zona 2 copre il 120%), R-B lo vede all\'indietro. L1 non deve scattare: il guasto è compito della protezione di L4.');
      if (p.scheme === 'DCB') {
        sig('B', TP, 'blocco');
        if (TP + lat <= TP + TC) {
          add(TP + lat, 'R-A riceve il blocco: scatto di L1 inibito');
          s.push(`Con lo schema DCB, R-B invia un segnale di blocco. R-A lo riceve dopo ${lat} ms, entro la finestra di 20 ms, e non scatta.`);
        } else {
          r.over = true;
          r.tripA = TP + TC;
          add(TP + TC, 'R-A non riceve il blocco entro 20 ms: SCATTO INTEMPESTIVO di L1', true);
          add(TP + TC + TB, 'Interruttore A di L1 aperto senza necessità', true);
          s.push(lat === Infinity ? 'Con lo schema DCB, R-B invia un segnale di blocco, ma il canale è interrotto. Senza blocco R-A interpreta il guasto come interno e apre L1 senza motivo.' : `Con lo schema DCB, R-B invia un segnale di blocco, ma il canale degradato lo consegna dopo ${lat} ms, oltre la finestra di 20 ms. R-A ha già deciso di scattare e apre L1 senza motivo.`);
        }
      } else if (p.scheme === '87L') {
        if (lat < Infinity) {
          sigs.push({
            from: 'A',
            t0: 0,
            lat
          }, {
            from: 'B',
            t0: 0,
            lat
          });
          add(TP + 5 + lat, 'Correnti in ingresso e in uscita da L1 uguali: nessuno scatto');
          s.push('La protezione differenziale confronta le correnti: ciò che entra in A esce da B, quindi il guasto è esterno e L1 resta in servizio.');
        } else {
          add(5, 'Canale interrotto: 87L bloccata, attiva la riserva 21', true);
          s.push('Il canale è interrotto e la 87L si blocca, ma la protezione di riserva in Zona 2 è ritardata: L4 elimina il guasto prima e L1 resta in servizio.');
        }
      } else {
        s.push(p.scheme === 'none' ? 'La Zona 2 di R-A attende 400 ms; L4 elimina il guasto in 70 ms, la Zona 2 si ricade e L1 resta in servizio.' : `Lo schema ${p.scheme} è permissivo: serve un consenso da R-B, che vede il guasto all'indietro e non lo invia. Lo stato del canale non conta: L1 resta in servizio.`);
      }
      if (!r.over) add(r.clear + 10, 'Zona 2 di R-A ricaduta: L1 resta in servizio');
    }
    r.cct = CCT[p.type];
    r.stable = r.clear <= r.cct;
    if (!r.stable) {
      r.tG = r.clear + 250;
      r.tShed = r.tG + 322;
      add(r.tG, 'G1 perde il sincronismo: scatto per perdita di passo', true);
      add(r.tG + 60, 'BESS in C avvia la risposta rapida in frequenza');
      add(r.tShed, 'Frequenza sotto 49,2 Hz: alleggerimento automatico del 20% del carico', true);
    }
    ev.sort((a, b) => a.t - b.t);
    r.story.push(`Il guasto è eliminato in ${r.clear} ms (comando di scatto più 50 ms di apertura dell'interruttore). Il tempo critico per un guasto ${TYPE[p.type]} è ${r.cct} ms: ` + (r.stable ? r.over ? 'la rete resta stabile, ma ha perso inutilmente L1 oltre a L4 e ora dipende dalla sola L2.' : 'il generatore G1 resta in sincronismo e tutto il carico continua a essere alimentato.' : 'durante il guasto G1 accelera troppo e perde il sincronismo. Viene staccato, la frequenza scende, il BESS interviene e l\'alleggerimento automatico distacca il 20% del carico.'));
    r.title = !r.stable ? 'Eliminazione lenta, rete instabile' : r.over ? 'Scatto intempestivo' : r.clear > 150 ? 'Eliminazione lenta ma stabile' : 'Eliminazione rapida e selettiva';
    return r;
  }
  const V = (r, t) => {
    if (t < 0) return 1;
    if (t < r.clear) return VF[P.type] + (r.ext ? 0.12 : 0);
    const d = t - r.clear;
    if (r.stable) return (r.over || !r.ext ? 0.96 : 0.98) - 0.08 * Math.exp(-d / 180) * Math.cos(d / 45);
    if (t < r.tG) return 0.82 + 0.14 * Math.sin(d / 40) * (1 + d / 250);
    const g = t - r.tG;
    return 0.92 - 0.12 * Math.exp(-g / 150) + (t > r.tShed ? 0.04 * (1 - Math.exp(-(t - r.tShed) / 200)) : 0);
  };
  const F = (r, t) => {
    if (t < 0) return 50;
    if (r.stable) return 50 - 0.04 * Math.sin(Math.min(t, 600) / 600 * Math.PI) * (r.ext ? 0.6 : 1);
    if (t < r.tG) return 50 + 0.12 * (t / r.tG);
    const d = t - r.tG;
    let f = 50.12 - 1.1 * (1 - Math.exp(-d / 200));
    if (t > r.tShed) f += 0.75 * (1 - Math.exp(-(t - r.tShed) / 220));
    return f;
  };
  function chart(svg, fn, lo, hi, ticks, th, fmt) {
    const W = 400,
      H = 170,
      L = 38,
      Rr = 8,
      T = 8,
      B = 22;
    const x = tt => L + (tt - T0) / (T1 - T0) * (W - L - Rr),
      y = v => T + (hi - v) / (hi - lo) * (H - T - B);
    let h = '';
    ticks.forEach(v => {
      h += `<line class="gl" x1="${L}" x2="${W - Rr}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 5}" y="${y(v) + 3}" text-anchor="end">${fmt(v)}</text>`;
    });
    [0, 500, 1000, 1500, 2000].forEach(tt => {
      h += `<text x="${x(tt)}" y="${H - 6}" text-anchor="middle">${tt}</text>`;
    });
    h += `<line class="ax" x1="${L}" x2="${L}" y1="${T}" y2="${H - B}"/><line class="ax" x1="${L}" x2="${W - Rr}" y1="${H - B}" y2="${H - B}"/>`;
    if (th) h += `<line class="th" x1="${L}" x2="${W - Rr}" y1="${y(th.v)}" y2="${y(th.v)}"/><text x="${W - Rr}" y="${y(th.v) - 4}" text-anchor="end" style="fill:var(--color-accent-700)">${th.l}</text>`;
    let pts = [];
    for (let tt = T0; tt <= T1; tt += 4) pts.push(`${x(tt).toFixed(1)},${y(Math.max(lo, Math.min(hi, fn(tt)))).toFixed(1)}`);
    h += `<polyline class="pl" points="${pts.join(' ')}"/><line class="cur" id="${svg.id}cur" x1="0" x2="0" y1="${T}" y2="${H - B}"/>`;
    svg.innerHTML = h;
    svg._x = x;
  }
  function build() {
    R = sim(P);
    chart($('cV'), tt => V(R, tt), 0, 1.1, [0, 0.25, 0.5, 0.75, 1], {
      v: 0.8,
      l: 'soglia buco di tensione 0,8'
    }, v => v.toFixed(2));
    chart($('cF'), tt => F(R, tt), 48.8, 50.3, [49, 49.5, 50], {
      v: 49.2,
      l: 'soglia alleggerimento 49,2 Hz'
    }, v => v.toFixed(1));
    $('storyTitle').textContent = R.title;
    $('story').innerHTML = R.story.map(s => `<p>${s}</p>`).join('');
    $('kClear').textContent = R.clear + ' ms';
    $('kClearS').textContent = R.ext ? 'dalla protezione di L4' : 'apertura di entrambi gli estremi di L1';
    $('kCct').textContent = R.cct + ' ms';
    const m = R.cct - R.clear;
    $('kCctS').textContent = m >= 0 ? `margine +${m} ms` : `superato di ${-m} ms`;
    $('k2').classList.toggle('bad', m < 0);
    $('k1').classList.toggle('bad', m < 0);
    $('kLoad').textContent = R.stable ? '100%' : '80%';
    $('kLoadS').textContent = R.stable ? R.over ? 'export verso D interrotto' : R.ext ? 'export verso D interrotto' : 'tramite L2' : '20% distaccato dall\'alleggerimento';
    $('k3').classList.toggle('bad', !R.stable);
    $('kOut').textContent = !R.stable ? 'Perdita di stabilità' : R.over ? 'Scatto intempestivo' : 'Intervento corretto';
    $('kOutS').textContent = !R.stable ? 'G1 fuori servizio' : R.over ? 'L1 aperta senza necessità' : R.ext ? 'L1 resta in servizio' : 'protezione selettiva';
    $('k4').classList.toggle('bad', !R.stable || R.over);
    $('posWrap').style.display = P.loc === 'L1' ? '' : 'none';
    $('posVal').textContent = P.pos + '%';
    render();
  }
  function render() {
    const r = R;
    $('tVal').textContent = `t = ${Math.round(t)} ms`;
    $('tRange').value = t;
    const on = t >= 0 && t < r.clear;
    const f = $('fault');
    const fx = r.ext ? 575 : X0 + P.pos / 100 * XL,
      fy = r.ext ? 220 : 120;
    f.setAttribute('transform', `translate(${fx},${fy})`);
    f.style.opacity = on ? 1 : t >= r.clear ? 0.18 : 0;
    const oA = t >= r.tripA + TB,
      oB = t >= r.tripB + TB,
      gOff = !r.stable && t >= r.tG;
    $('bkA').classList.toggle('open', oA);
    $('bkB').classList.toggle('open', oB);
    const l4o = r.ext && t >= r.clear;
    $('bk4a').classList.toggle('open', l4o);
    $('bk4b').classList.toggle('open', l4o);
    $('rA').classList.toggle('trip', t >= r.tripA);
    $('rB').classList.toggle('trip', t >= r.tripB);
    const l1 = $('l1');
    l1.classList.toggle('hot', on && !r.ext);
    l1.classList.toggle('dead', oA && oB || r.over && oA);
    $('l4').classList.toggle('hot', on && r.ext);
    $('l4').classList.toggle('dead', l4o);
    $('gen').classList.toggle('off', gOff);
    $('lg').classList.toggle('dead', gOff);
    $('genTxt').textContent = gOff ? 'fuori servizio' : '500 MW';
    const l1out = oA && oB || r.over && oA;
    $('l2Txt').textContent = gOff ? 'carico 0% · import da D' : l1out ? `carico ${l4o ? 73 : 91}%` : `carico ${l4o ? 36 : 45}%`;
    $('l2').classList.toggle('dead', gOff);
    $('dTxt').textContent = l4o ? 'Interconnessione aperta' : gOff ? 'Import di emergenza 300 MW' : 'Interconnessione · export 100 MW';
    $('bessTxt').textContent = gOff && t >= r.tG + 60 ? 'Accumulo BESS · scarica 100 MW' : 'Accumulo BESS · standby';
    const failed = P.chan === 'failed' && P.scheme !== 'none';
    $('chan').classList.toggle('bad', P.chan !== 'ok' && P.scheme !== 'none');
    $('chanX').style.display = failed ? '' : 'none';
    $('chan').style.opacity = P.scheme === 'none' ? 0.35 : 1;
    const pulse = $('pulse');
    pulse.setAttribute('cx', -20);
    for (const s of r.sigs) {
      const tr = s.lat === Infinity ? 40 : s.lat;
      const k = (t - s.t0) / tr;
      if (k >= 0 && k <= 1) {
        const kk = s.lat === Infinity ? Math.min(k, 0.5) : k;
        const x = s.from === 'A' ? 168 + kk * 314 : 482 - kk * 314;
        pulse.setAttribute('cx', x);
        break;
      }
    }
    const tag = $('statusTag');
    tag.className = 'tag ' + (on || gOff || r.over && oA ? 'tag-accent' : 'tag-neutral');
    tag.textContent = t < 0 ? 'Rete in esercizio normale' : on ? 'Guasto in corso' : gOff ? 'G1 fuori servizio' : 'Guasto eliminato';
    $('events').innerHTML = r.ev.map(e => `<tr class="${e.t > t ? 'future' : ''} ${e.alert ? 'alert' : ''}"><td>${e.t}</td><td>${e.txt}</td></tr>`).join('');
    for (const id of ['cV', 'cF']) {
      const c = $(id + 'cur'),
        x = $(id)._x(t);
      c.setAttribute('x1', x);
      c.setAttribute('x2', x);
    }
  }
  function step(now) {
    if (!playing) return;
    t = Math.min(T1, t + (now - last) / 3);
    last = now;
    render();
    if (t >= T1) {
      playing = false;
      $('playBtn').textContent = 'Riavvia simulazione';
      return;
    }
    raf = requestAnimationFrame(step);
  }
  function play() {
    cancelAnimationFrame(raf);
    if (t >= T1 || !playing) {
      if (t >= T1) t = T0;
      playing = true;
      $('playBtn').textContent = 'Pausa';
      last = performance.now();
      raf = requestAnimationFrame(step);
    }
  }
  function toggle() {
    if (playing) {
      playing = false;
      $('playBtn').textContent = 'Riprendi';
    } else play();
  }
  function syncInputs() {
    for (const k of ['loc', 'type', 'scheme', 'chan']) document.querySelectorAll(`input[name=${k}]`).forEach(i => i.checked = i.value === P[k]);
    $('pos').value = P.pos;
  }
  document.querySelectorAll('input[type=radio]').forEach(i => i.addEventListener('change', () => {
    P[i.name] = i.value;
    playing = false;
    t = T1;
    $('playBtn').textContent = 'Avvia simulazione';
    build();
  }));
  $('pos').addEventListener('input', e => {
    P.pos = +e.target.value;
    playing = false;
    t = T1;
    build();
  });
  $('tRange').addEventListener('input', e => {
    playing = false;
    $('playBtn').textContent = 'Riprendi';
    t = +e.target.value;
    render();
  });
  $('playBtn').addEventListener('click', toggle);
  document.querySelectorAll('[data-preset]').forEach(b => b.addEventListener('click', () => {
    Object.assign(P, PRESETS[+b.dataset.preset]);
    syncInputs();
    build();
    t = T0;
    playing = false;
    play();
  }));
  syncInputs();
  build();
})();
})(); } catch (e) { __ds_ns.__errors.push({ path: "smartgrid.js", error: String((e && e.message) || e) }); }

})();

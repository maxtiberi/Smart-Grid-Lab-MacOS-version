// i18n.js — lingua IT/EN condivisa da pce.html e services.html. La scelta vale per tutte le pagine
// (localStorage «tp-lang», la stessa chiave della Home e della guida). Le pagine sono scritte in italiano:
// in inglese si traducono i testi del DOM e si riscrivono i messaggi del server con regole a espressioni regolari.
//
//   I18N.lang                         'it' | 'en'
//   I18N.init({dict, keys, title})    selettore #lang, attributo lang, traduzione del DOM:
//                                       dict: {testo italiano: testo inglese} su nodi di testo e aria-label/placeholder/title
//                                       keys: {chiave: testo inglese} sugli elementi con data-t="chiave"
//   I18N.rules([[re, sostituzione]])  → funzione che traduce un messaggio del server (identità in italiano)
(function () {
    'use strict';
    const lang = (() => { try { return localStorage.getItem('tp-lang') === 'en' ? 'en' : 'it'; } catch { return 'it'; } })();

    function switcher() {
        document.querySelectorAll('#lang a').forEach(a => {
            a.setAttribute('aria-current', String(a.dataset.lang === lang));
            a.addEventListener('click', ev => { ev.preventDefault(); try { localStorage.setItem('tp-lang', a.dataset.lang); } catch {} location.reload(); });
        });
    }
    function translateText(dict) {
        const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT,
            { acceptNode: n => n.parentNode.closest('script,style') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
        const nodes = []; while (w.nextNode()) nodes.push(w.currentNode);
        for (const n of nodes) { const t = n.nodeValue.trim(); if (t && dict[t] !== undefined) n.nodeValue = n.nodeValue.replace(t, dict[t]); }
        for (const a of ['aria-label', 'placeholder', 'title'])
            document.querySelectorAll('[' + a + ']').forEach(e => { const v = e.getAttribute(a); if (dict[v] !== undefined) e.setAttribute(a, dict[v]); });
    }
    function translateKeys(keys) {
        document.querySelectorAll('[data-t]').forEach(e => { if (keys[e.dataset.t]) e.textContent = keys[e.dataset.t]; });
    }
    function init(o) {
        o = o || {};
        document.documentElement.lang = lang;
        switcher();
        if (lang !== 'en') return;
        if (o.dict) translateText(o.dict);
        if (o.keys) translateKeys(o.keys);
        if (o.title) document.title = o.title;
    }
    const rules = list => m => { if (lang !== 'en') return m; for (const [re, to] of list) if (re.test(m)) return m.replace(re, to); return m; };

    window.I18N = { lang, init, rules, translateText, translateKeys };
})();

// Indirizzo di un altro servizio dello stesso host (es. la dashboard sulla porta 3000) visto dal browser.
// In un Codespace ogni porta ha un nome proprio, <codespace>-<porta>.app.github.dev: lì si cambia il nome, altrove la porta.
function portUrl(port, loc) {
  loc = loc || location;
  var m = /^(.+)-\d+(\.(?:preview\.)?app\.github\.dev)$/.exec(loc.hostname);
  return m ? 'https://' + m[1] + '-' + port + m[2] + '/' : loc.protocol + '//' + loc.hostname + ':' + port + '/';
}
if (typeof module !== 'undefined') module.exports = { portUrl: portUrl };
